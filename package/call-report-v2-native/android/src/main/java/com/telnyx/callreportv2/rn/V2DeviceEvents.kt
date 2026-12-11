@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.V2BridgeFact
import com.telnyx.webrtc.mobile.shared.observability.contract.v2.*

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
        val payload = DeviceListChangedPayload(next.map(::listed), added.map(::listed), removed.map(::listed))
        val bytes = next.sumOf(::deviceBytes) + added.sumOf(::deviceBytes) + removed.sumOf(::deviceBytes)
        return listOf(V2BridgeFact.HostEvent(EventPayload.DeviceListChanged(payload), null, ts, bytes))
    }

    @Synchronized
    fun onOutput(device: V2AudioDevice, ts: String?): List<V2BridgeFact> {
        if (output == device) return emptyList()
        output = device
        val count = deviceCount(input = false)
        val changed = EventPayload.OutputDeviceChanged(deviceChanged(device, count))
        val media = EventPayload.CallMediaChanged(CallMediaChangedPayload(
            changed = listOf(MediaChange.OUTPUT_DEVICE),
            output_device_label = device.label,
            output_device_count = count
        ))
        return buildList {
            add(V2BridgeFact.HostEvent(changed, null, ts, deviceBytes(device)))
            for (handle in activeCalls) {
                add(V2BridgeFact.HostEvent(media, handle, ts, device.label.encodeToByteArray().size))
            }
        }
    }

    @Synchronized
    fun onCallStarted(handle: String, ts: String?): List<V2BridgeFact> {
        if (!activeCalls.add(handle)) return emptyList()
        return buildList {
            output?.let { device ->
                val payload = deviceChanged(device, deviceCount(input = false), initial = true)
                add(V2BridgeFact.HostEvent(EventPayload.OutputDeviceChanged(payload), handle, ts, deviceBytes(device)))
            }
            if (announcedInput.add(handle)) {
                val mic = V2AudioDevice("call-microphone", "microphone", input = true)
                val payload = deviceChanged(mic, deviceCount(input = true), initial = true)
                add(V2BridgeFact.HostEvent(EventPayload.InputDeviceChanged(payload), handle, ts, deviceBytes(mic)))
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

    private fun listed(device: V2AudioDevice) =
        ListedDevice(device.id, device.label, if (device.input) DeviceKind.AUDIOINPUT else DeviceKind.AUDIOOUTPUT)

    private fun deviceChanged(device: V2AudioDevice, count: Double?, initial: Boolean? = null) =
        DeviceChangedPayload(DeviceInfo(device.id, device.label), device_count = count, initial = initial)

    private fun deviceBytes(device: V2AudioDevice) =
        device.id.encodeToByteArray().size + device.label.encodeToByteArray().size
}
