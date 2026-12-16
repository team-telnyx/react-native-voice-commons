package com.telnyx.react_voice_commons

import android.content.Intent
import android.content.Context
import android.media.AudioManager
import android.os.Build
import android.util.Log
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.WritableMap
import com.facebook.react.bridge.Arguments
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.modules.core.DeviceEventManagerModule

@ReactModule(name = VoicePnBridgeModule.NAME)
class VoicePnBridgeModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    
    companion object {
        const val NAME = "VoicePnBridge"
        private const val TAG = "VoicePnBridgeModule"
    }

    override fun getName(): String = NAME
    
    @ReactMethod
    fun getPendingPushAction(promise: Promise) {
        try {
            val (action, metadata) = VoicePnManager.getPendingPushAction(reactApplicationContext)
            val callId = VoicePnManager.getPendingPushActionCallId(reactApplicationContext)

            Log.d(TAG, "Retrieved pending action: '$action' for callId: '$callId'")
            Log.d(TAG, "Retrieved metadata: '$metadata'")
            Log.d(TAG, "Metadata length: ${metadata?.length ?: 0}")

            val result = Arguments.createMap()
            result.putString("action", action)
            result.putString("metadata", metadata)
            result.putString("telemetry", VoicePnManager.getPendingPushTelemetry(reactApplicationContext))
            result.putString("callId", callId)

            promise.resolve(result)
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error getting pending push action", e)
            promise.reject("GET_PENDING_PUSH_ACTION_ERROR", e.message, e)
        }
    }

    /**
     * React Native → Android: Get the retained push flow owned by a specific call.
     * Unlike a global read, this never returns another call's metadata.
     */
    @ReactMethod
    fun getPendingPushActionForCall(callId: String, promise: Promise) {
        try {
            val (action, metadata) = VoicePnManager.getPendingPushAction(
                reactApplicationContext,
                callId
            )
            Log.d(TAG, "Retrieved pending action: '$action' for callId: '$callId'")

            val result = Arguments.createMap()
            result.putString("action", action)
            result.putString("metadata", metadata)
            result.putString("callId", callId)

            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error getting pending push action for call", e)
            promise.reject("GET_PENDING_PUSH_ACTION_FOR_CALL_ERROR", e.message, e)
        }
    }
    
    /**
     * Call Report V2: takes (and deletes) every durable pending push receipt so
     * JS can replay each delivery exactly once. Ids and timestamps only.
     */
    @ReactMethod
    fun takePendingPushReceipts(promise: Promise) {
        try {
            promise.resolve(TelnyxPushReceiptStore.takeReceipts(reactApplicationContext))
        } catch (e: Exception) {
            promise.reject("TAKE_PENDING_PUSH_RECEIPTS_ERROR", e.message, e)
        }
    }

    /**
     * Call Report V2: takes (and deletes) every durable pending call cleanup
     * the missed_call / answered_elsewhere pushes recorded, so JS replays the
     * notification removal and closes each call exactly once.
     */
    @ReactMethod
    fun takePendingCallCleanups(promise: Promise) {
        try {
            promise.resolve(TelnyxPushReceiptStore.takeCallCleanups(reactApplicationContext))
        } catch (e: Exception) {
            promise.reject("TAKE_PENDING_CALL_CLEANUPS_ERROR", e.message, e)
        }
    }

    /**
     * Call Report V2: marks that a call already produced a `call_started` fact,
     * so a later missed / answered-elsewhere cleanup replay for the same call
     * never emits a second start record.
     */
    @ReactMethod
    fun markCallStarted(callId: String, promise: Promise) {
        try {
            TelnyxPushReceiptStore.markCallStarted(reactApplicationContext, callId, System.currentTimeMillis())
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("MARK_CALL_STARTED_ERROR", e.message, e)
        }
    }

    /**
     * Call Report V2: resolves whether a call already produced a `call_started`
     * fact in this or a previous launch.
     */
    @ReactMethod
    fun hasCallStarted(callId: String, promise: Promise) {
        try {
            promise.resolve(TelnyxPushReceiptStore.hasCallStarted(reactApplicationContext, callId, System.currentTimeMillis()))
        } catch (e: Exception) {
            promise.reject("HAS_CALL_STARTED_ERROR", e.message, e)
        }
    }

    /**
     * Call Report V2: the recorded incoming push id for a call id, or null when
     * unknown or expired. Never synthesized from the call id.
     */
    @ReactMethod
    fun getIncomingPushIdForCall(callId: String?, promise: Promise) {
        try {
            promise.resolve(
                TelnyxPushReceiptStore.incomingPushIdFor(
                    reactApplicationContext,
                    callId,
                    System.currentTimeMillis()
                )
            )
        } catch (e: Exception) {
            promise.reject("GET_INCOMING_PUSH_ID_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setPendingPushAction(action: String, metadata: String, promise: Promise) {
        try {
            Log.d(TAG, "Setting pending push action: '$action' with metadata length: ${metadata.length}")
            val result = VoicePnManager.setPendingPushAction(reactApplicationContext, action, metadata)
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error setting pending push action", e)
            promise.reject("SET_PENDING_PUSH_ACTION_ERROR", e.message, e)
        }
    }

    /**
     * React Native → Android: Retain a push action with the call that owns it.
     */
    @ReactMethod
    fun setPendingPushActionForCall(
        action: String,
        metadata: String,
        callId: String,
        promise: Promise
    ) {
        try {
            Log.d(TAG, "Setting pending push action: '$action' for callId: '$callId'")
            val result =
                VoicePnManager.setPendingPushAction(reactApplicationContext, action, metadata, callId)
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error setting pending push action for call", e)
            promise.reject("SET_PENDING_PUSH_ACTION_FOR_CALL_ERROR", e.message, e)
        }
    }
    
    @ReactMethod
    fun clearPendingPushAction(promise: Promise) {
        try {
            val result = VoicePnManager.clearPendingPushAction(reactApplicationContext)
            VoicePnManager.clearPendingPushTelemetry(reactApplicationContext)
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("CLEAR_PENDING_PUSH_ACTION_ERROR", e.message, e)
        }
    }

    /**
     * React Native → Android: Clear only the push flow owned by a specific call.
     */
    @ReactMethod
    fun clearPendingPushActionForCall(callId: String, promise: Promise) {
        try {
            val result = VoicePnManager.clearPendingPushActionForCall(
                reactApplicationContext,
                callId
            )
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error clearing pending push action for call", e)
            promise.reject("CLEAR_PENDING_PUSH_ACTION_FOR_CALL_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun getPendingPushActionCallId(promise: Promise) {
        try {
            promise.resolve(VoicePnManager.getPendingPushActionCallId(reactApplicationContext))
        } catch (e: Exception) {
            Log.e(TAG, "Error getting pending push action call id", e)
            promise.reject("GET_PENDING_PUSH_CALL_ID_ERROR", e.message, e)
        }
    }

    /**
     * React Native → Android: Get any pending call action from notification buttons
     * Uses the same reliable pattern as getPendingPushAction
     */
    @ReactMethod
    fun getPendingCallAction(promise: Promise) {
        try {
            val (action, callId, timestamp) = VoicePnManager.getPendingCallAction(reactApplicationContext)
            
            Log.d(TAG, "Retrieved pending call action: '$action' for callId: '$callId'")
            
            val result = Arguments.createMap()
            result.putString("action", action)
            result.putString("callId", callId)
            result.putDouble("timestamp", timestamp?.toDouble() ?: 0.0)
            
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error getting pending call action", e)
            promise.reject("GET_PENDING_CALL_ACTION_ERROR", e.message, e)
        }
    }

    /**
     * React Native → Android: Clear any pending call action
     */
    @ReactMethod
    fun clearPendingCallAction(promise: Promise) {
        try {
            val result = VoicePnManager.clearPendingCallAction(reactApplicationContext)
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error clearing pending call action", e)
            promise.reject("CLEAR_PENDING_CALL_ACTION_ERROR", e.message, e)
        }
    }
    
    /**
     * React Native → Android: End/hang up the current call
     */
    @ReactMethod
    fun endCall(callId: String?, promise: Promise) {
        try {
            Log.d(TAG, "endCall called from React Native for callId: $callId")

            // The call ended: its push flow is complete, so its metadata must not
            // be available to a later fresh login. Scoped by call id so another
            // still-active push keeps its own state.
            if (callId != null) {
                VoicePnManager.clearPendingPushActionForCall(reactApplicationContext, callId)
            }

            // Hide any ongoing call notification and stop the foreground service.
            // The deferred-stop controller supersedes any pending Call Report V2
            // flush wait so the service is never stopped twice.
            TelnyxNotificationHelper.hideOngoingCallNotificationFromContext(reactApplicationContext)

            CallServiceFlushController.stopNow(reactApplicationContext)

            // Store the call action for any listeners (using same pattern)
            VoicePnManager.setPendingCallAction(reactApplicationContext, "call_ended_from_rn", callId, System.currentTimeMillis())

            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "Error ending call", e)
            promise.reject("END_CALL_ERROR", e.message, e)
        }
    }

    /**
     * Call Report V2 (t057): defer the call foreground service stop until the JS
     * layer finishes its bounded Call Report V2 flush. Returns true when the
     * service runs and the stop is now deferred; false when no service runs so the
     * caller may proceed with the immediate cleanup. The controller replaces the
     * ongoing-call notification with a silent "call ended" one immediately and
     * stops the service at the hard cap even when JS is suspended.
     */
    @ReactMethod
    fun deferCallServiceStopForFlush(callId: String?, promise: Promise) {
        try {
            val deferred = CallServiceFlushController.deferStop(reactApplicationContext)
            Log.d(TAG, "deferCallServiceStopForFlush(callId: $callId) -> $deferred")
            promise.resolve(deferred)
        } catch (e: Exception) {
            Log.e(TAG, "Error deferring call service stop", e)
            // Never fail a call end on flush plumbing.
            promise.resolve(false)
        }
    }

    /**
     * Call Report V2 (t057): the JS flush finished (any outcome). Resolves the
     * pending deferred stop early — the service then stops unless a new call
     * superseded the wait.
     */
    @ReactMethod
    fun signalCallServiceFlushDone(promise: Promise) {
        try {
            CallServiceFlushController.signalFlushDone()
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "Error signalling call service flush done", e)
            promise.resolve(false)
        }
    }

    /**
     * React Native → Android: Show ongoing call notification
     */
    @ReactMethod
    fun showOngoingCallNotification(callerName: String?, callerNumber: String?, callId: String?, promise: Promise) {
        try {
            Log.d(TAG, "showOngoingCallNotification called from React Native")
            
            val notificationHelper = TelnyxNotificationHelper(reactApplicationContext)
            notificationHelper.hideIncomingCallNotification()
            notificationHelper.showOngoingCallNotification(
                callerName ?: "Unknown Caller",
                callerNumber ?: "",
                callId ?: "unknown"
            )
            
            // Also start the foreground service to keep the WebRTC connection alive
            try {
                val serviceIntent = Intent(reactApplicationContext, CallForegroundService::class.java).apply {
                    setAction(CallForegroundService.ACTION_START_FOREGROUND_SERVICE)
                    putExtra(CallForegroundService.EXTRA_CALLER_NAME, callerName ?: "Unknown Caller")
                    putExtra(CallForegroundService.EXTRA_CALLER_NUMBER, callerNumber ?: "")
                    putExtra(CallForegroundService.EXTRA_CALL_ID, callId ?: "unknown")
                }
                
                // Use startForegroundService for API 26+, startService for older versions
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    reactApplicationContext.startForegroundService(serviceIntent)
                } else {
                    reactApplicationContext.startService(serviceIntent)
                }
                Log.d(TAG, "Started CallForegroundService for ongoing call")
            } catch (e: Exception) {
                Log.e(TAG, "Failed to start CallForegroundService", e)
                // Don't fail the notification if service start fails
            }
            
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "Error showing ongoing call notification", e)
            promise.reject("SHOW_ONGOING_NOTIFICATION_ERROR", e.message, e)
        }
    }
    
    /**
     * React Native → Android: Hide ongoing call notification
     */
    @ReactMethod
    fun hideOngoingCallNotification(promise: Promise) {
        try {
            Log.d(TAG, "hideOngoingCallNotification called from React Native")

            TelnyxNotificationHelper.hideOngoingCallNotificationFromContext(reactApplicationContext)

            // Also stop the foreground service. The deferred-stop controller
            // supersedes any pending Call Report V2 flush wait so the service is
            // never stopped twice.
            CallServiceFlushController.stopNow(reactApplicationContext)

            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "Error hiding ongoing call notification", e)
            promise.reject("HIDE_ONGOING_NOTIFICATION_ERROR", e.message, e)
        }
    }

    /**
     * React Native → Android: Hide any incoming call notification
     */
    @ReactMethod
    fun hideIncomingCallNotification(promise: Promise) {
        try {
            Log.d(TAG, "hideIncomingCallNotification called from React Native")
            
            TelnyxNotificationHelper.hideNotificationFromContext(reactApplicationContext)
            
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "Error hiding incoming call notification", e)
            promise.reject("HIDE_INCOMING_NOTIFICATION_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setIncomingCallRingtone(resourceName: String?, promise: Promise) {
        try {
            val configured = VoicePnManager.setIncomingCallRingtoneResource(
                reactApplicationContext,
                resourceName?.trim()?.takeIf { it.isNotEmpty() }
            )
            // Create the resource-specific channel while JavaScript is available.
            // Android preserves channel settings, and a later FCM push may arrive
            // while the app process is not running.
            TelnyxNotificationHelper(reactApplicationContext)
            promise.resolve(configured)
        } catch (e: Exception) {
            Log.e(TAG, "Error setting incoming call ringtone", e)
            promise.reject("SET_INCOMING_CALL_RINGTONE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setMissedCallNotificationsEnabled(enabled: Boolean, promise: Promise) {
        try {
            val result = VoicePnManager.setMissedCallNotificationsEnabled(
                reactApplicationContext,
                enabled
            )
            promise.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "Error setting missed call notifications", e)
            promise.reject("SET_MISSED_CALL_NOTIFICATIONS_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun getMissedCallNotificationsEnabled(promise: Promise) {
        try {
            promise.resolve(VoicePnManager.getMissedCallNotificationsEnabled(reactApplicationContext))
        } catch (e: Exception) {
            Log.e(TAG, "Error getting missed call notifications", e)
            promise.reject("GET_MISSED_CALL_NOTIFICATIONS_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setSpeakerEnabled(enabled: Boolean, promise: Promise) {
        try {
            val audioManager = reactApplicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            // The active call flow owns AudioManager.mode. This bridge only requests the speaker route.
            // Connected Bluetooth or wired accessories may still take precedence over speakerphone.
            audioManager.isSpeakerphoneOn = enabled
            val actualEnabled = audioManager.isSpeakerphoneOn

            Log.d(TAG, "setSpeakerEnabled called from React Native: requested=$enabled actual=$actualEnabled")
            promise.resolve(actualEnabled)
        } catch (e: Exception) {
            Log.e(TAG, "Error setting speaker route", e)
            promise.reject("SET_SPEAKER_ENABLED_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun isSpeakerEnabled(promise: Promise) {
        try {
            val audioManager = reactApplicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            promise.resolve(audioManager.isSpeakerphoneOn)
        } catch (e: Exception) {
            Log.e(TAG, "Error getting speaker route", e)
            promise.reject("GET_SPEAKER_ENABLED_ERROR", e.message, e)
        }
    }
    
    /**
     * Emit call action event to React Native (for immediate notification)
     * Called from TelnyxMainActivity when user taps notification action
     */
    fun emitCallActionEvent(action: String, callId: String) {
        try {
            Log.d(TAG, "Emitting call action event to React Native: action=$action, callId=$callId")
            
            val params = Arguments.createMap()
            params.putString("action", action)
            params.putString("callId", callId)
            params.putDouble("timestamp", System.currentTimeMillis().toDouble())
            
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit("TelnyxCallAction", params)
                
            Log.d(TAG, "Call action event emitted successfully")
        } catch (e: Exception) {
            Log.e(TAG, "Error emitting call action event", e)
        }
    }
}
