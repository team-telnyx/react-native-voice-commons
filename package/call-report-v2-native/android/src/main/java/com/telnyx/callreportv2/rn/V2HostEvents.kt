package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.*
import kotlinx.serialization.json.*

/**
 * JS host events built through the public KMP 0.2.12 factories (V2BridgeFacts.hostEvent /
 * hostEventForCall / forCall): the host sends the exact JS wire shape and the bridge decodes it
 * with the strict contract codec, so the host cannot widen the contract and needs no KMP
 * internals.
 */
internal object V2HostEvents {
    /** Re-scopes an SDK-wide host event to one live call handle (JS stamping it with that call). */
    fun scoped(fact: V2BridgeFact, callHandle: String?): V2BridgeFact =
        if (callHandle == null) fact else V2BridgeFacts.forCall(fact, callHandle)

    private fun event(name: String, callHandle: String?, payload: JsonObject, timestamp: String?): V2BridgeFact {
        val json = payload.toString()
        return if (callHandle == null) V2BridgeFacts.hostEvent(name, json, timestamp)
        else V2BridgeFacts.hostEventForCall(name, json, callHandle, timestamp)
    }

    /**
     * JS `media_permission` (SessionTelemetry.mediaPermission): one answer to a media access
     * request, attributed to the call whose own getUserMedia asked (or SDK-wide). The error
     * travels only with a refusal, like JS.
     */
    fun mediaPermission(callHandle: String?, kind: String, granted: Boolean, afterRecovery: Boolean,
                        errorName: String?, errorMessage: String?, errorCode: String?,
                        timestamp: String?): V2BridgeFact {
        require(kind == "microphone" || kind == "camera") { "Unknown media permission kind" }
        require(errorCode == null || errorCode.encodeToByteArray().size <= 64)
        return event("media_permission", callHandle, buildJsonObject {
            put("kind", kind)
            put("granted", granted)
            put("after_recovery", afterRecovery)
            if (!granted) put("error", buildJsonObject {
                put("name", errorName ?: "Error")
                put("message", errorMessage ?: "")
                errorCode?.let { put("code", it) }
            })
        }, timestamp)
    }

    /**
     * JS events the bridge never synthesizes: sdk_creation_started, session_timings,
     * gateway_check_* (SDK-wide) and call_timings (must name its call).
     */
    private val HOST_EVENTS = setOf("sdk_creation_started", "session_timings", "gateway_check_started",
        "gateway_check_succeeded", "gateway_check_failed", "call_timings")

    fun hostEvent(event: String, callHandle: String?, payload: JsonObject, timestamp: String?): V2BridgeFact {
        require(event in HOST_EVENTS) { "Unsupported V2 host event" }
        require((event == "call_timings") == (callHandle != null)) { "Host event scope mismatch" }
        return event(event, callHandle, payload, timestamp)
    }

    /**
     * JS `socket_failed` (SessionTelemetry.socketEnded for a socket that never opened):
     * the coded connect error, the chain's attempt number, whether the SDK retries, and
     * extra.close_reason/was_clean/elapsed_ms/online. SDK-wide, like the other socket events.
     */
    fun socketFailed(attempt: Double, willRetry: Boolean, closeCode: Double?, errorName: String,
                     errorMessage: String, errorCode: String, closeReason: String?, wasClean: Boolean?,
                     elapsedMs: Double?, online: Boolean?, timestamp: String?): V2BridgeFact {
        require(attempt.isFinite() && attempt >= 1)
        require(closeCode == null || closeCode.isFinite())
        require(elapsedMs == null || (elapsedMs.isFinite() && elapsedMs >= 0))
        require(errorName.encodeToByteArray().size <= 1024 && errorMessage.encodeToByteArray().size <= 4096)
        require(errorCode.encodeToByteArray().size in 1..64)
        val extra = buildJsonObject {
            closeReason?.let { put("close_reason", it) }
            wasClean?.let { put("was_clean", it) }
            elapsedMs?.let { put("elapsed_ms", it) }
            online?.let { put("online", it) }
        }
        return event("socket_failed", null, buildJsonObject {
            put("error", buildJsonObject { put("name", errorName); put("message", errorMessage); put("code", errorCode) })
            closeCode?.let { put("close_code", it) }
            put("attempt", attempt)
            put("will_retry", willRetry)
            if (extra.isNotEmpty()) put("extra", extra)
        }, timestamp)
    }
}
