package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.V2BridgeFact
import com.telnyx.webrtc.mobile.shared.observability.api.v2.V2BridgeFacts
import kotlinx.serialization.json.*

/**
 * Native #903 device events through the public KMP 0.2.12 factories: device_list_changed and
 * output_device_changed SDK-wide, the per-call initial input/output_device_changed and the
 * per-call call_media_changed output_device record (JS shapes; strict contract decode).
 */
internal class V2DeviceEvents {
    private var inventory: List<V2AudioDevice>? = null
    private var output: V2AudioDevice? = null
    private val activeCalls = LinkedHashSet<String>()
    private val announcedInput = mutableSetOf<String>()

    @Synchronized
    fun onDevices(list: List<V2AudioDevice>, ts: String?): List<V2BridgeFact> {
        val next = list.distinctBy { it.id }.take(32)
        val before = inventory.orEmpty().associateBy { it.id }
        val after = next.associateBy { it.id }
        if (inventory != null && before == after) return emptyList()

        val added = next.filter { it.id !in before }
        val removed = inventory.orEmpty().filter { it.id !in after }
        inventory = next
        val payload = buildJsonObject {
            put("devices", JsonArray(next.map(::listed)))
            put("added", JsonArray(added.map(::listed)))
            put("removed", JsonArray(removed.map(::listed)))
        }
        return listOf(V2BridgeFacts.hostEvent("device_list_changed", payload.toString(), ts))
    }

    @Synchronized
    fun onOutput(device: V2AudioDevice, ts: String?): List<V2BridgeFact> {
        if (output == device) return emptyList()
        output = device
        val count = deviceCount(input = false)
        val media = buildJsonObject {
            put("changed", JsonArray(listOf(JsonPrimitive("output_device"))))
            put("output_device_label", device.label)
            count?.let { put("output_device_count", it) }
        }.toString()
        return buildList {
            add(V2BridgeFacts.hostEvent("output_device_changed", deviceChanged(device, count), ts))
            for (handle in activeCalls) add(V2BridgeFacts.mediaSnapshot(handle, media, ts))
        }
    }

    @Synchronized
    fun onCallStarted(handle: String, ts: String?): List<V2BridgeFact> {
        if (!activeCalls.add(handle)) return emptyList()
        return buildList {
            output?.let { device ->
                add(V2BridgeFacts.hostEventForCall("output_device_changed",
                    deviceChanged(device, deviceCount(input = false), initial = true), handle, ts))
            }
            if (announcedInput.add(handle)) {
                // Native #903: the call's own microphone (Android exposes no per-call input id).
                val mic = V2AudioDevice("call-microphone", "microphone", input = true)
                add(V2BridgeFacts.hostEventForCall("input_device_changed",
                    deviceChanged(mic, deviceCount(input = true), initial = true), handle, ts))
            }
        }
    }

    @Synchronized
    fun onCallEnded(handle: String) {
        activeCalls.remove(handle)
        announcedInput.remove(handle)
    }

    @Synchronized
    fun clear() {
        inventory = null
        output = null
        activeCalls.clear()
        announcedInput.clear()
    }

    private fun deviceCount(input: Boolean): Double? = inventory?.count { it.input == input }?.toDouble()

    private fun listed(device: V2AudioDevice) = buildJsonObject {
        put("id", device.id)
        put("label", device.label)
        put("kind", if (device.input) "audioinput" else "audiooutput")
    }

    private fun deviceChanged(device: V2AudioDevice, count: Double?, initial: Boolean? = null) = buildJsonObject {
        put("device", buildJsonObject { put("id", device.id); put("label", device.label) })
        count?.let { put("device_count", it) }
        initial?.let { put("initial", it) }
    }.toString()
}
