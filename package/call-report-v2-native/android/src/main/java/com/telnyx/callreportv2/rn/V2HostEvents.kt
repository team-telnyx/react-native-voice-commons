// KMP 0.2.10 keeps V2BridgeFact.HostEvent internal and V2BridgeFacts has no call-scoped
// network_changed and no media_permission/socket_failed helper. The host builds those
// HostEvents itself, the same shape the public factories produce.
@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package com.margelo.nitro.telnyx.callreportv2

import com.telnyx.webrtc.mobile.shared.observability.api.v2.V2BridgeFact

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
}
