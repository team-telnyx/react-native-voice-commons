/**
 * Secure credential storage for the Telnyx Voice Commons SDK.
 *
 * The SIP username, SIP password, credential token and push token must never
 * live in plain AsyncStorage: on Android the app-private preferences file is
 * extractable via `adb backup` (SEC-263 / SEC-279), and on iOS plain storage
 * bypasses the hardware-backed Keychain. This module writes those values
 * through the SDK's own native bridge (the iOS Keychain, which stores them
 * with the After First Unlock accessibility class so a PushKit cold-start can
 * read them while the device is locked; on Android, EncryptedSharedPreferences
 * which rejects initialization failures instead of the fallback backend's
 * silent plaintext mode), or — where the bridge is not shipped — through
 * `react-native-encrypted-storage` (iOS Keychain / Android
 * EncryptedSharedPreferences backed by the Android Keystore), and migrates any
 * legacy AsyncStorage copies out of the plain store the first time the SDK
 * reads or writes credentials.
 *
 * On iOS the Keychain survives app uninstalls while plain AsyncStorage does
 * not, so this module also keeps a plain-AsyncStorage install marker: when
 * encrypted credentials are found without their marker, the launch belongs to
 * a fresh installation (or the plain store was cleared) and the retained
 * SDK-owned credentials are purged instead of silently reconnecting the
 * previous installation's account.
 */
export declare const SECURE_STORAGE_USERNAME_KEY = '@telnyx_username';
export declare const SECURE_STORAGE_PASSWORD_KEY = '@telnyx_password';
export declare const SECURE_STORAGE_CREDENTIAL_TOKEN_KEY = '@credential_token';
export declare const SECURE_STORAGE_PUSH_TOKEN_KEY = '@push_token';
/**
 * Plain-AsyncStorage marker that records "this installation has written (or
 * migrated) at least one credential to the secure backend". Plain storage is
 * removed on uninstall while the iOS Keychain is not, so the load path uses
 * the marker's absence alongside encrypted credentials to detect a fresh
 * installation and purge the retained values instead of reconnecting.
 */
export declare const SECURE_STORAGE_INSTALL_MARKER_KEY = '@telnyx_secure_creds_installed';
interface SecureStorageBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}
/** Credential values needed to rebuild a stored login, as read from secure storage. */
export interface StoredCredentialSnapshot {
  username: string | null;
  password: string | null;
  credentialToken: string | null;
  pushToken: string | null;
}
/**
 * Resolve the encrypted-storage backend used for credential persistence.
 *
 * The SDK's own iOS Keychain bridge (`SecureStorageBridge` native module) is
 * preferred: it stores items with the After First Unlock (ThisDeviceOnly)
 * accessibility class, so a PushKit cold-start can read credentials while the
 * device is locked. `react-native-encrypted-storage` writes the platform-default
 * WhenUnlocked accessibility, whose locked reads break the incoming-call path
 * (its issue #91), so it remains as the Android backend and the fallback for
 * consumers whose native build predates the bridge.
 *
 * Returns null when neither backend is available; in that case credentials are
 * not persisted at all — they are never written to plain AsyncStorage as a
 * fallback.
 */
export declare function resolveSecureBackend(): SecureStorageBackend | null;
/** @internal Test hook: pin the backend used by resolveSecureBackend(). */
export declare function overrideSecureBackendForTesting(backend: SecureStorageBackend | null): void;
/** @internal Test hook: clear a backend override and re-enable module resolution. */
export declare function resetSecureBackendForTesting(): void;
export declare function getSecureItem(key: string): Promise<string | null>;
/**
 * Store a credential value in secure storage. Throws when the encrypted-storage
 * backend is not installed so callers never fall back to plain AsyncStorage.
 */
export declare function setSecureItem(key: string, value: string): Promise<void>;
export declare function removeSecureItem(key: string): Promise<void>;
/**
 * One-time migration: move legacy plain-AsyncStorage credential values into
 * secure storage and delete the plain copies. A plain value is deleted only
 * after it was written to the secure backend, and never over a newer secure
 * value, so a failed migration keeps the legacy value in place instead of
 * losing it.
 */
export declare function migrateLegacyCredentialStorage(): Promise<void>;
/**
 * Read the SIP username/password, credential token and push token from secure
 * storage, purging retained values after a fresh install, migrating legacy
 * plain-AsyncStorage copies first, and falling back to the retained
 * encrypted-storage copies a failed bridge migration left behind.
 */
export declare function loadStoredCredentials(): Promise<StoredCredentialSnapshot>;
/**
 * Delete every stored credential copy: the encrypted values in the secure
 * backend and any legacy plain-AsyncStorage copies a failed migration may
 * have left behind. Every deletion is attempted (best-effort per key) and the
 * first failure is rethrown at the end so callers can retry the call.
 *
 * Preference keys (trickle ICE, push-when-active, missed-call notifications,
 * quality metrics, signaling environment, ICE servers) are never touched.
 */
export declare function clearSecureCredentialStorage(): Promise<void>;
export {};
