package com.telnyx.react_voice_commons

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * Durable pending push receipts for Call Report V2.
 *
 * The FCM service owns the only genuine delivery callback on this platform, but
 * the JS engine that reports the observation is not always running. Every
 * delivery therefore persists a small receipt (ids, message kind and the
 * callback time only) in app-private storage; when the SDK starts or handles a
 * call push, JS takes the receipts and reports each delivery exactly once. The
 * same correlation id the live relay emits rides in the receipt, so a delivery
 * is never reported twice.
 *
 * Bounds: at most [MAX_RECEIPTS] entries, incoming deliveries expire after
 * [INCOMING_TTL_MS] and cleanup deliveries after [CLEANUP_TTL_MS]. Only ids and
 * timestamps are stored.
 */
object TelnyxPushReceiptStore {
    private const val TAG = "TelnyxPushReceiptStore"
    private const val RECEIPTS_KEY = "telnyx_pending_push_receipts"
    private const val INCOMING_IDS_KEY = "telnyx_incoming_push_ids"
    private const val CLEANUPS_KEY = "telnyx_pending_call_cleanups"
    private const val STARTED_CALLS_KEY = "telnyx_call_started_ids"
    private const val MAX_RECEIPTS = 8
    private const val MAX_INCOMING_IDS = 32
    private const val INCOMING_TTL_MS = 120_000L
    private const val CLEANUP_TTL_MS = 24L * 60 * 60 * 1000
    private const val KIND_INCOMING_CALL = "incoming_call"
    private const val KIND_MISSED_CALL = "missed_call"
    private const val KIND_ANSWERED_ELSEWHERE = "answered_elsewhere"
    private const val PROPERTY_PUSH_ID = "push_id"
    private const val PROPERTY_CALL_ID = "call_id"
    private const val PROPERTY_MESSAGE_KIND = "message_kind"
    private const val PROPERTY_CHANNEL = "channel"
    private const val PROPERTY_PROVIDER = "provider"
    private const val PROPERTY_RECEIVED_AT_MS = "received_at_ms"
    private const val PROPERTY_RECORDED_AT_MS = "recorded_at_ms"
    private const val PROPERTY_REMOVED_AT_MS = "removed_at_ms"

