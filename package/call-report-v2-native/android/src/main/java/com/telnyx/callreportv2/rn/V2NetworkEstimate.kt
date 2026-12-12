package com.margelo.nitro.telnyx.callreportv2

import android.content.Context
import android.net.ConnectivityManager
import com.margelo.nitro.NitroModules

/**
 * Native #903 / JS parity for `network_changed.downlink_mbps`: the platform's downstream
 * estimate of the active network (Android NetworkCapabilities.linkDownstreamBandwidthKbps,
 * JS navigator.connection.downlink), read when the network fact is built. Absent when offline,
 * unknown (<= 0) or unreadable; never throws into the bridge.
 */
internal object V2NetworkEstimate {
    private const val KBPS_PER_MBPS = 1000.0

    fun downlinkMbps(online: Boolean): Double? {
        if (!online) return null
        return try {
            val context = NitroModules.applicationContext ?: return null
            val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
            val network = connectivity.activeNetwork ?: return null
            val kbps = connectivity.getNetworkCapabilities(network)?.linkDownstreamBandwidthKbps ?: return null
            if (kbps > 0) kbps / KBPS_PER_MBPS else null
        } catch (_: RuntimeException) {
            null // SecurityException without ACCESS_NETWORK_STATE, a dead binder, ...
        }
    }
}
