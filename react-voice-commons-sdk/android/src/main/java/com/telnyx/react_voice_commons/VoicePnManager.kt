package com.telnyx.react_voice_commons

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.io.File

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

    // Serializes secure-store recovery (evict + recreate) and the pending push
    // action/metadata pair. Concurrent callers (the FCM/notification paths and
    // the React Native bridge share one process) must not interleave the delete
    // and recreate of the secure store — a second recovery could evict a freshly
    // recreated store — or split an action from its payload across overlapping
    // updates.
    private val secureStoreLock = Any()
    
    private fun getSharedPreferences(context: Context): SharedPreferences {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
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
    fun setPendingPushAction(context: Context, action: String, metadata: String): Boolean {
        Log.d(TAG, "setPendingPushAction called with action: $action")
        synchronized(secureStoreLock) {
            // The pending action label and its payload are persisted together in
            // ONE encrypted transaction, so a crash, storage failure, or process
            // kill between two writes can never pair one action with another
            // call's metadata: either both values are durably stored or neither
            // is. (Previously the metadata was committed to the encrypted file
            // and the action label asynchronously applied to the plaintext file;
            // a kill in between left the previous action attached to the new
            // call metadata.) The label itself is not sensitive (it is one of
            // "incoming_call", "answer", "reject"), but it rides in the
            // encrypted file so both values share a single commit(): this is
            // the pair the Android incoming-call fallback
            // (TelnyxNotificationHelper) and the notification action receiver
            // actually write and read. When the secure store stays unavailable
            // (even after recovery) neither value is persisted, so no orphaned
            // action can make the launch look like a push launch without a
            // matching payload. Holding the lock across the write (and across
            // readers) keeps an overlapping update from publishing a partial
            // pair.
            return try {
                val editor = getSecureSharedPreferences(context).edit()
                editor.putString(PENDING_PUSH_METADATA_KEY, metadata)
                editor.putString(PENDING_PUSH_ACTION_KEY, action)
                val persisted = editor.commit()
                if (persisted) {
                    // Confirmed; drop any legacy plaintext copies of the pair.
                    getSharedPreferences(context).edit()
                        .remove(PENDING_PUSH_ACTION_KEY)
                        .remove(PENDING_PUSH_METADATA_KEY)
                        .apply()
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

    fun getPendingPushAction(context: Context): Pair<String?, String?> {
        Log.d(TAG, "getPendingPushAction called")
        synchronized(secureStoreLock) {
            val plainPrefs = getSharedPreferences(context)
            return try {
                val securePrefs = getSecureSharedPreferences(context)
                val secureAction = securePrefs.getString(PENDING_PUSH_ACTION_KEY, null)
                val secureMetadata = securePrefs.getString(PENDING_PUSH_METADATA_KEY, null)
                if (secureAction != null && secureMetadata != null) {
                    // The single-transaction pair is authoritative; drop any
                    // legacy plaintext copies left by an earlier SDK version.
                    plainPrefs.edit()
                        .remove(PENDING_PUSH_ACTION_KEY)
                        .remove(PENDING_PUSH_METADATA_KEY)
                        .apply()
                    Pair(secureAction, secureMetadata)
                } else if (secureAction == null && secureMetadata == null) {
                    // Nothing encrypted yet. Migrate a complete legacy plaintext
                    // pair (the pre-encryption SDK wrote both keys in one
                    // plaintext editor) into the encrypted store in one
                    // transaction; the plaintext pair is removed only after that
                    // write is confirmed, so a failed migration keeps the legacy
                    // pair readable on the next access.
                    val legacyAction = plainPrefs.getString(PENDING_PUSH_ACTION_KEY, null)
                    val legacyMetadata = plainPrefs.getString(PENDING_PUSH_METADATA_KEY, null)
                    if (legacyAction != null && legacyMetadata != null) {
                        val migration = securePrefs.edit()
                        migration.putString(PENDING_PUSH_METADATA_KEY, legacyMetadata)
                        migration.putString(PENDING_PUSH_ACTION_KEY, legacyAction)
                        if (migration.commit()) {
                            plainPrefs.edit()
                                .remove(PENDING_PUSH_ACTION_KEY)
                                .remove(PENDING_PUSH_METADATA_KEY)
                                .apply()
                        }
                    }
                    Pair(legacyAction, legacyMetadata)
                } else {
                    // The encrypted store holds exactly one half of the pair:
                    // the halves were persisted by different writes and must
                    // never be combined with each other or with the plaintext
                    // file's half. Report no pending action; the next
                    // successful write replaces the stale half.
                    Pair<String?, String?>(null, null)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Secure storage unavailable; reading legacy pending push action", e)
                // Legacy fallback: the pre-encryption SDK wrote both keys in one
                // plaintext editor, so a complete plaintext pair stays usable
                // while the secure store is unavailable; a single stale half is
                // never promoted to a pair (the reader requires both halves).
                Pair(plainPrefs.getString(PENDING_PUSH_ACTION_KEY, null), plainPrefs.getString(PENDING_PUSH_METADATA_KEY, null))
            }
        }
    }

    fun clearPendingPushAction(context: Context): Boolean {
        Log.d(TAG, "clearPendingPushAction called")
        synchronized(secureStoreLock) {
            try {
                getSecureSharedPreferences(context).edit()
                    .remove(PENDING_PUSH_METADATA_KEY)
                    .remove(PENDING_PUSH_ACTION_KEY)
                    .apply()
            } catch (e: Exception) {
                Log.e(TAG, "Secure storage unavailable; clearing pending push action", e)
            }
            getSharedPreferences(context).edit()
                .remove(PENDING_PUSH_ACTION_KEY)
                .remove(PENDING_PUSH_METADATA_KEY)
                .apply()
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
    
    fun checkPendingPushAction(context: Context): Boolean {
        Log.d(TAG, "checkPendingPushAction called")
        val (pendingAction, pendingMetadata) = getPendingPushAction(context)
        
        if (pendingAction != null && pendingMetadata != null) {
            Log.d(TAG, "Found pending action: $pendingAction")
            // Clear after checking
            clearPendingPushAction(context)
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
