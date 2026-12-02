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

export const SECURE_STORAGE_USERNAME_KEY = '@telnyx_username';
export const SECURE_STORAGE_PASSWORD_KEY = '@telnyx_password';
export const SECURE_STORAGE_CREDENTIAL_TOKEN_KEY = '@credential_token';
export const SECURE_STORAGE_PUSH_TOKEN_KEY = '@push_token';

/**
 * Plain-AsyncStorage marker that records "this installation has written (or
 * migrated) at least one credential to the secure backend". Plain storage is
 * removed on uninstall while the iOS Keychain is not, so the load path uses
 * the marker's absence alongside encrypted credentials to detect a fresh
 * installation and purge the retained values instead of reconnecting.
 */
export const SECURE_STORAGE_INSTALL_MARKER_KEY = '@telnyx_secure_creds_installed';

const SECURE_STORAGE_CREDENTIAL_KEYS = [
  SECURE_STORAGE_USERNAME_KEY,
  SECURE_STORAGE_PASSWORD_KEY,
  SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
  SECURE_STORAGE_PUSH_TOKEN_KEY,
];

interface SecureStorageBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/**
 * Shape of the SDK's own secure-storage bridge (SecureStorageBridge.swift on
 * iOS, SecureStorageBridgeModule.kt on Android), exposed through react-native
 * NativeModules. The iOS bridge stores credential items with
 * `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, so a PushKit cold-start
 * can read them while the device is locked. The Android bridge stores them in
 * EncryptedSharedPreferences and rejects when that store cannot be
 * initialized, so a write never falls back to the fallback backend's silent
 * plaintext mode.
 */
interface SecureStorageNativeModule {
  getSecureItem(key: string): Promise<string | null>;
  setSecureItem(key: string, value: string): Promise<void>;
  removeSecureItem(key: string): Promise<void>;
}

/** Credential values needed to rebuild a stored login, as read from secure storage. */
export interface StoredCredentialSnapshot {
  username: string | null;
  password: string | null;
  credentialToken: string | null;
  pushToken: string | null;
}

let cachedBackend: SecureStorageBackend | null = null;
let backendResolved = false;
let backendOverride: SecureStorageBackend | null | undefined;
let missingBackendWarned = false;

function getAsyncStorage(): SecureStorageBackend {
  // Metro statically analyzes requires only when the module name is a literal
  // string. A variable-argument require is unresolvable at bundle time and is
  // replaced by a runtime throw, which would make every installed backend look
  // missing. Keep the module names inline (same pattern as session-manager.ts).
  return require('@react-native-async-storage/async-storage').default;
}

