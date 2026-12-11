// KMP 0.2.10 keeps V2BridgeFact.HostEvent internal and V2BridgeFacts has no call-scoped
// network_changed and no media_permission/socket_failed helper. The host builds those
// HostEvents itself, the same shape the public factories produce.
@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.*
import com.telnyx.webrtc.mobile.shared.observability.contract.v2.*

internal object V2HostEvents {
    /**
     * Re-scopes an SDK-wide host event (built and validated by a public V2BridgeFacts
     * factory) to one live call handle, like JS stamping the event with the active call.
     * A null handle keeps the event SDK-wide.
     */
    fun scoped(fact: V2BridgeFact, callHandle: String?): V2BridgeFact {
        if (callHandle == null) return fact
        val event = fact as? V2BridgeFact.HostEvent ?: throw IllegalArgumentException("Not a host event")
        return event.copy(handle = callHandle)
    }

    /**
     * JS `media_permission` (SessionTelemetry.mediaPermission): one answer to a media access
     * request, attributed to the call whose own getUserMedia asked (or SDK-wide). The error
     * travels only with a refusal, like JS.
     */
    fun mediaPermission(callHandle: String?, kind: String, granted: Boolean, afterRecovery: Boolean,
                        errorName: String?, errorMessage: String?, errorCode: String?,
                        timestamp: String?): V2BridgeFact {
        val parsedKind = when (kind) {
            "microphone" -> MediaPermissionKind.MICROPHONE
            "camera" -> MediaPermissionKind.CAMERA
            else -> throw IllegalArgumentException("Unknown media permission kind")
        }
        require(errorCode == null || errorCode.encodeToByteArray().size <= 64)
        val error = if (granted) null else ErrorInfo(name = errorName ?: "Error", message = errorMessage ?: "", code = errorCode)
        val payload = MediaPermissionPayload(kind = parsedKind, granted = granted, after_recovery = afterRecovery,
            error = error, extra = null)
        val bytes = listOfNotNull(errorName, errorMessage, errorCode).sumOf { it.encodeToByteArray().size }
        return V2BridgeFact.HostEvent(EventPayload.MediaPermission(payload), callHandle, timestamp, bytes)
    }
}
