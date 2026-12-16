package com.telnyx.react_voice_commons

import android.content.Context
import android.content.Intent
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Defers the Android call foreground service stop until the JS layer finishes its
 * Call Report V2 flush: a background app's network is blocked ~5 s after it leaves
 * the foreground, so stopping the foreground service immediately after a background
 * call end would queue the final records (`call_ended`, last metrics, call summary)
 * until the next push or foreground.
 *
 * The visible "call ended" state changes immediately: the ongoing call notification
 * is replaced with a silent one while the (bounded) flush window runs with the
 * service still foregrounded — that is what keeps the network open. Hang-up UX,
 * audio routing and connection state are untouched; only the service lifetime is
 * extended.
 *
 * The JS layer settles, flushes and then signals [signalFlushDone]; this controller
 * enforces the same hard cap as the Android reference implementation, so the service
 * stops anyway when JS is suspended or crashes.
 */
internal object CallServiceFlushController {
    private const val TAG = "CallServiceFlush"

    /** Hard cap for the deferred call-service stop: the JS signal or this cap. */
    internal const val FLUSH_MAX_MS = 4_000L

    /** Injectable for deterministic tests. */
    @Volatile
    internal var flushWaitDispatcher: CoroutineDispatcher = Dispatchers.Default

    private class PendingStop {
        val signal = CompletableDeferred<Boolean>()
    }

    private val lock = Any()
    private var pending: PendingStop? = null

    /**
     * Arms the deferred stop. Returns true when the call foreground service runs and
     * the stop is now deferred (or already deferred by a previous request), false when
     * no service runs so the caller may proceed with the legacy immediate cleanup.
     *
     * Guards: repeated stop requests coalesce into one wait and one stop; a new call
     * that starts during the wait keeps the service (the wait resolves with keep).
     */
    fun deferStop(context: Context): Boolean {
        val appContext = context.applicationContext
        return try {
            synchronized(lock) {
                if (!CallForegroundService.isRunning) return false
                val existing = pending
                if (existing != null) {
                    if (!existing.signal.isCompleted) return true
                    // The previous wait already resolved; arm a fresh one.
                    pending = null
                }
                // The visible call-ended state changes now; the service stays
                // foregrounded so the network stays open during the flush window.
                TelnyxNotificationHelper(appContext).showCallEndingNotification()
                val pendingStop = PendingStop()
                pending = pendingStop
                launchOnFlushDispatcher {
                    // The JS layer signals after its flush finishes, bounded by its
                    // own budget; the cap stops the service even when JS is suspended.
                    val stopNow =
                        withTimeoutOrNull(FLUSH_MAX_MS) { pendingStop.signal.await() } ?: true
                    synchronized(lock) {
                        if (pending !== pendingStop) return@synchronized
                        pending = null
                        if (stopNow) stopCallForegroundService(appContext)
                    }
                }
                true
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to defer the call service stop", e)
            false
        }
    }

    /**
     * The JS flush finished (any outcome): resolve the pending wait with stop-now.
     * Superseded or already-resolved waits stay untouched.
     */
    fun signalFlushDone() {
        synchronized(lock) { pending?.signal?.complete(true) }
    }

    /**
     * A new call (or a fresh service start) keeps the service: supersede the pending
     * wait so the deferred stop never fires.
     */
    fun keepServiceForNewCall() {
        synchronized(lock) {
            val pendingStop = pending ?: return@synchronized
            if (pendingStop.signal.isCompleted) return@synchronized
            pendingStop.signal.complete(false)
        }
    }

    /**
     * Immediate stop (legacy behaviour, e.g. explicit notification hiding):
     * cancel any pending deferred wait and stop the service now. Never blocks the
     * caller and never stops twice.
     */
    fun stopNow(context: Context) {
        val appContext = context.applicationContext
        try {
            synchronized(lock) {
                pending?.let { it.signal.complete(true) }
                pending = null
            }
            stopCallForegroundService(appContext)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to stop the call service", e)
        }
    }

    private fun launchOnFlushDispatcher(block: suspend () -> Unit): Job {
        val dispatcher = flushWaitDispatcher
        return CoroutineScope(SupervisorJob() + dispatcher).launch { block() }
    }

    private fun stopCallForegroundService(appContext: Context) {
        try {
            if (!CallForegroundService.isRunning) {
                Log.d(TAG, "CallForegroundService already stopped, nothing to stop")
                return
            }
            val serviceIntent =
                Intent(appContext, CallForegroundService::class.java).apply {
                    setAction(CallForegroundService.ACTION_STOP_FOREGROUND_SERVICE)
                }
            appContext.startService(serviceIntent)
            Log.d(TAG, "Stopped CallForegroundService after the Call Report V2 flush")
        } catch (e: Exception) {
            Log.e(TAG, "Failed to stop CallForegroundService", e)
        }
    }
}