function getNativeModules(): Record<string, unknown> | null {
  try {
    // Keep the module name a literal so Metro statically resolves it (same
    // constraint as the backend requires below).
    const NativeModules = require('react-native').NativeModules;
    return NativeModules && typeof NativeModules === 'object'
      ? (NativeModules as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the SDK's own iOS Keychain bridge when the host app's native build
 * ships it. The bridge stores credential items with the After First Unlock
 * (ThisDeviceOnly) accessibility class, so a PushKit cold-start can read them
 * while the device is locked.
 */
function resolveNativeSecureStorageBackend(): SecureStorageBackend | null {
  const nativeModules = getNativeModules();
  if (!nativeModules) {
    return null;
  }

  const bridge = nativeModules.SecureStorageBridge as SecureStorageNativeModule | null | undefined;
  if (
    bridge &&
    typeof bridge.getSecureItem === 'function' &&
    typeof bridge.setSecureItem === 'function' &&
    typeof bridge.removeSecureItem === 'function'
  ) {
    return {
      getItem: (key: string) => bridge.getSecureItem(key),
      setItem: (key: string, value: string) => bridge.setSecureItem(key, value),
      removeItem: (key: string) => bridge.removeSecureItem(key),
    };
  }

  return null;
}

/**
 * errSecItemNotFound, as surfaced by the iOS Keychain through the fallback
 * backend's promise rejection: `react-native-encrypted-storage` rejects every
 * non-success `SecItemDelete` status, including "item already absent".
 */
const SEC_KEYCHAIN_ITEM_NOT_FOUND = '-25300';

function isKeychainItemNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    return code === SEC_KEYCHAIN_ITEM_NOT_FOUND;
  }
  if (typeof code === 'number') {
    return code === -25300;
  }
  return false;
}

/**
 * Wrap an encrypted-storage backend so that deleting an item that is already
 * absent resolves instead of rejecting. Clearing and purging remove all four
 * SDK-owned keys even though credential vs token authentication are mutually
 * exclusive and the push token is optional, so at least one deletion normally
 * targets an absent item; treating its not-found rejection as a real failure
 * made `clearStoredCredentials()` report failure after the values were gone,
 * and aborted a direct login's first persistence attempt after a reinstall.
 * Genuine Keychain failures still reject.
 */
function normalizeEncryptedStorageRemoval(backend: SecureStorageBackend): SecureStorageBackend {
  return {
    getItem: (key: string) => backend.getItem(key),
    setItem: (key: string, value: string) => backend.setItem(key, value),
    removeItem: async (key: string) => {
      try {
        await backend.removeItem(key);
      } catch (error) {
        if (!isKeychainItemNotFound(error)) {
          throw error;
        }
      }
    },
  };
}

/**
 * Resolve the encrypted-storage backend (`react-native-encrypted-storage`).
 * Returns null when the module is not installed in the host app; in that case
 * credentials are not persisted at all — they are never written to plain
 * AsyncStorage as a fallback.
 */
function resolveEncryptedStorageBackend(): SecureStorageBackend | null {
  try {
    const mod = require('react-native-encrypted-storage');
    const impl = mod && (mod.default ?? mod);
    if (
      impl &&
      typeof impl.setItem === 'function' &&
      typeof impl.getItem === 'function' &&
      typeof impl.removeItem === 'function'
    ) {
      return normalizeEncryptedStorageRemoval(impl as SecureStorageBackend);
    }
    return null;
  } catch {
    return null;
  }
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
export function resolveSecureBackend(): SecureStorageBackend | null {
  if (backendOverride !== undefined) {
    return backendOverride;
  }

  if (!backendResolved) {
    backendResolved = true;
    cachedBackend = resolveNativeSecureStorageBackend() ?? resolveEncryptedStorageBackend();
    if (!cachedBackend && !missingBackendWarned) {
      missingBackendWarned = true;
      console.warn(
        'TelnyxVoipClient: neither the iOS secure-storage bridge nor react-native-encrypted-storage is ' +
          'available; SIP credentials and tokens will not be persisted for automatic reconnection'
      );
    }
  }

  return cachedBackend;
}

/**
 * Every encrypted backend the SDK could have written credentials to: the
 * native bridge when present, plus the encrypted-storage fallback. The
 * cross-store removal, migration and purge paths use this so no copy survives
 * in a store the resolved backend does not cover.
 * @internal Test overrides pin this list to the overridden backend so suites
 * keep their single-store behavior; in production both stores are considered.
 */
function resolveAllEncryptedBackends(): SecureStorageBackend[] {
  if (backendOverride !== undefined) {
    return backendOverride ? [backendOverride] : [];
  }
  const backends = [resolveNativeSecureStorageBackend(), resolveEncryptedStorageBackend()];
  return backends.filter((backend): backend is SecureStorageBackend => backend !== null);
}

/** @internal Test hook: pin the backend used by resolveSecureBackend(). */
export function overrideSecureBackendForTesting(backend: SecureStorageBackend | null): void {
  backendOverride = backend;
}

/** @internal Test hook: clear a backend override and re-enable module resolution. */
export function resetSecureBackendForTesting(): void {
  backendOverride = undefined;
  backendResolved = false;
  missingBackendWarned = false;
}

export async function getSecureItem(key: string): Promise<string | null> {
  const backend = resolveSecureBackend();
  if (!backend) {
    return null;
  }
  return backend.getItem(key);
}

/**
 * Store a credential value in secure storage. Throws when the encrypted-storage
 * backend is not installed so callers never fall back to plain AsyncStorage.
 */
export async function setSecureItem(key: string, value: string): Promise<void> {
  const backend = resolveSecureBackend();
  if (!backend) {
    throw new Error(
      'react-native-encrypted-storage is not installed; refusing to store credentials in plain AsyncStorage'
    );
  }
  // A credential must never be persisted without its marker, and the marker
  // must never be established while retained credentials from a previous
  // installation are still present: otherwise a failed first write after a
  // reinstall would leave marker + retained keys, and the next load would
  // trust the marker and reconnect the previous account. The fresh-install
  // purge therefore runs before the marker is (re)written, and it throws
  // when the retained keys cannot be fully removed.
  await purgeRetainedCredentialsOnFreshInstall();
  await getAsyncStorage().setItem(SECURE_STORAGE_INSTALL_MARKER_KEY, '1');
  await backend.setItem(key, value);
}

export async function removeSecureItem(key: string): Promise<void> {
  let firstError: unknown;
  for (const backend of resolveAllEncryptedBackends()) {
    try {
      await backend.removeItem(key);
    } catch (error) {
      if (firstError === undefined) {
        firstError = error;
      }
    }
  }
  if (firstError !== undefined) {
    throw firstError;
  }
}

/**
 * The platform OS, or null when react-native is not importable (non-RN
 * environments). Inline literal require — same Metro bundling constraint as
 * the backend requires above.
 */
function getPlatformOs(): string | null {
  try {
    const Platform = require('react-native').Platform;
    return Platform && typeof Platform.OS === 'string' ? Platform.OS : null;
  } catch {
    return null;
  }
}

/**
 * Cross-store migration: credentials written through the encrypted-storage
 * fallback (a native build that did not ship — or had not yet linked —
 * SecureStorageBridge) must follow the app into the native bridge once it
 * becomes available. iOS only: the bridge and the fallback there use two
 * different Keychain services, so a bridge-only read would otherwise never
 * see the fallback values and the previously persisted login would vanish
 * until the user signs in again. On Android the two backends alias ONE
 * store — `react-native-encrypted-storage` and this SDK's bridge both write
 * the same `RN_ENCRYPTED_STORAGE_SHARED_PREF` file — so the bridge already
 * reads whatever the fallback wrote, and migrating (then deleting the
 * fallback copy) would erase the bridge's only copy of the credential.
 * Runs best-effort per key on every load: the bridge copy is written before
 * the fallback copy is deleted, a newer bridge value is never overwritten,
 * and a failed migration keeps the fallback copy in place for the next load
 * to retry. Returns the fallback values that are still the only usable copy
 * for this launch (their bridge write failed or was never reached): the
 * caller merges them into the snapshot, because resolveSecureBackend() reads
 * only the bridge and would otherwise report no usable credential even
 * though the fallback value survived. After the first successful pass the
 * fallback store is empty, so subsequent loads only pay for the four reads.
 */
async function migrateFallbackCredentialsToNativeBridge(): Promise<
  Partial<Record<string, string>>
> {
  const bridge = resolveNativeSecureStorageBackend();
  const fallback = resolveEncryptedStorageBackend();
  if (!bridge || !fallback) {
    return {};
  }
  if (getPlatformOs() !== 'ios') {
    return {};
  }

  const retained: Partial<Record<string, string>> = {};
  for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
    // Tracked outside the try so a catch that fires after the fallback read
    // can tell whether the bridge still lacks the value (the fallback copy
    // is then the only usable one for this launch).
    let fallbackValue: string | null | undefined;
    let bridgeValue: string | null | undefined;
    try {
      fallbackValue = await fallback.getItem(key);
      if (fallbackValue === null || fallbackValue === undefined) {
        continue;
      }
      bridgeValue = await bridge.getItem(key);
      if (bridgeValue === null || bridgeValue === undefined) {
        await bridge.setItem(key, fallbackValue);
      }
      await fallback.removeItem(key);
    } catch (error) {
      console.warn(
        `TelnyxVoipClient: failed to migrate stored credential '${key}' from the encrypted-storage fallback into the native bridge:`,
        error
      );
      if (
        fallbackValue !== null &&
        fallbackValue !== undefined &&
        (bridgeValue === null || bridgeValue === undefined)
      ) {
        retained[key] = fallbackValue;
      }
    }
  }
  return retained;
}

/**
 * One-time migration: move legacy plain-AsyncStorage credential values into
 * secure storage and delete the plain copies. A plain value is deleted only
 * after it was written to the secure backend, and never over a newer secure
 * value, so a failed migration keeps the legacy value in place instead of
 * losing it.
 */
export async function migrateLegacyCredentialStorage(): Promise<void> {
  const backend = resolveSecureBackend();
  if (!backend) {
    return;
  }

  const AsyncStorage = getAsyncStorage();
  let markerWritten = false;
  for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
    try {
      const legacyValue = await AsyncStorage.getItem(key);
      if (legacyValue === null || legacyValue === undefined) {
        continue;
      }
      // Ensure the fresh-install marker exists before the first encrypted
      // copy: an upgrade that lands legacy values in the secure store must
      // not look like a fresh install on the next read.
      if (!markerWritten) {
        await AsyncStorage.setItem(SECURE_STORAGE_INSTALL_MARKER_KEY, '1');
        markerWritten = true;
      }
      const secureValue = await backend.getItem(key);
      if (secureValue === null || secureValue === undefined) {
        await backend.setItem(key, legacyValue);
      }
      await AsyncStorage.removeItem(key);
    } catch (error) {
      console.warn(`TelnyxVoipClient: failed to migrate stored credential '${key}':`, error);
    }
  }
}

