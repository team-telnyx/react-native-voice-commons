package com.margelo.nitro.telnyx.callreportv2

import com.margelo.nitro.NitroModules
import com.margelo.nitro.core.Promise
import com.telnyx.webrtc.mobile.shared.observability.api.v2.*
import com.telnyx.webrtc.mobile.shared.observability.contract.v2.*
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

/** OS/native and JS adopt the same process KMP registry. */
class HybridTelnyxCallReportV2 : HybridTelnyxCallReportV2Spec() {
    override val memorySize: Long get() = 0L
    companion object {
        private val ingress = Semaphore(64)
        private val dataIngress = Semaphore(60)
        private val shutdownIngress = Semaphore(64)
        private val deviceSessions = ConcurrentHashMap<String, DeviceSession>()
        private val deviceLifecycle = Mutex()
    }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    override fun execute(inputJson: String): Promise<String> {
        val result = Promise<String>()
        if (inputJson.toByteArray(Charsets.UTF_8).size > 256 * 1024) {
            result.reject(Error("V2 native ingress limit exceeded")); return result
        }
        val command = try { Json.parseToJsonElement(inputJson).jsonObject } catch (_: Throwable) {
            result.reject(Error("V2 native operation rejected")); return result
        }
        val name = try { command.string("operation") } catch (_: Throwable) {
            result.reject(Error("V2 native operation rejected")); return result
        }
        val shutdown = name == "shutdown"
        val control = name in setOf("configure", "sip", "token", "context", "suspend", "resume")
        val lane = if (shutdown) shutdownIngress else ingress
        if (!lane.tryAcquire()) { result.reject(Error("V2 native ingress limit exceeded")); return result }
        if (!shutdown && !control && !dataIngress.tryAcquire()) {
            lane.release(); result.reject(Error("V2 native ingress limit exceeded")); return result
        }
        scope.launch {
            try { result.resolve(run(command).toString()) }
            catch (_: Throwable) { result.reject(Error("V2 native operation rejected")) }
            finally { lane.release(); if (!shutdown && !control) dataIngress.release() }
        }
        return result
    }
    private suspend fun run(command: JsonObject): JsonElement {
        val registry = AndroidV2BridgeFactory.registry
        val operation = command.string("operation")
        if (operation == "configure") {
            val c = command.getValue("configuration").jsonObject
            require(c.string("flavor") == "react-native")
            val config = V2BridgeConfiguration(c.string("nativeClientKey"), c.string("sdkInstanceId"),
                c.string("sdkVersion"), c.string("osVersion"), "react-native", c.string("environment"),
                c.string("loginType"), c.boolean("captureOnly"), c.boolean("enabled"))
            return deviceLifecycle.withLock {
                val handle = registry.configure(config)
                if (!deviceSessions.containsKey(handle)) {
                    val session = DeviceSession(handle)
                    deviceSessions[handle] = session
                    session.start()
                }
                JsonPrimitive(handle)
            }
        }
        val handle = command.string("sessionHandle")
        if (operation == "shutdown") {
            deviceLifecycle.withLock {
                registry.shutdown(handle)
                deviceSessions.remove(handle)?.stop()
            }
            return JsonNull
        }
        val client = registry.client(handle)
        when (operation) {
            "sip" -> client.configureSipAt(command.string("login"), command.string("password"), command.optional("timestamp"))
            "token" -> client.configureTokenAt(command.string("token"), command.optional("timestamp"))
            "context" -> client.updateSignalingContext(command["generation"]?.takeUnless { it == JsonNull }?.jsonPrimitive?.long,
                command.optional("voiceSdkId"), command.optional("serverSessionId"),
                V2Json.codec.decodeFromJsonElement(LoginType.serializer(), command.getValue("loginType")))
            "beginCall" -> return JsonPrimitive(if (command.boolean("replace")) client.beginCall(command.string("callId")) else client.adoptCall(command.string("callId")))
            "submit" -> {
                val records = command.getValue("facts").jsonArray
                require(records.size <= 100)
                // Construct and validate the entire batch before entering the shared runtime.
                val facts = records.map { fact(it.jsonObject) }
                val session = deviceSessions[handle]
                if (session == null) client.submit(facts)
                else session.submit(client, records, facts)
            }
            "capturedFrames" -> return JsonArray(client.capturedFrames().map(::JsonPrimitive))
            "suspend" -> client.suspendTelemetry()
            "resume" -> client.resumeTelemetry()
            "nextLogin" -> client.nextLogin(command.textOrNull("resumeSessionId"), command.textOrNull("rpcId"))
            else -> error("Unsupported V2 operation")
        }
        return JsonNull
    }
    private inner class DeviceSession(private val handle: String) : V2DeviceSink {
        private val events = V2DeviceEvents()
        private val delivery = Mutex()
        @Volatile private var stopped = false
        private var observer: V2AudioDeviceObserver? = null

        fun start() {
            try {
                val context = NitroModules.applicationContext ?: return
                observer = V2AudioDeviceObserver(context, this)
                observer?.start()
            } catch (_: RuntimeException) {
                // Device telemetry is optional even when the audio service fails.
            }
        }

        fun stop() {
            synchronized(events) {
                stopped = true
                events.clear()
            }
            observer?.stop()
        }

        override fun devices(list: List<V2AudioDevice>) = observe { events.onDevices(list, null) }

        override fun outputDevice(d: V2AudioDevice) = observe { events.onOutput(d, null) }

        private fun observe(build: () -> List<V2BridgeFact>) {
            // Enter the delivery queue in callback order, then leave the framework thread.
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                delivery.withLock {
                    yield()
                    if (stopped) return@withLock
                    val client = try {
                        AndroidV2BridgeFactory.registry.client(handle)
                    } catch (_: IllegalArgumentException) {
                        if (deviceSessions.remove(handle, this@DeviceSession)) stop()
                        return@withLock
                    }
                    val facts = synchronized(events) {
                        if (stopped) return@withLock
                        build()
                    }
                    // A stale call lease must not reject the session event or other calls' events.
                    for (fact in facts) {
                        if (stopped) break
                        submitDiagnostics(client, listOf(fact))
                    }
                }
            }
        }

