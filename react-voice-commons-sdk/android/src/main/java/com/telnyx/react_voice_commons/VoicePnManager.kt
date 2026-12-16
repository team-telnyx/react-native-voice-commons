package com.telnyx.react_voice_commons

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.io.File
import org.json.JSONObject

object VoicePnManager {
    
    private const val TAG = "VoicePnManager"
    private const val PREFS_NAME = "telnyx_voice_prefs"
    private const val SECURE_PREFS_NAME = "telnyx_voice_secure_prefs"
    private const val VOIP_TOKEN_KEY = "voip_token"
    private const val PENDING_VOIP_PUSH_KEY = "pending_voip_push"
    private const val PENDING_PUSH_METADATA_KEY = "pending_push_metadata"
    private const val PENDING_PUSH_ACTION_KEY = "pending_push_action"
    private const val MISSED_CALL_NOTIFICATIONS_ENABLED = "telnyx_enable_missed_call_notifications"
    private const val INCOMING_CALL_RINGTONE_RESOURCE = "telnyx_incoming_call_ringtone_resource"

    private const val PENDING_PUSH_CALL_ID_KEY = "pending_push_call_id"
    private const val PENDING_PUSH_TIMESTAMP_KEY = "pending_push_timestamp"
    // Per-call flows. The "current" keys above remain for the JavaScript bridge,
    // but a push's metadata must also stay reachable by its own call id so a
    // later push cannot replace or clear it before that flow consumes it. All of
    // these live in the encrypted store alongside the action/metadata pair.
    private const val PENDING_PUSH_FLOWS_KEY = "pending_push_flows"
    private const val PENDING_PUSH_MAX_AGE_MS = 10 * 60 * 1000L

    // Serializes secure-store recovery (evict + recreate) and every read and
    // write of the pending push state (current pair, owning call id, timestamp
    // and per-call flows). Concurrent callers (the FCM/notification paths and
    // the React Native bridge share one process) must not interleave the delete
    // and recreate of the secure store — a second recovery could evict a freshly
    // recreated store — or split an action from its payload across overlapping
    // updates.
    private val secureStoreLock = Any()

    private data class PendingPushFlow(
        val action: String,
        val metadata: String,
        val timestamp: Long
    )
    