/**
 * Detect a fresh installation and purge retained credentials.
 *
 * Plain AsyncStorage is removed on uninstall while the iOS Keychain is not,
 * so encrypted credentials can outlive the plain store. When the install
 * marker is gone while encrypted credentials remain, this launch belongs to
 * a fresh installation (or the plain store was cleared) and reconnecting
 * with the retained values would silently resume the previous
 * installation's account — so the SDK-owned keys are removed instead and
 * callers see no credentials. Errors while reading the marker or the secure
 * values are re-thrown so a broken storage backend never silently reconnects,
 * and so does the first removal failure after every key has been attempted:
 * a partially purged installation keeps enough retained state that the load
 * must fail closed instead of reconnecting. `setSecureItem` runs this check
 * before writing its fresh-install marker for the same reason.
 */
async function purgeRetainedCredentialsOnFreshInstall(): Promise<void> {
  const AsyncStorage = getAsyncStorage();
  const marker = await AsyncStorage.getItem(SECURE_STORAGE_INSTALL_MARKER_KEY);
  if (marker !== null && marker !== undefined) {
    return; // same installation — the encrypted credentials are its own
  }

  const backends = resolveAllEncryptedBackends();
  if (backends.length === 0) {
    return; // credentials are never persisted without a backend
  }

  let retained = false;
  for (const backend of backends) {
    for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
      const value = await backend.getItem(key);
      if (value !== null && value !== undefined) {
        retained = true;
      }
    }
  }
  if (!retained) {
    return; // nothing retained in any encrypted store
  }

  console.warn(
    'TelnyxVoipClient: fresh install detected; removing retained credentials so the ' +
      'previous installation cannot reconnect automatically'
  );
  let firstError: unknown;
  for (const backend of backends) {
    for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
      try {
        await backend.removeItem(key);
      } catch (error) {
        if (firstError === undefined) {
          firstError = error;
        }
      }
    }
  }
  for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
    try {
      await AsyncStorage.removeItem(key);
    } catch (error) {
      if (firstError === undefined) {
        firstError = error;
      }
    }
  }
  if (firstError !== undefined) {
    console.warn(
      'TelnyxVoipClient: failed to fully remove retained credentials after fresh-install detection:',
      firstError
    );
    throw firstError;
  }
}

