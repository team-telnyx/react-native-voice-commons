package com.telnyx.react_voice_commons

import android.content.Context
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.ReactApplication
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject

/**
 * Relay for Call Report V2 native push observations on Android.
 *
 * The FCM service owns the only genuine delivery callback on this platform. The
 * relay reaches the JS engine only while it is alive; a delivery observed while
 * the engine is down is stored so a cold start can report it with the original
 * callback time. Nothing here invents values: unknown stays absent.
 */
object TelnyxPushTelemetry {
    private const val TAG = "TelnyxPushTelemetry"
    const val EVENT_PUSH_DELIVERED = "TelnyxPushDelivered"
    const val EVENT_FCM_MESSAGES_DELETED = "TelnyxPushDiagnostic"

    /** One delivery per push message; returns the correlation id every observation of it reuses. */
    fun recordDelivery(
        context: Context,
        metadataOrNull: String?,
        callId: String?,
        messageKind: String?,
        channel: String
    ): String {
        var pushId = ""
        try {
            val metadata = metadataOrNull?.let {
                runCatching { JSONObject(it) }.getOrNull()
            }
            val resolvedCallId = callId ?: metadata?.optString("call_id", "")?.takeIf { it.isNotEmpty() }
            val telemetryPushId = metadata?.optString("telnyx_telemetry_push_id", "")?.takeIf { it.isNotEmpty() }
            val resolvedPushId = telemetryPushId ?: newPushId()
            pushId = resolvedPushId
            val callbackAtMs = System.currentTimeMillis()

            // Durable receipt: when JS is not running the relay is lost, so the
            // SDK replays this delivery from storage at its next start or call
            // push handling — exactly once, with the same correlation id.
            TelnyxPushReceiptStore.recordReceipt(
                context,
                pushId = resolvedPushId,
                callId = resolvedCallId,
                messageKind = messageKind,
                channel = channel,
                provider = "fcm",
                receivedAtMs = callbackAtMs
            )

            // The incoming delivery's push id is the correlation target for any
            // later missed_call / answered_elsewhere cleanup push of this call.
            if (messageKind == "incoming_call") {
                TelnyxPushReceiptStore.rememberIncomingPushId(context, resolvedCallId, resolvedPushId, callbackAtMs)
            }

            VoicePnManager.setPendingPushTelemetry(context, telemetryJson(resolvedPushId, callbackAtMs, messageKind, channel))

            val params = Arguments.createMap()
            params.putString("callId", resolvedCallId)
            params.putString("pushId", resolvedPushId)
            params.putString("messageKind", messageKind)
            params.putString("channel", channel)
            params.putString("provider", "fcm")
            params.putDouble("callbackAtMs", callbackAtMs.toDouble())
            emit(context, EVENT_PUSH_DELIVERED, params)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to record push delivery", e)
        }
        return pushId
    }

    /**
     * Records what the missed_call / answered_elsewhere push did to the call
     * while JS was not necessarily running: the incoming-call notification was
     * removed, so the SDK replays the removal and closes the call exactly once
     * at its next start. The delivery's push id keeps the replay correlated.
     */
    fun recordCallCleanup(
        context: Context,
        pushId: String?,
        callId: String?,
        messageKind: String?
    ) {
        try {
            TelnyxPushReceiptStore.recordCallCleanup(
                context,
                pushId = pushId,
                callId = callId,
                messageKind = messageKind,
                removedAtMs = System.currentTimeMillis()
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to record call cleanup", e)
        }
    }

    fun notifyFcmMessagesDeleted(context: Context) {
        val params = Arguments.createMap()
        params.putString("kind", "fcm_messages_deleted")
        emit(context, EVENT_FCM_MESSAGES_DELETED, params)
    }

    private fun telemetryJson(pushId: String, callbackAtMs: Long, messageKind: String?, channel: String): String {
        val telemetry = JSONObject()
        telemetry.put("push_id", pushId)
        telemetry.put("callback_at_ms", callbackAtMs)
        telemetry.put("provider", "fcm")
        if (!messageKind.isNullOrEmpty()) telemetry.put("message_kind", messageKind)
        if (!channel.isNullOrEmpty()) telemetry.put("channel", channel)
        return telemetry.toString()
    }

    private fun newPushId(): String =
        "push-" + System.currentTimeMillis().toString(16) + "-" + (0..0xffff).random().toString(16)

    private fun emit(context: Context, event: String, params: com.facebook.react.bridge.WritableMap) {
        try {
            val reactContext = (context.applicationContext as? ReactApplication)
                ?.reactNativeHost
                ?.reactInstanceManager
                ?.currentReactContext
            if (reactContext == null) {
                Log.d(TAG, "React context unavailable; $event stored for cold start")
                return
            }
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit(event, params)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to emit $event", e)
        }
    }
}