    private fun getSharedPreferences(context: Context): SharedPreferences {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private fun normalizeCallId(callId: String?): String? =
        callId?.trim()?.takeIf { it.isNotEmpty() }

    private fun isExpired(timestamp: Long, now: Long = System.currentTimeMillis()): Boolean =
        timestamp > 0L && now - timestamp > PENDING_PUSH_MAX_AGE_MS

    /**
     * Recovers the owning call id from push metadata for callers that only pass
     * the legacy (action, metadata) pair. Without this, the base service and
     * activity could only ever write to the single "current" slot.
     */
    private fun extractCallIdFromMetadata(metadata: String?): String? {
        if (metadata.isNullOrBlank()) return null

        try {
            val json = JSONObject(metadata)
            val directCallId = normalizeCallId(json.optString("call_id", ""))
            if (directCallId != null && directCallId != "unknown") {
                return directCallId
            }

            val nested = json.optString("metadata", "")
            if (nested.isNotEmpty()) {
                val nestedCallId = normalizeCallId(JSONObject(nested).optString("call_id", ""))
                if (nestedCallId != null && nestedCallId != "unknown") {
                    return nestedCallId
                }
            }
        } catch (e: Exception) {
            // Fall through to the tolerant patterns below.
        }

        val jsonCallId = Regex("\"call_id\"\\s*:\\s*\"([^\"]+)\"")
            .find(metadata)
            ?.groupValues
            ?.getOrNull(1)
        if (jsonCallId != null && jsonCallId != "unknown") {
            return normalizeCallId(jsonCallId)
        }

        val mapCallId = Regex("call_id=([^,}\\s]+)")
            .find(metadata)
            ?.groupValues
            ?.getOrNull(1)
        return normalizeCallId(mapCallId)?.takeIf { it != "unknown" }
    }

    private fun readPushFlows(prefs: SharedPreferences): MutableMap<String, PendingPushFlow> {
        val flows = mutableMapOf<String, PendingPushFlow>()
        val encoded = prefs.getString(PENDING_PUSH_FLOWS_KEY, null) ?: return flows

        try {
            val json = JSONObject(encoded)
            for (callId in json.keys()) {
                val flow = json.optJSONObject(callId) ?: continue
                val action = flow.optString("action", "")
                val metadata = flow.optString("metadata", "")
                if (action.isEmpty() || metadata.isEmpty()) continue
                flows[callId] = PendingPushFlow(
                    action = action,
                    metadata = metadata,
                    timestamp = flow.optLong("timestamp", 0L)
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "Discarding unreadable pending push flows", e)
        }

        return flows
    }

    private fun writePushFlows(
        editor: SharedPreferences.Editor,
        flows: Map<String, PendingPushFlow>
    ) {
        val json = JSONObject()
        for ((callId, flow) in flows) {
            json.put(
                callId,
                JSONObject()
                    .put("action", flow.action)
                    .put("metadata", flow.metadata)
                    .put("timestamp", flow.timestamp)
            )
        }
        editor.putString(PENDING_PUSH_FLOWS_KEY, json.toString())
    }

    private fun pruneExpiredFlows(
        flows: MutableMap<String, PendingPushFlow>,
        now: Long
    ) {
        flows.entries.removeAll { isExpired(it.value.timestamp, now) }
    }

    private fun clearCurrentPushFlow(editor: SharedPreferences.Editor) {
        editor.remove(PENDING_PUSH_ACTION_KEY)
        editor.remove(PENDING_PUSH_METADATA_KEY)
        editor.remove(PENDING_PUSH_CALL_ID_KEY)
        editor.remove(PENDING_PUSH_TIMESTAMP_KEY)
    }

    /**
     * Removes every plaintext copy of the pending push state. Push payloads are
     * only ever written to the encrypted store; plaintext copies can only be
     * left over from an earlier SDK version.
     */
    private fun removeLegacyPushState(context: Context) {
        getSharedPreferences(context).edit()
            .remove(PENDING_PUSH_ACTION_KEY)
            .remove(PENDING_PUSH_METADATA_KEY)
            .remove(PENDING_PUSH_CALL_ID_KEY)
            .remove(PENDING_PUSH_TIMESTAMP_KEY)
            .remove(PENDING_PUSH_FLOWS_KEY)
            .apply()
    }
    
    /**
     * Encrypted store for push tokens and pending push payloads.
     *
     * Uses EncryptedSharedPreferences with an AES256_GCM master key kept in the
     * Android Keystore on API 23+ (on API 21–22 the AndroidX security-crypto
     * library does not use AndroidKeyStore, so the protection there is not
     * hardware-backed). Secret values are never persisted as plaintext: if the
     * secure store cannot be initialized, writes fail closed (logged and dropped
     * — the value is re-issued by the next token refresh or push) and reads fall
     * back to the legacy plaintext file so an already-stored value keeps working
     * and migration is retried on the next access.
     *
     * A store that can no longer be decrypted is recreated instead of failing
     * forever. On API 23+ Android backups and device transfers never include
     * the non-exportable Keystore master key, so restoring
     * `telnyx_voice_secure_prefs.xml` on a device without it would otherwise
     * make every later access throw and — because callers fail closed —
     * silently drop all future writes until app data was cleared. On API 21–22
     * the master key is not Keystore-backed (see the project README); the same
     * recreation covers any undecryptable store. Only values the SDK can
     * re-issue (push token) or drop (pending push payload) are lost in that
     * case.
     */
    private fun getSecureSharedPreferences(context: Context): SharedPreferences {
        try {
            return createSecureSharedPreferences(context)
        } catch (e: Exception) {
            Log.e(TAG, "Secure store unreadable; recreating it", e)
        }
        synchronized(secureStoreLock) {
            // Another caller may have already evicted and recreated the store while this
            // thread waited for the lock; only delete when creation still fails so the
            // serialized sequence cannot evict a store another caller just healed.
            try {
                return createSecureSharedPreferences(context)
            } catch (e2: Exception) {
                Log.e(TAG, "Secure store still unreadable; recreating it", e2)
            }
            deleteSecureStore(context)
            return createSecureSharedPreferences(context)
        }
    }

    private fun createSecureSharedPreferences(context: Context): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            context,
            SECURE_PREFS_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }

    private fun deleteSecureStore(context: Context) {
        try {
            // A SharedPreferences instance already cached for SECURE_PREFS_NAME keeps the
            // undecryptable keyset in memory: deleting only the backing file does not evict
            // it, so the recreate below would read the same corrupt keyset and throw again
            // until the process restarted. Clear the cached entries, evict the instance for
            // the name (deleteSharedPreferences on API 24+ also removes the backing file),
            // and delete the files directly on API 21-23, so the next create starts clean.
            val cached = context.getSharedPreferences(SECURE_PREFS_NAME, Context.MODE_PRIVATE)
            cached.edit().clear().commit()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                context.deleteSharedPreferences(SECURE_PREFS_NAME)
            } else {
                val sharedPrefsDir = File(context.applicationInfo.dataDir, "shared_prefs")
                for (suffix in listOf(".xml", ".xml.bak", ".xml.new")) {
                    val prefsFile = File(sharedPrefsDir, SECURE_PREFS_NAME + suffix)
                    if (prefsFile.exists()) {
                        prefsFile.delete()
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Could not delete unreadable secure store", e)
        }
    }
    
    /**
     * Reads a secret value, migrating the legacy plaintext copy into the
     * encrypted store on the way. The plaintext copy is removed only after the
     * encrypted write succeeds, so the value survives a failed migration, and a
     * value already present in the encrypted store is never overwritten by its
     * legacy copy.
     */
    private fun getSecureValue(context: Context, key: String): String? {
        return try {
            val plainPrefs = getSharedPreferences(context)
            val securePrefs = getSecureSharedPreferences(context)
            val secureValue = securePrefs.getString(key, null)
            if (secureValue != null) {
                // The encrypted copy is authoritative; drop any leftover plaintext copy.
                plainPrefs.edit().remove(key).apply()
                secureValue
            } else {
                val legacyValue = plainPrefs.getString(key, null) ?: return null
                // Migrate the legacy value into the encrypted store; the plaintext
                // copy is removed only when that write is confirmed (commit()), so a
                // failed migration keeps the value readable on the next access.
                setSecureValue(context, key, legacyValue)
                legacyValue
            }
        } catch (e: Exception) {
            Log.e(TAG, "Secure storage unavailable; reading legacy value for '$key'", e)
            getSharedPreferences(context).getString(key, null)
        }
    }
    
    /**
     * Writes a secret value to the encrypted store and reports whether the write
     * succeeded. Nothing is ever written to plaintext as a fallback: when the
     * secure store is unavailable the write is logged and dropped and the
     * function returns false. After a successful encrypted write, any legacy
     * plaintext copy is removed so the encrypted value stays authoritative.
     */
    private fun setSecureValue(context: Context, key: String, value: String?): Boolean {
        val persisted: Boolean
        try {
            val editor = getSecureSharedPreferences(context).edit()
            if (value != null) {
                editor.putString(key, value)
            } else {
                editor.remove(key)
            }
            // commit() (not apply()) so the result reports whether the write actually
            // persisted; apply() is asynchronous and never surfaces write failures.
            persisted = editor.commit()
        } catch (e: Exception) {
            Log.e(TAG, "Secure storage unavailable; not storing '$key'", e)
            return false
        }
        if (!persisted) {
            Log.e(TAG, "Secure storage unavailable; not storing '$key' (commit failed)")
            return false
        }
        // The encrypted write is confirmed; drop any legacy plaintext copy.
        getSharedPreferences(context).edit().remove(key).apply()
        return true
    }
    
    // UserDefaults equivalent functions
    fun getVoipToken(context: Context): String? {
        Log.d(TAG, "getVoipToken called")
        return getSecureValue(context, VOIP_TOKEN_KEY)
    }
    
    fun setVoipToken(context: Context, token: String?) {
        Log.d(TAG, "setVoipToken called with: $token")
        setSecureValue(context, VOIP_TOKEN_KEY, token)
    }

    fun getPendingVoipPush(context: Context): String? {
        Log.d(TAG, "getPendingVoipPush called")
        return getSecureValue(context, PENDING_VOIP_PUSH_KEY)
    }
    
    fun setPendingVoipPush(context: Context, push: String?) {
        Log.d(TAG, "setPendingVoipPush called with: $push")
        setSecureValue(context, PENDING_VOIP_PUSH_KEY, push)
    }

    fun clearPendingVoipPush(context: Context): Boolean {
        Log.d(TAG, "clearPendingVoipPush called")
        try {
            getSecureSharedPreferences(context).edit().remove(PENDING_VOIP_PUSH_KEY).apply()
        } catch (e: Exception) {
            Log.e(TAG, "Secure storage unavailable; clearing legacy value for '$PENDING_VOIP_PUSH_KEY'", e)
        }
        getSharedPreferences(context).edit().remove(PENDING_VOIP_PUSH_KEY).apply()
        return true
    }

    fun getPendingVoipAction(context: Context): String? {
        Log.d(TAG, "getPendingVoipAction called")
        return getSharedPreferences(context).getString("pending_voip_action", null)
    }
    
    fun setPendingVoipAction(context: Context, action: String?) {
        Log.d(TAG, "setPendingVoipAction called with: $action")
        val editor = getSharedPreferences(context).edit()
        if (action != null) {
            editor.putString("pending_voip_action", action)
        } else {
            editor.remove("pending_voip_action")
        }
        editor.apply()
    }

    fun clearPendingVoipAction(context: Context): Boolean {
        Log.d(TAG, "clearPendingVoipAction called")
        val editor = getSharedPreferences(context).edit()
        editor.remove("pending_voip_action")
        editor.apply()
        return true
    }

    fun setMissedCallNotificationsEnabled(context: Context, enabled: Boolean): Boolean {
        Log.d(TAG, "setMissedCallNotificationsEnabled called with: $enabled")
        getSharedPreferences(context)
            .edit()
            .putBoolean(MISSED_CALL_NOTIFICATIONS_ENABLED, enabled)
            .apply()
        return true
    }

    fun getMissedCallNotificationsEnabled(context: Context): Boolean {
        Log.d(TAG, "getMissedCallNotificationsEnabled called")
        return getSharedPreferences(context)
            .getBoolean(MISSED_CALL_NOTIFICATIONS_ENABLED, true)
    }

    fun setIncomingCallRingtoneResource(context: Context, resourceName: String?): Boolean {
        getSharedPreferences(context)
            .edit()
            .apply {
                if (resourceName.isNullOrBlank()) {
                    remove(INCOMING_CALL_RINGTONE_RESOURCE)
                } else {
                    putString(INCOMING_CALL_RINGTONE_RESOURCE, resourceName)
                }
            }
            .apply()
        return true
    }

    fun getIncomingCallRingtoneResource(context: Context): String? {
        return getSharedPreferences(context).getString(INCOMING_CALL_RINGTONE_RESOURCE, null)
    }

    // PnModule functions
    // PnModule functions
    /**
     * Records the push action for the flow handling it. When [callId] is present
     * (or can be recovered from [metadata]) the pair is also retained under that
     * call id, so a later push for another call can neither overwrite nor clear it.
     *
     * The current action/metadata pair, its owning call id and timestamp, and the
     * per-call flows are all persisted in the encrypted store in ONE commit()
     * under [secureStoreLock]: either the whole update is durably stored or none
     * of it is, so a crash, storage failure, or process kill can never pair one
     * action with another call's metadata, and overlapping updates cannot publish
     * a partial pair. The action label itself is not sensitive (one of
     * "incoming_call", "answer", "reject"), but it rides in the encrypted file so
     * it shares the payload's commit. When the secure store stays unavailable
     * (even after recovery) nothing is persisted and false is returned; push
     * payloads are never written to plaintext.
     */
    fun setPendingPushAction(
        context: Context,
        action: String,
        metadata: String,
        callId: String? = null
    ): Boolean {
        val normalizedCallId = normalizeCallId(callId) ?: extractCallIdFromMetadata(metadata)
        Log.d(TAG, "setPendingPushAction called with action: $action, callId: $normalizedCallId")

        synchronized(secureStoreLock) {
            return try {
                val securePrefs = getSecureSharedPreferences(context)
                val now = System.currentTimeMillis()
                val editor = securePrefs.edit()

                if (normalizedCallId != null) {
                    val flows = readPushFlows(securePrefs)
                    pruneExpiredFlows(flows, now)
                    flows[normalizedCallId] = PendingPushFlow(action, metadata, now)
                    writePushFlows(editor, flows)
                    editor.putString(PENDING_PUSH_CALL_ID_KEY, normalizedCallId)
                } else {
                    // No call id could be resolved; keep the entry only in the
                    // current slot so it cannot be mistaken for a per-call flow.
                    editor.remove(PENDING_PUSH_CALL_ID_KEY)
                }

                editor.putString(PENDING_PUSH_METADATA_KEY, metadata)
                editor.putString(PENDING_PUSH_ACTION_KEY, action)
                editor.putLong(PENDING_PUSH_TIMESTAMP_KEY, now)
                val persisted = editor.commit()
                if (persisted) {
                    // Confirmed; drop any legacy plaintext copies.
                    removeLegacyPushState(context)
                } else {
                    Log.e(TAG, "Secure storage unavailable; not storing pending push action (commit failed)")
                }
                persisted
            } catch (e: Exception) {
                Log.e(TAG, "Secure storage unavailable; not storing pending push action", e)
                false
            }
        }
    }

    /**
     * Returns the push flow for [callId] when one is provided, otherwise the most
     * recent flow. A call id that does not own the stored flow never receives it,
     * which keeps a fresh login from inheriting another call's voice_sdk_id.
     */
    fun getPendingPushAction(
        context: Context,
        callId: String? = null
    ): Pair<String?, String?> {
        val normalizedCallId = normalizeCallId(callId)
        Log.d(TAG, "getPendingPushAction called for callId: $normalizedCallId")

        synchronized(secureStoreLock) {
            if (normalizedCallId != null) {
                return getPendingPushActionForCallLocked(context, normalizedCallId)
            }

            val (action, metadata, timestamp) = readCurrentPushFlowLocked(context)
            if (action == null || metadata == null) {
                return Pair(null, null)
            }

            if (isExpired(timestamp)) {
                Log.d(TAG, "Discarding expired pending push action")
                clearPendingPushAction(context)
                return Pair(null, null)
            }

            return Pair(action, metadata)
        }
    }

    /**
     * Reads the current (most recent) action/metadata pair and its timestamp.
     * Must be called with [secureStoreLock] held.
     */
    private fun readCurrentPushFlowLocked(context: Context): Triple<String?, String?, Long> {
        val plainPrefs = getSharedPreferences(context)
        return try {
            val securePrefs = getSecureSharedPreferences(context)
            val secureAction = securePrefs.getString(PENDING_PUSH_ACTION_KEY, null)
            val secureMetadata = securePrefs.getString(PENDING_PUSH_METADATA_KEY, null)
            if (secureAction != null && secureMetadata != null) {
                // The single-transaction pair is authoritative; drop any
                // legacy plaintext copies left by an earlier SDK version.
                removeLegacyPushState(context)
                Triple(secureAction, secureMetadata, securePrefs.getLong(PENDING_PUSH_TIMESTAMP_KEY, 0L))
            } else if (secureAction == null && secureMetadata == null) {
                // Nothing encrypted yet. Migrate a complete legacy plaintext
                // pair (the pre-encryption SDK wrote both keys in one
                // plaintext editor) into the encrypted store in one
                // transaction; the plaintext pair is removed only after that
                // write is confirmed, so a failed migration keeps the legacy
                // pair readable on the next access.
                val legacyAction = plainPrefs.getString(PENDING_PUSH_ACTION_KEY, null)
                val legacyMetadata = plainPrefs.getString(PENDING_PUSH_METADATA_KEY, null)
                val legacyTimestamp = plainPrefs.getLong(PENDING_PUSH_TIMESTAMP_KEY, 0L)
                if (legacyAction != null && legacyMetadata != null) {
                    val migration = securePrefs.edit()
                    migration.putString(PENDING_PUSH_METADATA_KEY, legacyMetadata)
                    migration.putString(PENDING_PUSH_ACTION_KEY, legacyAction)
                    migration.putLong(PENDING_PUSH_TIMESTAMP_KEY, legacyTimestamp)
                    if (migration.commit()) {
                        removeLegacyPushState(context)
                    }
                }
                Triple(legacyAction, legacyMetadata, legacyTimestamp)
            } else {
                // The encrypted store holds exactly one half of the pair:
                // the halves were persisted by different writes and must
                // never be combined with each other or with the plaintext
                // file's half. Report no pending action; the next
                // successful write replaces the stale half.
                Triple(null, null, 0L)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Secure storage unavailable; reading legacy pending push action", e)
            // Legacy fallback: the pre-encryption SDK wrote both keys in one
            // plaintext editor, so a complete plaintext pair stays usable
            // while the secure store is unavailable; a single stale half is
            // never promoted to a pair (the caller requires both halves).
            Triple(
                plainPrefs.getString(PENDING_PUSH_ACTION_KEY, null),
                plainPrefs.getString(PENDING_PUSH_METADATA_KEY, null),
                plainPrefs.getLong(PENDING_PUSH_TIMESTAMP_KEY, 0L)
            )
        }
    }

    /**
     * Returns the flow owned by [callId], or (null, null). Must be called with
     * [secureStoreLock] held. Legacy plaintext pairs carry no owning call id, so
     * they are never handed to a specific call.
     */
    private fun getPendingPushActionForCallLocked(
        context: Context,
        callId: String
    ): Pair<String?, String?> {
        return try {
            val securePrefs = getSecureSharedPreferences(context)
            val now = System.currentTimeMillis()

            val flows = readPushFlows(securePrefs)
            val flow = flows[callId]
            if (flow != null && !isExpired(flow.timestamp, now)) {
                return Pair(flow.action, flow.metadata)
            }
            if (flow != null) {
                Log.d(TAG, "Discarding expired push flow for callId: $callId")
                flows.remove(callId)
                val editor = securePrefs.edit()
                writePushFlows(editor, flows)
                editor.apply()
            }

            val currentCallId = normalizeCallId(securePrefs.getString(PENDING_PUSH_CALL_ID_KEY, null))
            val currentTimestamp = securePrefs.getLong(PENDING_PUSH_TIMESTAMP_KEY, 0L)
            if (
                currentCallId != null &&
                currentCallId.equals(callId, ignoreCase = true) &&
                !isExpired(currentTimestamp, now)
            ) {
                val action = securePrefs.getString(PENDING_PUSH_ACTION_KEY, null)
                val metadata = securePrefs.getString(PENDING_PUSH_METADATA_KEY, null)
                if (action != null && metadata != null) {
                    return Pair(action, metadata)
                }
            }

            Pair(null, null)
        } catch (e: Exception) {
            Log.e(TAG, "Secure storage unavailable; no pending push action for callId: $callId", e)
            Pair(null, null)
        }
    }

    /**
     * Call id of the most recent push flow, or null when there is none.
     */
    fun getPendingPushActionCallId(context: Context): String? {
        synchronized(secureStoreLock) {
            return try {
                val securePrefs = getSecureSharedPreferences(context)
                val callId = normalizeCallId(securePrefs.getString(PENDING_PUSH_CALL_ID_KEY, null))
                val timestamp = securePrefs.getLong(PENDING_PUSH_TIMESTAMP_KEY, 0L)
                if (callId == null || isExpired(timestamp)) null else callId
            } catch (e: Exception) {
                Log.e(TAG, "Secure storage unavailable; no pending push call id", e)
                null
            }
        }
    }

    /**
     * Clears the most recent flow only. Other calls' retained flows survive so
     * answering one push cannot drop another push that is still pending.
     */
    fun clearPendingPushAction(context: Context): Boolean {
        Log.d(TAG, "clearPendingPushAction called")
        synchronized(secureStoreLock) {
            try {
                val securePrefs = getSecureSharedPreferences(context)
                val currentCallId = normalizeCallId(securePrefs.getString(PENDING_PUSH_CALL_ID_KEY, null))
                val editor = securePrefs.edit()

                if (currentCallId != null) {
                    val flows = readPushFlows(securePrefs)
                    if (flows.remove(currentCallId) != null) {
                        writePushFlows(editor, flows)
                    }
                }

                clearCurrentPushFlow(editor)
                editor.apply()
            } catch (e: Exception) {
                Log.e(TAG, "Secure storage unavailable; clearing pending push action", e)
            }
            removeLegacyPushState(context)
        }
        return true
    }

    /**
     * Call Report V2 push-delivery record for the most recent voice push, kept
     * alongside the pending action so a cold start can report the genuine OS
     * callback time and correlation id once per delivery.
     */
    fun setPendingPushTelemetry(context: Context, telemetry: String) {
        getSharedPreferences(context).edit().putString("pending_push_telemetry", telemetry).apply()
    }

    fun getPendingPushTelemetry(context: Context): String? {
        return getSharedPreferences(context).getString("pending_push_telemetry", null)
    }

    fun clearPendingPushTelemetry(context: Context): Boolean {
        getSharedPreferences(context).edit().remove("pending_push_telemetry").apply()
        return true
    }

    /**
     * Clears only the flow owned by [callId]. Returns true when that call had a
     * retained flow. No other call's pending flow is touched.
     */
    fun clearPendingPushActionForCall(context: Context, callId: String?): Boolean {
        val normalizedCallId = normalizeCallId(callId)
        if (normalizedCallId == null) {
            Log.d(TAG, "clearPendingPushActionForCall ignored without a callId")
            return false
        }

        Log.d(TAG, "clearPendingPushActionForCall called for callId: $normalizedCallId")

        synchronized(secureStoreLock) {
            return try {
                val securePrefs = getSecureSharedPreferences(context)
                val editor = securePrefs.edit()
                var cleared = false

                val flows = readPushFlows(securePrefs)
                if (flows.remove(normalizedCallId) != null) {
                    writePushFlows(editor, flows)
                    cleared = true
                }

                val currentCallId = normalizeCallId(securePrefs.getString(PENDING_PUSH_CALL_ID_KEY, null))
                if (currentCallId != null && currentCallId.equals(normalizedCallId, ignoreCase = true)) {
                    clearCurrentPushFlow(editor)
                    cleared = true
                }

                editor.apply()
                cleared
            } catch (e: Exception) {
                Log.e(TAG, "Secure storage unavailable; clearing pending push action for callId: $normalizedCallId", e)
                false
            }
        }
    }
    
    fun checkPendingPushAction(context: Context, callId: String? = null): Boolean {
        Log.d(TAG, "checkPendingPushAction called for callId: $callId")
        val (pendingAction, pendingMetadata) = getPendingPushAction(context, callId)
        
        if (pendingAction != null && pendingMetadata != null) {
            Log.d(TAG, "Found pending action: $pendingAction")
            if (normalizeCallId(callId) != null) {
                clearPendingPushActionForCall(context, callId)
            } else {
                clearPendingPushAction(context)
            }
            return true
        } else {
            Log.d(TAG, "No pending action found")
            return false
        }
    }

    // Call action management (using same pattern as push actions)
    fun setPendingCallAction(context: Context, action: String, callId: String?, timestamp: Long) {
        Log.d(TAG, "setPendingCallAction called with action: $action, callId: $callId")
        val editor = getSharedPreferences(context).edit()
        editor.putString("pending_call_action", action)
        editor.putString("pending_call_id", callId)
        editor.putLong("pending_call_timestamp", timestamp)
        editor.apply()
    }
    
    fun getPendingCallAction(context: Context): Triple<String?, String?, Long?> {
        Log.d(TAG, "getPendingCallAction called")
        val prefs = getSharedPreferences(context)
        val action = prefs.getString("pending_call_action", null)
        val callId = prefs.getString("pending_call_id", null)
        val timestamp = if (prefs.contains("pending_call_timestamp")) {
            prefs.getLong("pending_call_timestamp", 0)
        } else {
            null
        }
        return Triple(action, callId, timestamp)
    }
    
    fun clearPendingCallAction(context: Context): Boolean {
        Log.d(TAG, "clearPendingCallAction called")
        val editor = getSharedPreferences(context).edit()
        editor.remove("pending_call_action")
        editor.remove("pending_call_id")
        editor.remove("pending_call_timestamp")
        editor.apply()
        return true
    }
}