/**
 * Read the SIP username/password, credential token and push token from secure
 * storage, purging retained values after a fresh install, migrating legacy
 * plain-AsyncStorage copies first, and falling back to the retained
 * encrypted-storage copies a failed bridge migration left behind.
 */
export async function loadStoredCredentials(): Promise<StoredCredentialSnapshot> {
  await purgeRetainedCredentialsOnFreshInstall();
  const retainedFallback = await migrateFallbackCredentialsToNativeBridge();
  await migrateLegacyCredentialStorage();

  const [username, password, credentialToken, pushToken] = await Promise.all([
    getSecureItem(SECURE_STORAGE_USERNAME_KEY),
    getSecureItem(SECURE_STORAGE_PASSWORD_KEY),
    getSecureItem(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY),
    getSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY),
  ]);

  // The bridge-write failure above kept the fallback copy: use it for this
  // snapshot so the load does not report no usable credential while the
  // preserved value is still available for reconnection.
  return {
    username: username ?? retainedFallback[SECURE_STORAGE_USERNAME_KEY] ?? null,
    password: password ?? retainedFallback[SECURE_STORAGE_PASSWORD_KEY] ?? null,
    credentialToken:
      credentialToken ?? retainedFallback[SECURE_STORAGE_CREDENTIAL_TOKEN_KEY] ?? null,
    pushToken: pushToken ?? retainedFallback[SECURE_STORAGE_PUSH_TOKEN_KEY] ?? null,
  };
}

/**
 * Delete every stored credential copy: the encrypted values in the secure
 * backend and any legacy plain-AsyncStorage copies a failed migration may
 * have left behind. Every deletion is attempted (best-effort per key) and the
 * first failure is rethrown at the end so callers can retry the call.
 *
 * Preference keys (trickle ICE, push-when-active, missed-call notifications,
 * quality metrics, signaling environment, ICE servers) are never touched.
 */
export async function clearSecureCredentialStorage(): Promise<void> {
  let firstError: unknown;
  const recordFailure = (key: string, error: unknown) => {
    if (firstError === undefined) {
      firstError = error;
    }
    console.warn(`TelnyxVoipClient: failed to clear stored credential '${key}':`, error);
  };

  for (const backend of resolveAllEncryptedBackends()) {
    for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
      try {
        await backend.removeItem(key);
      } catch (error) {
        recordFailure(key, error);
      }
    }
  }

  const AsyncStorage = getAsyncStorage();
  for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
    try {
      await AsyncStorage.removeItem(key);
    } catch (error) {
      recordFailure(key, error);
    }
  }

  if (firstError !== undefined) {
    throw firstError;
  }
}
