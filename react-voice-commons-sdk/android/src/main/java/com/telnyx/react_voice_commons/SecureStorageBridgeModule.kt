package com.telnyx.react_voice_commons

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.module.annotations.ReactModule

/**
 * Android secure credential storage for the Telnyx Voice Commons SDK.
 *
 * The `react-native-encrypted-storage` fallback backend catches an
 * [EncryptedSharedPreferences] initialization failure and silently uses
 * ordinary `SharedPreferences` for the rest of the process: after Auto Backup
 * restores the prefs file without the Android Keystore key, every credential
 * write through that module would land in plaintext storage. This bridge does
 * the opposite: it creates the encrypted store over the same file and rejects
 * every operation while the store cannot be initialized, so a write either
 * lands in EncryptedSharedPreferences or does not happen at all — it never
 * falls back to plaintext.
 *
 * The file and the encryption construction match the fallback backend
 * (`RN_ENCRYPTED_STORAGE_SHARED_PREF`, AES256-GCM master key, AES256-SIV key
 * scheme, AES256-GCM value scheme), so values the module wrote in encrypted
 * mode remain readable through this bridge, and an entry left in plaintext by
 * the module's failed-initialization mode is treated as absent (reads) and
 * removed by [removeSecureItem] (writes never read plaintext remnants).
 */
@ReactModule(name = SecureStorageBridgeModule.NAME)
class SecureStorageBridgeModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val NAME = "SecureStorageBridge"
        private const val TAG = "SecureStorageBridgeModule"

        // Same file the `react-native-encrypted-storage` fallback backend
        // writes (verified from its published 4.0.3 sources), so this bridge
        // reads and removes what it stored in encrypted mode.
        private const val FALLBACK_SHARED_PREFERENCES_FILENAME = "RN_ENCRYPTED_STORAGE_SHARED_PREF"
    }

    /**
     * Successfully created encrypted store, cached after the first call.
     * A failed creation is deliberately not cached: the next call retries, so
     * a transient failure does not permanently disable persistence while a
     * persistent one (restore-without-Keystore-key) keeps rejecting.
     */
    @Volatile
    private var encryptedPreferences: SharedPreferences? = null

    override fun getName(): String = NAME

    /**
     * Resolve the encrypted store, or return null when creation fails. Every
     * caller must reject its promise in that case — the plaintext fallback of
     * the underlying module is exactly what this bridge exists to prevent.
     */
    private fun encryptedPreferences(): SharedPreferences? {
        encryptedPreferences?.let { return it }

        val context = reactApplicationContext ?: return null
        return try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()

            val prefs = EncryptedSharedPreferences.create(
                context,
                FALLBACK_SHARED_PREFERENCES_FILENAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
            encryptedPreferences = prefs
            prefs
        } catch (e: Exception) {
            Log.e(
                TAG,
                "EncryptedSharedPreferences initialization failed; credentials will fail closed " +
                    "instead of being written in plaintext storage",
                e
            )
            null
        }
    }

    @ReactMethod
    fun getSecureItem(key: String, promise: Promise) {
        val prefs = encryptedPreferences()
        if (prefs == null) {
            promise.reject(
                "ERR_SECURE_STORAGE_INIT",
                "EncryptedSharedPreferences is not available; refusing to read credentials outside encrypted storage",
                null
            )
            return
        }

        try {
            promise.resolve(prefs.getString(key, null))
        } catch (e: Exception) {
            // A value written by the fallback backend's plaintext mode cannot
            // be decrypted; treat it as absent so the load path fails closed
            // (no credential) instead of reconnecting with untrusted data.
            Log.w(TAG, "Secure storage read failed for key; treating as absent", e)
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun setSecureItem(key: String, value: String, promise: Promise) {
        val prefs = encryptedPreferences()
        if (prefs == null) {
            promise.reject(
                "ERR_SECURE_STORAGE_INIT",
                "EncryptedSharedPreferences is not available; refusing to write credentials in plaintext storage",
                null
            )
            return
        }

        try {
            val saved = prefs.edit().putString(key, value).commit()
            if (saved) {
                promise.resolve(true)
            } else {
                promise.reject("ERR_SECURE_STORAGE", "Could not persist secure item '$key'", null)
            }
        } catch (e: Exception) {
            promise.reject("ERR_SECURE_STORAGE", "Secure storage write failed", e)
        }
    }

    @ReactMethod
    fun removeSecureItem(key: String, promise: Promise) {
        val prefs = encryptedPreferences()
        if (prefs == null) {
            promise.reject(
                "ERR_SECURE_STORAGE_INIT",
                "EncryptedSharedPreferences is not available; refusing to clear credentials outside encrypted storage",
                null
            )
            return
        }

        try {
            val encryptedRemoved = prefs.edit().remove(key).commit()
            // Cleanup: an entry written while the fallback backend silently
            // used plaintext SharedPreferences carries the raw key name; the
            // encrypted wrapper only removes its own encrypted form, so also
            // drop the raw key when it is present.
            val rawRemoved = reactApplicationContext
                .getSharedPreferences(FALLBACK_SHARED_PREFERENCES_FILENAME, Context.MODE_PRIVATE)
                .edit()
                .remove(key)
                .commit()

            if (encryptedRemoved && rawRemoved) {
                promise.resolve(true)
            } else {
                promise.reject("ERR_SECURE_STORAGE", "Could not remove secure item '$key'", null)
            }
        } catch (e: Exception) {
            promise.reject("ERR_SECURE_STORAGE", "Secure storage delete failed", e)
        }
    }
}
