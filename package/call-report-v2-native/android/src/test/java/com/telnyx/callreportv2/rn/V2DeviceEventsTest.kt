@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.V2BridgeFact
import com.telnyx.webrtc.mobile.shared.observability.contract.v2.*
import org.junit.Assert.*
import org.junit.Test

class V2DeviceEventsTest {
    private val events = V2DeviceEvents()
    private val mic = V2AudioDevice("android:1:input", "microphone", true)
    private val speaker = V2AudioDevice("android:2:output", "speaker", false)
    private val headset = V2AudioDevice("android:3:output", "bluetooth", false)
    private val listedMic = ListedDevice(mic.id, mic.label, DeviceKind.AUDIOINPUT)
    private val listedSpeaker = ListedDevice(speaker.id, speaker.label, DeviceKind.AUDIOOUTPUT)
    private val timestamp = "2026-12-11T12:00:00Z"

    @Test
    fun inventoryReportsAdditionsAndRemovalsWithoutDuplicates() {
        val first = events.onDevices(listOf(mic, speaker, mic), timestamp).single().host()
        val payload = (first.payload as EventPayload.DeviceListChanged).value
        assertNull(first.handle)
        assertEquals(timestamp, first.timestamp)
        assertEquals(listOf(listedMic, listedSpeaker), payload.devices)
        assertEquals(payload.devices, payload.added)
        assertTrue(payload.removed.isEmpty())
        assertTrue(events.onDevices(listOf(mic, speaker), timestamp).isEmpty())
        assertTrue(events.onDevices(listOf(speaker, mic), timestamp).isEmpty())

        val removal = events.onDevices(listOf(speaker), timestamp).single().host()
        val removedPayload = (removal.payload as EventPayload.DeviceListChanged).value
        assertEquals(listOf(listedSpeaker), removedPayload.devices)
        assertTrue(removedPayload.added.isEmpty())
        assertEquals(listOf(listedMic), removedPayload.removed)
    }

    @Test
    fun outputChangesAreSessionWideAndReportedToEachActiveCall() {
        events.onDevices(listOf(mic, speaker, headset), timestamp)
        events.onCallStarted("first", timestamp)
        events.onCallStarted("second", timestamp)
        val facts = events.onOutput(speaker, timestamp).map { it.host() }
        assertEquals(listOf(null, "first", "second"), facts.map { it.handle })
        val changed = (facts.first().payload as EventPayload.OutputDeviceChanged).value
        assertEquals(DeviceInfo(speaker.id, speaker.label), changed.device)
        assertEquals(2.0, changed.device_count ?: Double.NaN, 0.0)
        assertNull(changed.initial)
        for (fact in facts.drop(1)) {
            val media = (fact.payload as EventPayload.CallMediaChanged).value
            assertEquals(listOf(MediaChange.OUTPUT_DEVICE), media.changed)
            assertEquals(speaker.label, media.output_device_label)
            assertEquals(2.0, media.output_device_count ?: Double.NaN, 0.0)
        }
        assertTrue(events.onOutput(speaker, timestamp).isEmpty())

        events.onCallEnded("first")
        events.onDevices(listOf(mic, headset), timestamp)
        val next = events.onOutput(headset, timestamp).map { it.host() }
        assertEquals(listOf(null, "second"), next.map { it.handle })
        val media = (next.last().payload as EventPayload.CallMediaChanged).value
        assertEquals(1.0, media.output_device_count ?: Double.NaN, 0.0)
    }

    @Test
    fun callStartAnnouncesInputOnceAndOutputOnlyWhenKnown() {
        events.onDevices(listOf(mic, speaker), timestamp)
        val inputOnly = events.onCallStarted("first", timestamp).single().host()
        assertEquals("first", inputOnly.handle)
        assertEquals(timestamp, inputOnly.timestamp)
        val input = (inputOnly.payload as EventPayload.InputDeviceChanged).value
        assertEquals(DeviceInfo("call-microphone", "microphone"), input.device)
        assertEquals(1.0, input.device_count ?: Double.NaN, 0.0)
        assertEquals(true, input.initial)
        assertTrue(events.onCallStarted("first", timestamp).isEmpty())

        events.onOutput(speaker, timestamp)
        val facts = events.onCallStarted("second", timestamp).map { it.host() }
        assertEquals(listOf("second", "second"), facts.map { it.handle })
        val output = (facts.first().payload as EventPayload.OutputDeviceChanged).value
        assertEquals(DeviceInfo(speaker.id, speaker.label), output.device)
        assertEquals(1.0, output.device_count ?: Double.NaN, 0.0)
        assertEquals(true, output.initial)
        assertEquals(input, (facts.last().payload as EventPayload.InputDeviceChanged).value)
    }

    @Test
    fun inventoryIsCappedAt32Devices() {
        val devices = List(40) { V2AudioDevice("android:$it:input", "microphone", true) }
        val fact = events.onDevices(devices, timestamp).single().host()
        val payload = (fact.payload as EventPayload.DeviceListChanged).value
        assertEquals(devices.take(32).map { it.id }, payload.devices.map { it.id })
        assertEquals(payload.devices, payload.added)
        val start = events.onCallStarted("first", timestamp).single().host()
        assertEquals(32.0, (start.payload as EventPayload.InputDeviceChanged).value.device_count ?: Double.NaN, 0.0)
    }

    @Test
    fun clearResetsInventoryOutputAndActiveCalls() {
        events.onDevices(listOf(mic, speaker), timestamp)
        events.onOutput(speaker, timestamp)
        events.onCallStarted("old", timestamp)
        events.clear()

        val initial = events.onCallStarted("new", timestamp).single().host()
        assertNull((initial.payload as EventPayload.InputDeviceChanged).value.device_count)
        val output = events.onOutput(speaker, timestamp).map { it.host() }
        assertEquals(listOf(null, "new"), output.map { it.handle })
        assertNull((output.first().payload as EventPayload.OutputDeviceChanged).value.device_count)
        assertEquals(1, events.onDevices(listOf(mic, speaker), timestamp).size)
    }

    private fun V2BridgeFact.host() = this as V2BridgeFact.HostEvent
}
