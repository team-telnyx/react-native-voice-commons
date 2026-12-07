package com.telnyx.react_voice_commons

import android.content.Intent
import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * FCM Service for handling Telnyx voice push notifications
 * This service should be extended by the main app's FCM service
 */
open class TelnyxFirebaseMessagingService : FirebaseMessagingService() {
    private val tag = "TelnyxFCMService"

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        super.onMessageReceived(remoteMessage)

        Log.d(tag, "FCM message received from: ${remoteMessage.from}")
        Log.d(tag, "FCM message data: ${remoteMessage.data}")

        // Check if this is a Telnyx voice push notification
        val isTelnyxVoiceMessage = remoteMessage.data.containsKey("metadata") ||
                                  remoteMessage.data.containsKey("caller_id_name") ||
                                  remoteMessage.data.containsKey("caller_name") ||
                                  remoteMessage.data.containsKey("call_id") ||
                                  remoteMessage.data.containsKey("telnyx_call_id") ||
                                  remoteMessage.data.get("message_type") == "voice" ||
                                  remoteMessage.data.get("message") == "Incoming call!" ||
                                  remoteMessage.data.get("message") == "Missed call!"

        if (isTelnyxVoiceMessage) {
            Log.d(tag, "Handling as Telnyx voice push notification")

            // Call Report V2: record the genuine FCM delivery callback for the
            // six native push families. The relay reaches JS only while the
            // engine is alive; the stored record covers cold starts. Each
            // delivery is one push message, so it mints one push id here and
            // every observation this delivery produces reuses it.
            val message = remoteMessage.data.get("message")
            val isMissedCall = message?.equals("Missed call!", ignoreCase = true) == true
            val isAnsweredElsewhere = message?.equals("Answered Elsewhere", ignoreCase = true) == true
            val messageKind = when {
                isMissedCall -> "missed_call"
                isAnsweredElsewhere -> "answered_elsewhere"
                else -> "incoming_call"
            }
            TelnyxPushTelemetry.recordDelivery(
                this,
                metadataOrNull = remoteMessage.data["metadata"],
                callId = remoteMessage.data["call_id"] ?: remoteMessage.data["telnyx_call_id"],
                messageKind = messageKind,
                channel = "fcm_data"
            )

            // Check if this is a missed call notification
            if (isMissedCall) {
                handleTelnyxMissedCall(remoteMessage)
            } else if (isAnsweredElsewhere) {
                handleTelnyxAnsweredElsewhere(remoteMessage)
            } else {
                handleTelnyxVoicePush(remoteMessage)
            }
        } else {
            Log.d(tag, "Non-Telnyx message, delegating to handleNonTelnyxMessage")
            handleNonTelnyxMessage(remoteMessage)
        }
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        Log.d(tag, "FCM token refreshed: $token")
        handleTokenRefresh(token)
    }

    /**
     * The OS removed FCM messages from the store. The callback carries no
     * message ids or counts, so the observation stays unscoped.
     */
    override fun onDeletedMessages() {
        super.onDeletedMessages()
        TelnyxPushTelemetry.notifyFcmMessagesDeleted(this)
    }

    /**
     * Handle Telnyx missed call notifications
     */
    protected open fun handleTelnyxMissedCall(remoteMessage: RemoteMessage) {
        try {
            Log.d(tag, "Processing Telnyx missed call notification")
            
            // Extract caller information from metadata or top-level data
            var callId = "unknown"
            var callerName = "Unknown Caller"
            var callerNumber = ""
            
            // First try to parse metadata JSON if it exists
            val metadataJson = remoteMessage.data["metadata"]
            if (metadataJson != null) {
                try {
                    Log.d(tag, "Parsing missed call metadata JSON: $metadataJson")
                    val metadata = org.json.JSONObject(metadataJson)
                    callId = metadata.optString("call_id", "unknown")
                    callerName = metadata.optString("caller_name", "Unknown Caller")
                    callerNumber = metadata.optString("caller_number", "")
                    Log.d(tag, "Extracted from metadata - callId: $callId, callerName: $callerName, callerNumber: $callerNumber")
                } catch (e: Exception) {
                    Log.e(tag, "Error parsing missed call metadata JSON", e)
                }
            }
            
            // Fallback to top-level data if metadata parsing failed or doesn't exist
            if (callId == "unknown") {
                callId = remoteMessage.data["call_id"] ?: remoteMessage.data["telnyx_call_id"] ?: "unknown"
                callerName = remoteMessage.data["caller_id_name"] ?: remoteMessage.data["caller_name"] ?: "Unknown Caller"
                callerNumber = remoteMessage.data["caller_id_number"] ?: remoteMessage.data["caller_number"] ?: ""
                Log.d(tag, "Using top-level data for missed call - callId: $callId, callerName: $callerName, callerNumber: $callerNumber")
            }
            
            // Show missed call notification (this will hide any existing incoming call notification)
            val notificationHelper = TelnyxNotificationHelper(this)
            notificationHelper.hideIncomingCallNotification()
            notificationHelper.hideOngoingCallNotification()

            try {
                stopService(Intent(this, CallForegroundService::class.java))
            } catch (e: Exception) {
                Log.e(tag, "Failed to stop CallForegroundService for missed call", e)
            }

            if (VoicePnManager.getMissedCallNotificationsEnabled(this)) {
                notificationHelper.showMissedCallNotification(callerName, callerNumber, callId)
            } else {
                Log.d(tag, "Missed call notification display disabled")
            }
            
            Log.d(tag, "Telnyx missed call notification processed successfully")
        } catch (e: Exception) {
            Log.e(tag, "Error handling Telnyx missed call notification", e)
        }
    }

    /**
     * Handle Telnyx answered-elsewhere notifications: dismiss the ringing
     * experience without presenting a missed-call entry.
     */
    protected open fun handleTelnyxAnsweredElsewhere(remoteMessage: RemoteMessage) {
        try {
            Log.d(tag, "Processing Telnyx answered-elsewhere notification")

            val notificationHelper = TelnyxNotificationHelper(this)
            notificationHelper.hideIncomingCallNotification()
            notificationHelper.hideOngoingCallNotification()

            try {
                stopService(Intent(this, CallForegroundService::class.java))
            } catch (e: Exception) {
                Log.e(tag, "Failed to stop CallForegroundService for answered elsewhere", e)
            }

            Log.d(tag, "Telnyx answered-elsewhere notification processed successfully")
        } catch (e: Exception) {
            Log.e(tag, "Error handling Telnyx answered-elsewhere notification", e)
        }
    }

    /**
     * Handle Telnyx voice push notifications
     */
    protected open fun handleTelnyxVoicePush(remoteMessage: RemoteMessage) {
        try {
            Log.d(tag, "Processing Telnyx voice push using VoicePnManager")
            
            // Extract caller information from metadata or top-level data
            var callId = "unknown"
            var callerName = "Unknown Caller"
            var callerNumber = ""
            
            // First try to parse metadata JSON if it exists
            val metadataJson = remoteMessage.data["metadata"]
            if (metadataJson != null) {
                try {
                    Log.d(tag, "Parsing metadata JSON: $metadataJson")
                    val metadata = org.json.JSONObject(metadataJson)
                    callId = metadata.optString("call_id", "unknown")
                    callerName = metadata.optString("caller_name", "Unknown Caller")
                    callerNumber = metadata.optString("caller_number", "")
                    Log.d(tag, "Extracted from metadata - callId: $callId, callerName: $callerName, callerNumber: $callerNumber")
                } catch (e: Exception) {
                    Log.e(tag, "Error parsing metadata JSON", e)
                    // Fall back to top-level data if metadata parsing fails
                }
            }
            
            // Fallback to top-level data if metadata parsing failed or doesn't exist
            if (callId == "unknown") {
                callId = remoteMessage.data["call_id"] ?: remoteMessage.data["telnyx_call_id"] ?: "unknown"
                callerName = remoteMessage.data["caller_id_name"] ?: remoteMessage.data["caller_name"] ?: "Unknown Caller"
                callerNumber = remoteMessage.data["caller_id_number"] ?: remoteMessage.data["caller_number"] ?: ""
                Log.d(tag, "Using top-level data - callId: $callId, callerName: $callerName, callerNumber: $callerNumber")
            }
            

            var metadata = ""
            
            // Extract metadata using the same approach as official Telnyx service
            try {
                val params = remoteMessage.data
                val objects = org.json.JSONObject(params as Map<*, *>)
                metadata = objects.getString( "metadata")
                
                Log.d(tag, "Extracted FCM metadata string: $metadata")
            } catch (e: Exception) {
                Log.e(tag, "Error extracting metadata from FCM data: ${e.message}")

                // Fallback to simple JSON if metadata extraction fails
                metadata = org.json.JSONObject().apply {
                    put("call_id", callId)
                    put("caller_name", callerName)
                    put("caller_number", callerNumber)
                }.toString()
                
                Log.d(tag, "Using fallback metadata: $metadata")
            }
            //VoicePnManager.setPendingPushAction(this, "incoming_call", metadata)

            // Show notification using dynamic class resolution
            val notificationHelper = TelnyxNotificationHelper(this)
            notificationHelper.showIncomingCallNotification(callerName, callerNumber, callId, metadata)
            Log.d(tag, "Telnyx voice push processed successfully")
        } catch (e: Exception) {
            Log.e(tag, "Error handling Telnyx voice push notification", e)
        }
    }

    /**
     * Handle non-Telnyx messages - override this in your app's FCM service if needed
     */
    protected open fun handleNonTelnyxMessage(remoteMessage: RemoteMessage) {
        Log.d(tag, "Default non-Telnyx message handler - override this method if needed")
    }

    /**
     * Handle FCM token refresh - override this in your app's FCM service if needed
     */
    protected open fun handleTokenRefresh(token: String) {
        Log.d(tag, "Default token refresh handler - override this method if needed")
    }
}