        suspend fun submit(client: V2BridgeClient, records: JsonArray, facts: List<V2BridgeFact>) =
            delivery.withLock {
                client.submit(facts)
                for (record in records) {
                    val value = record.jsonObject
                    val deviceFacts = synchronized(events) {
                        if (stopped) return@withLock
                        when (value.string("kind")) {
                            "callStarted" -> events.onCallStarted(value.string("callHandle"), value.optional("timestamp"))
                            "callEnded" -> {
                                events.onCallEnded(value.string("callHandle"))
                                emptyList()
                            }
                            "callEndedWithCause" -> {
                                events.onCallEnded(value.string("call_handle"))
                                emptyList()
                            }
                            else -> emptyList()
                        }
                    }
                    if (deviceFacts.isNotEmpty()) submitDiagnostics(client, deviceFacts)
                }
            }

        private suspend fun submitDiagnostics(client: V2BridgeClient, facts: List<V2BridgeFact>) {
            try {
                client.submit(facts)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Failed observations cannot fail the original call command or a framework callback.
            }
        }
    }

    /** One JS record -> one bridge fact, plus the host's JS payload additions (KMP 0.2.12 withPayload). */
    private fun fact(value: JsonObject): V2BridgeFact {
        val base = baseFact(value)
        val fields = value["payload_fields"]?.let { it as? JsonObject ?: throw IllegalArgumentException("payload_fields") }
        val extra = value["payload_extra"]?.let { it as? JsonObject ?: throw IllegalArgumentException("payload_extra") }
        val enriched = if (fields == null && extra == null) base
            else V2BridgeFacts.withPayload(base, fields?.toString(), extra?.toString())
        if (value.string("kind") != "sdkCreated") return enriched
        val platform = V2SdkCreatedExtra.build() ?: return enriched
        return V2BridgeFacts.withPayload(enriched, null, platform.toString())
    }

    private fun baseFact(value: JsonObject): V2BridgeFact {
        val timestamp = value.optional("timestamp")
        return when (value.string("kind")) {
            "callIdentifiers" -> V2BridgeFacts.callIdentifiers(value.string("call_handle"),
                telnyxLegId = value.textOrNull("telnyx_leg_id"), telnyxSessionId = value.textOrNull("telnyx_session_id"),
                sipCallId = value.textOrNull("sip_call_id"), timestamp = timestamp)
            "peerStates" -> V2BridgeFacts.peerStates(value.string("call_handle"),
                signalingState = value.textOrNull("signaling_state"), iceConnectionState = value.textOrNull("ice_connection_state"),
                iceGatheringState = value.textOrNull("ice_gathering_state"), connectionState = value.textOrNull("connection_state"),
                timestamp = timestamp)
            "socketStarting" -> V2BridgeFacts.socketStarting(value.string("url"), timestamp)
            "socketOpened" -> V2BridgeFacts.socketOpened(value.string("url"), timestamp)
            "socketClosed" -> V2BridgeFacts.socketClosed(value["code"]?.takeUnless { it == JsonNull }?.jsonPrimitive?.let { require(!it.isString); it.int }, value.optional("reason"), value.boolean("failed"), value.boolean("byClient"), timestamp)
            "signalingFrame" -> V2BridgeFacts.signalingFrame(value.string("text"), value.boolean("outbound"), timestamp)
            "clientReady" -> V2BridgeFacts.clientReady(timestamp)
            "gateway" -> V2BridgeFacts.gateway(value.string("state"), timestamp)
            "sdkCreated" -> V2BridgeFacts.sdkCreated(value.number("durationMs"), timestamp)
            "appState" -> V2BridgeFacts.appState(value.string("state"), timestamp)
            "callStarted" -> V2BridgeFacts.callStarted(value.string("callHandle"), value.string("direction"),
                value.boolean("trickleIce"), value.boolean("forceRelay"), value.boolean("isReattach"),
                value.boolean("audioEnabled"), value.boolean("videoEnabled"), value.getValue("iceServersCount").jsonPrimitive.let { require(!it.isString); it.int },
                value.boolean("customIceServers"), timestamp, callerNumber = value.optional("callerNumber"),
                callerName = value.optional("callerName"), destinationNumber = value.optional("destinationNumber"),
                customHeaderNames = value.optionalStrings("customHeaderNames"))
            "peerCreated" -> V2BridgeFacts.peerCreated(value.string("callHandle"), timestamp)
            "callState" -> V2BridgeFacts.callState(value.string("callHandle"), value.string("state"), timestamp)
            "stats" -> V2BridgeFacts.stats(value.string("callHandle"), value.getValue("numbers").jsonObject.mapValues {
                val primitive = it.value.jsonPrimitive; require(!primitive.isString); primitive.double.also { number -> require(number.isFinite()) }
            }, value.number("intervalMs"), value.optional("candidatePairId"), timestamp)
            "callEnded" -> V2BridgeFacts.callEnded(value.string("callHandle"), value.string("reason"),
                value.string("lastState"), value.boolean("answered"), value.number("durationMs"), timestamp)
            "callEndedWithCause" -> V2BridgeFacts.callEndedWithCause(value.string("call_handle"), value.string("reason"),
                value.string("last_state"), value.boolean("answered"), value.number("duration_ms"),
                cause = value.textOrNull("cause"), causeCode = value.intOrNull("cause_code"), sipCode = value.intOrNull("sip_code"),
                sipReason = value.textOrNull("sip_reason"), initiator = value.textOrNull("initiator"), timestamp = timestamp)
            "callWarning" -> V2BridgeFacts.callWarning(value.string("call_handle"), value.int("code"),
                name = value.textOrNull("name"), metric = value.textOrNull("metric"), value = value.doubleOrNull("value"),
                threshold = value.doubleOrNull("threshold"), message = value.textOrNull("message"), timestamp = timestamp)
            "iceCandidate" -> V2BridgeFacts.iceCandidate(value.string("call_handle"), value.string("candidate_line"),
                value.string("side"), relayProtocol = value.textOrNull("relay_protocol"), url = value.textOrNull("url"),
                signaled = value.boolOrNull("signaled"), sinceGatheringStartedMs = value.doubleOrNull("since_gathering_started_ms"),
                sdpMid = value.textOrNull("sdp_mid"), sdpMLineIndex = value.intOrNull("sdp_m_line_index"),
                iceGatheringState = value.textOrNull("ice_gathering_state"), timestamp = timestamp)
            "mediaSnapshot" -> V2BridgeFacts.mediaSnapshot(value.string("call_handle"), value.string("payload"), timestamp)
            "error" -> V2BridgeFacts.error(value.string("call_handle"), name = value.textOrNull("name"),
                message = value.textOrNull("message") ?: "", code = value.textOrNull("code"),
                isFatal = value.boolOrFalse("is_fatal"), details = value.stringOrNull("details"), timestamp = timestamp)
            "logEntry" -> V2BridgeFacts.logEntry(value.string("level"), value.string("message"), timestamp)
            "networkChanged" -> V2HostEvents.scoped(V2BridgeFacts.networkChanged(value.string("network_type"), value.boolean("online"),
                initial = value.boolOrFalse("initial"), effectiveType = value.textOrNull("effective_type"),
                downlinkMbps = value.doubleOrNull("downlink_mbps") ?: V2NetworkEstimate.downlinkMbps(value.boolean("online")), trigger = value.textOrNull("trigger"),
                connectionType = value.textOrNull("connection_type"), timestamp = timestamp), value.optional("call_handle"))
            "socketFailed" -> V2HostEvents.socketFailed(value.number("attempt"), value.boolean("will_retry"),
                value.doubleOrNull("close_code"), value.string("error_name"), value.string("error_message"),
                value.string("error_code"), value.textOrNull("close_reason"), value.boolOrNull("was_clean"),
                value.doubleOrNull("elapsed_ms"), value.boolOrNull("online"), timestamp)
            "mediaPermission" -> V2HostEvents.mediaPermission(value.optional("call_handle"), value.string("media_kind"),
                value.boolean("granted"), value.boolOrFalse("after_recovery"), value.textOrNull("error_name"),
                value.textOrNull("error_message"), value.textOrNull("error_code"), timestamp)
            "hostEvent" -> V2HostEvents.hostEvent(value.string("event"), value.optional("call_handle"),
                value.getValue("payload").jsonObject, timestamp)
            "nativePush" -> V2BridgeFacts.nativePush(value.string("family"),
                Json.encodeToString(JsonObject.serializer(), value.getValue("payload").jsonObject), timestamp)
            else -> error("Unsupported V2 fact")
        }
    }
    private fun JsonObject.string(key: String): String = getValue(key).jsonPrimitive.let { require(it.isString); it.content }
    private fun JsonObject.optional(key: String): String? = if (this[key] == null || this[key] == JsonNull) null else string(key)
    private fun JsonObject.number(key: String): Double = getValue(key).jsonPrimitive.let { require(!it.isString); it.double.also { n -> require(n.isFinite()) } }
    private fun JsonObject.boolean(key: String): Boolean = getValue(key).jsonPrimitive.let { require(!it.isString); it.boolean }
    private fun JsonObject.int(key: String): Int = number(key).also { require(it % 1.0 == 0.0 && it >= Int.MIN_VALUE && it <= Int.MAX_VALUE) }.toInt()

    /** Empty strings collapse to null, mirroring the bridge's `takeIf { it.isNotEmpty() }`. */
    private fun JsonObject.textOrNull(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.let {
        require(it.content.length <= 4096)
        it.content.takeIf(String::isNotEmpty)
    }

    private fun JsonObject.boolOrNull(key: String): Boolean? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
    private fun JsonObject.boolOrFalse(key: String): Boolean = boolOrNull(key) ?: false
    private fun JsonObject.intOrNull(key: String): Int? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
        ?.also { require(it.isFinite() && it % 1.0 == 0.0 && it >= Int.MIN_VALUE && it <= Int.MAX_VALUE) }?.toInt()
    private fun JsonObject.doubleOrNull(key: String): Double? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
        ?.also { require(it.isFinite()) }
    private fun JsonObject.stringOrNull(key: String): String? = optional(key)?.takeIf { it.isNotEmpty() }
    private fun JsonObject.optionalStrings(key: String): List<String>? = (this[key] as? JsonArray)?.also { require(it.size <= 64) }
        ?.map { it.jsonPrimitive.let { p -> require(p.isString && p.content.length <= 256); p.content } }
}
