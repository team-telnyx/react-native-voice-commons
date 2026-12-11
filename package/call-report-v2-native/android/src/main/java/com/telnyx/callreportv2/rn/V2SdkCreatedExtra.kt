package com.margelo.nitro.telnyx.callreportv2

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioManager
import com.margelo.nitro.NitroModules
import kotlinx.serialization.json.*

/**
 * Native #903 / JS parity for `sdk_created.extra`: the audio devices known at creation
 * (same session-local ids and generic labels as device_list_changed; JS enumerateDevices) and
 * the microphone/camera permission state (JS navigator.permissions; Android can only tell
 * granted from not granted, reported as "denied" like native #903). Read-only: no prompt, no
 * routing change. Absent when the context or the audio service is unavailable.
 */
internal object V2SdkCreatedExtra {
    private const val MAX_DEVICES = 32

    fun build(): JsonObject? = try {
        val context = NitroModules.applicationContext
        if (context == null) null else buildJsonObject {
            devices(context)?.let { put("devices", it) }
            put("microphone_permission", permission(context, Manifest.permission.RECORD_AUDIO))
            put("camera_permission", permission(context, Manifest.permission.CAMERA))
        }
    } catch (_: RuntimeException) {
        null
    }

    private fun permission(context: Context, name: String) =
        if (context.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED) "granted" else "denied"

    private fun devices(context: Context): JsonArray? {
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return null
        val listed = audio.getDevices(AudioManager.GET_DEVICES_ALL).flatMap { device ->
            buildList {
                if (device.isSource) add(device.toV2Device(input = true))
                if (device.isSink) add(device.toV2Device(input = false))
            }
        }.distinctBy { it.id }.sortedBy { it.id }.take(MAX_DEVICES)
        return buildJsonArray {
            for (device in listed) add(buildJsonObject {
                put("device_id", device.id)
                put("kind", if (device.input) "audioinput" else "audiooutput")
                put("label", device.label)
            })
        }
    }
}