    /**
     * Remembers which push id delivered the incoming-call push for [callId], so a
     * later missed_call / answered_elsewhere delivery of the same call can carry
     * `extra.incoming_push_id`. A call id already mapped keeps its recorded id:
     * the first incoming_call delivery is the correlation target.
     */
    fun rememberIncomingPushId(context: Context, callId: String?, pushId: String?, nowMs: Long) {
        if (callId.isNullOrEmpty() || pushId.isNullOrEmpty()) return
        try {
            val prefs = prefs(context)
            val entries = incomingIds(prefs.getString(INCOMING_IDS_KEY, null))
            val kept = JSONArray()
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                if (nowMs - entry.optLong(PROPERTY_RECORDED_AT_MS, 0L) > CLEANUP_TTL_MS) continue
                if (entry.optString(PROPERTY_CALL_ID) == callId) return
                kept.put(entry)
            }
            kept.put(
                JSONObject()
                    .put(PROPERTY_CALL_ID, callId)
                    .put(PROPERTY_PUSH_ID, pushId)
                    .put(PROPERTY_RECORDED_AT_MS, nowMs)
            )
            while (kept.length() > MAX_INCOMING_IDS) {
                kept.remove(oldestRecordedIndex(kept))
            }
            prefs.edit().putString(INCOMING_IDS_KEY, kept.toString()).apply()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to record incoming push id", e)
        }
    }

    /** The recorded incoming push id for [callId], or null when none is known or fresh. */
    fun incomingPushIdFor(context: Context, callId: String?, nowMs: Long): String? {
        if (callId.isNullOrEmpty()) return null
        try {
            val entries = incomingIds(prefs(context).getString(INCOMING_IDS_KEY, null))
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                if (entry.optString(PROPERTY_CALL_ID) != callId) continue
                if (nowMs - entry.optLong(PROPERTY_RECORDED_AT_MS, 0L) > CLEANUP_TTL_MS) return null
                return entry.optString(PROPERTY_PUSH_ID).takeIf { it.isNotEmpty() }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to read the incoming push id", e)
        }
        return null
    }

    /** Persists one delivery receipt, replacing any pending receipt of the same delivery. */
    fun recordReceipt(
        context: Context,
        pushId: String,
        callId: String?,
        messageKind: String?,
        channel: String,
        provider: String,
        receivedAtMs: Long
    ) {
        try {
            val prefs = prefs(context)
            val receipts = receipts(prefs.getString(RECEIPTS_KEY, null))
            val isCleanup = messageKind != null && messageKind != KIND_INCOMING_CALL
            val ttlMs = if (isCleanup) CLEANUP_TTL_MS else INCOMING_TTL_MS
            val nowMs = System.currentTimeMillis()
            val kept = JSONArray()
            for (i in 0 until receipts.length()) {
                val entry = receipts.optJSONObject(i) ?: continue
                val recordedAtMs = entry.optLong(PROPERTY_RECEIVED_AT_MS, 0L)
                if (nowMs - recordedAtMs > ttlMs) continue
                if (entry.optString(PROPERTY_PUSH_ID) == pushId) continue
                kept.put(entry)
            }
            kept.put(
                JSONObject()
                    .put(PROPERTY_PUSH_ID, pushId)
                    .put(PROPERTY_CALL_ID, callId)
                    .put(PROPERTY_MESSAGE_KIND, messageKind)
                    .put(PROPERTY_CHANNEL, channel)
                    .put(PROPERTY_PROVIDER, provider)
                    .put(PROPERTY_RECEIVED_AT_MS, receivedAtMs)
            )
            while (kept.length() > MAX_RECEIPTS) {
                kept.remove(oldestIndex(kept))
            }
            prefs.edit().putString(RECEIPTS_KEY, kept.toString()).apply()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to record pending push receipt", e)
        }
    }

    /** Takes (and deletes) every non-expired pending receipt. Returns a JSON array string. */
    fun takeReceipts(context: Context): String {
        try {
            val prefs = prefs(context)
            val nowMs = System.currentTimeMillis()
            val receipts = receipts(prefs.getString(RECEIPTS_KEY, null))
            val kept = JSONArray()
            for (i in 0 until receipts.length()) {
                val entry = receipts.optJSONObject(i) ?: continue
                val isCleanup = entry.optString(PROPERTY_MESSAGE_KIND, KIND_INCOMING_CALL) != KIND_INCOMING_CALL
                val ttlMs = if (isCleanup) CLEANUP_TTL_MS else INCOMING_TTL_MS
                if (nowMs - entry.optLong(PROPERTY_RECEIVED_AT_MS, 0L) > ttlMs) continue
                kept.put(entry)
            }
            prefs.edit().remove(RECEIPTS_KEY).apply()
            return kept.toString()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to take pending push receipts", e)
            return "[]"
        }
    }

    /**
     * Records one call cleanup the missed_call / answered_elsewhere push performed
     * while JS was not necessarily running: the incoming-call notification was
     * removed at [removedAtMs], so the SDK replays it as the call_notification
     * removal record and closes the call under that call id exactly once. A push
     * id without a call id still records: the correlation stays absent, never
     * invented.
     */
    fun recordCallCleanup(
        context: Context,
        pushId: String?,
        callId: String?,
        messageKind: String?,
        removedAtMs: Long
    ) {
        if (pushId.isNullOrEmpty() && callId.isNullOrEmpty()) return
        if (messageKind != KIND_MISSED_CALL && messageKind != KIND_ANSWERED_ELSEWHERE) return
        try {
            val prefs = prefs(context)
            val nowMs = System.currentTimeMillis()
            val cleanups = receipts(prefs.getString(CLEANUPS_KEY, null))
            val kept = JSONArray()
            for (i in 0 until cleanups.length()) {
                val entry = cleanups.optJSONObject(i) ?: continue
                if (nowMs - entry.optLong(PROPERTY_REMOVED_AT_MS, 0L) > CLEANUP_TTL_MS) continue
                if (!pushId.isNullOrEmpty() &&
                    entry.optString(PROPERTY_PUSH_ID) == pushId
                ) continue
                kept.put(entry)
            }
            val record = JSONObject()
            if (!pushId.isNullOrEmpty()) record.put(PROPERTY_PUSH_ID, pushId)
            if (!callId.isNullOrEmpty()) record.put(PROPERTY_CALL_ID, callId)
            if (!messageKind.isNullOrEmpty()) record.put(PROPERTY_MESSAGE_KIND, messageKind)
            record.put(PROPERTY_REMOVED_AT_MS, removedAtMs)
            kept.put(record)
            while (kept.length() > MAX_RECEIPTS) {
                kept.remove(oldestRemovedIndex(kept))
            }
            prefs.edit().putString(CLEANUPS_KEY, kept.toString()).apply()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to record call cleanup", e)
        }
    }

    /** Takes (and deletes) every non-expired pending call cleanup. Returns a JSON array string. */
    fun takeCallCleanups(context: Context): String {
        try {
            val prefs = prefs(context)
            val nowMs = System.currentTimeMillis()
            val cleanups = receipts(prefs.getString(CLEANUPS_KEY, null))
            val kept = JSONArray()
            for (i in 0 until cleanups.length()) {
                val entry = cleanups.optJSONObject(i) ?: continue
                if (nowMs - entry.optLong(PROPERTY_REMOVED_AT_MS, 0L) > CLEANUP_TTL_MS) continue
                kept.put(entry)
            }
            prefs.edit().remove(CLEANUPS_KEY).apply()
            return kept.toString()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to take pending call cleanups", e)
            return "[]"
        }
    }

    /**
     * Remembers that a call already produced a `call_started` fact, so a later
     * replay of a missed / answered-elsewhere cleanup for the same call never
     * emits a second one. Expired like the other persisted sets; only ids and
     * timestamps are stored.
     */
    fun markCallStarted(context: Context, callId: String?, nowMs: Long) {
        if (callId.isNullOrEmpty()) return
        try {
            val prefs = prefs(context)
            val entries = startedCalls(prefs.getString(STARTED_CALLS_KEY, null))
            val kept = JSONArray()
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                if (nowMs - entry.optLong(PROPERTY_RECORDED_AT_MS, 0L) > CLEANUP_TTL_MS) continue
                kept.put(entry)
            }
            for (i in 0 until kept.length()) {
                val entry = kept.optJSONObject(i) ?: continue
                if (entry.optString(PROPERTY_CALL_ID) == callId) {
                    entry.put(PROPERTY_RECORDED_AT_MS, nowMs)
                    prefs.edit().putString(STARTED_CALLS_KEY, kept.toString()).apply()
                    return
                }
            }
            kept.put(
                JSONObject()
                    .put(PROPERTY_CALL_ID, callId)
                    .put(PROPERTY_RECORDED_AT_MS, nowMs)
            )
            while (kept.length() > MAX_INCOMING_IDS) {
                kept.remove(oldestRecordedIndex(kept))
            }
            prefs.edit().putString(STARTED_CALLS_KEY, kept.toString()).apply()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to record the call started marker", e)
        }
    }

    /** Whether [callId] already produced a `call_started` fact recently. */
    fun hasCallStarted(context: Context, callId: String?, nowMs: Long): Boolean {
        if (callId.isNullOrEmpty()) return false
        try {
            val entries = startedCalls(prefs(context).getString(STARTED_CALLS_KEY, null))
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                if (entry.optString(PROPERTY_CALL_ID) != callId) continue
                return nowMs - entry.optLong(PROPERTY_RECORDED_AT_MS, 0L) <= CLEANUP_TTL_MS
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to read the call started marker", e)
        }
        return false
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences("telnyx_voice_prefs", Context.MODE_PRIVATE)

    private fun receipts(raw: String?): JSONArray {
        return try {
            if (raw.isNullOrBlank()) JSONArray() else JSONArray(raw)
        } catch (e: Exception) {
            JSONArray()
        }
    }

    private fun incomingIds(raw: String?): JSONArray {
        return try {
            if (raw.isNullOrBlank()) JSONArray() else JSONArray(raw)
        } catch (e: Exception) {
            JSONArray()
        }
    }

    private fun startedCalls(raw: String?): JSONArray {
        return try {
            if (raw.isNullOrBlank()) JSONArray() else JSONArray(raw)
        } catch (e: Exception) {
            JSONArray()
        }
    }

    private fun oldestIndex(receipts: JSONArray): Int {
        var oldest = 0
        var oldestAt = Long.MAX_VALUE
        for (i in 0 until receipts.length()) {
            val at = receipts.optJSONObject(i)?.optLong(PROPERTY_RECEIVED_AT_MS, 0L) ?: continue
            if (at < oldestAt) {
                oldestAt = at
                oldest = i
            }
        }
        return oldest
    }

    private fun oldestRemovedIndex(entries: JSONArray): Int {
        var oldest = 0
        var oldestAt = Long.MAX_VALUE
        for (i in 0 until entries.length()) {
            val at = entries.optJSONObject(i)?.optLong(PROPERTY_REMOVED_AT_MS, 0L) ?: continue
            if (at < oldestAt) {
                oldestAt = at
                oldest = i
            }
        }
        return oldest
    }

    private fun oldestRecordedIndex(entries: JSONArray): Int {
        var oldest = 0
        var oldestAt = Long.MAX_VALUE
        for (i in 0 until entries.length()) {
            val at = entries.optJSONObject(i)?.optLong(PROPERTY_RECORDED_AT_MS, 0L) ?: continue
            if (at < oldestAt) {
                oldestAt = at
                oldest = i
            }
        }
        return oldest
    }
}
