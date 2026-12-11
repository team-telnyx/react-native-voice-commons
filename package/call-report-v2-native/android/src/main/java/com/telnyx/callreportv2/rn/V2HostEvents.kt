// KMP 0.2.10 keeps V2BridgeFact.HostEvent internal and V2BridgeFacts has no call-scoped
// network_changed and no media_permission/socket_failed helper. The host builds those
// HostEvents itself, the same shape the public factories produce.
@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.*
import com.telnyx.webrtc.mobile.shared.observability.contract.v2.*
import kotlinx.serialization.json.*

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
            closeReason?.let { put("close_reason", JsonPrimitive(it)) }
            wasClean?.let { put("was_clean", JsonPrimitive(it)) }
            elapsedMs?.let { put("elapsed_ms", JsonPrimitive(it)) }
            online?.let { put("online", JsonPrimitive(it)) }
        }.takeIf { it.isNotEmpty() }
        val payload = SocketFailedPayload(error = CodedErrorInfo(name = errorName, message = errorMessage, code = errorCode),
            close_code = closeCode, attempt = attempt, will_retry = willRetry, extra = extra)
        val bytes = errorName.encodeToByteArray().size + errorMessage.encodeToByteArray().size +
            (closeReason?.encodeToByteArray()?.size ?: 0)
        return V2BridgeFact.HostEvent(EventPayload.SocketFailed(payload), null, timestamp, bytes)
    }
}
