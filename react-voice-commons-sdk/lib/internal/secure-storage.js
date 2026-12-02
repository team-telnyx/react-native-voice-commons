'use strict';
/**
 * Secure credential storage for the Telnyx Voice Commons SDK.
 *
 * The SIP username, SIP password, credential token and push token must never
 * live in plain AsyncStorage: on Android the app-private preferences file is
 * extractable via `adb backup` (SEC-263 / SEC-279), and on iOS plain storage
 * bypasses the hardware-backed Keychain. This module writes those values
 * through `react-native-encrypted-storage`, which stores them in the iOS
 * Keychain and in Android EncryptedSharedPreferences (Keystore-backed), and
 * migrates any legacy AsyncStorage copies out of the plain store the first
 * time the SDK reads or writes credentials.
 */
Object.defineProperty(exports, '__esModule', { value: true });
exports.SECURE_STORAGE_PUSH_TOKEN_KEY =
  exports.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY =
  exports.SECURE_STORAGE_PASSWORD_KEY =
  exports.SECURE_STORAGE_USERNAME_KEY =
    void 0;
exports.resolveSecureBackend = resolveSecureBackend;
exports.overrideSecureBackendForTesting = overrideSecureBackendForTesting;
exports.resetSecureBackendForTesting = resetSecureBackendForTesting;
exports.getSecureItem = getSecureItem;
exports.setSecureItem = setSecureItem;
exports.removeSecureItem = removeSecureItem;
exports.migrateLegacyCredentialStorage = migrateLegacyCredentialStorage;
exports.loadStoredCredentials = loadStoredCredentials;
exports.clearSecureCredentialStorage = clearSecureCredentialStorage;
exports.SECURE_STORAGE_USERNAME_KEY = '@telnyx_username';
exports.SECURE_STORAGE_PASSWORD_KEY = '@telnyx_password';
exports.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY = '@credential_token';
exports.SECURE_STORAGE_PUSH_TOKEN_KEY = '@push_token';
const SECURE_STORAGE_CREDENTIAL_KEYS = [
  exports.SECURE_STORAGE_USERNAME_KEY,
  exports.SECURE_STORAGE_PASSWORD_KEY,
  exports.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
  exports.SECURE_STORAGE_PUSH_TOKEN_KEY,
];
let cachedBackend = null;
let backendResolved = false;
let backendOverride;
let missingBackendWarned = false;
function getAsyncStorage() {
  // Metro statically analyzes requires only when the module name is a literal
  // string. A variable-argument require is unresolvable at bundle time and is
  // replaced by a runtime throw, which would make every installed backend look
  // missing. Keep the module names inline (same pattern as session-manager.ts).
  return require('@react-native-async-storage/async-storage').default;
}
/**
 * Resolve the encrypted-storage backend (`react-native-encrypted-storage`).
 * Returns null when the module is not installed in the host app; in that case
 * credentials are not persisted at all — they are never written to plain
 * AsyncStorage as a fallback.
 */
function resolveSecureBackend() {
  if (backendOverride !== undefined) {
    return backendOverride;
  }
  if (!backendResolved) {
    backendResolved = true;
    try {
      const mod = require('react-native-encrypted-storage');
      const impl = mod && (mod.default ?? mod);
      if (
        impl &&
        typeof impl.setItem === 'function' &&
        typeof impl.getItem === 'function' &&
        typeof impl.removeItem === 'function'
      ) {
        cachedBackend = impl;
      }
    } catch (error) {
      cachedBackend = null;
    }
    if (!cachedBackend && !missingBackendWarned) {
      missingBackendWarned = true;
      console.warn(
        'TelnyxVoipClient: react-native-encrypted-storage is not installed; SIP credentials ' +
          'and tokens will not be persisted for automatic reconnection'
      );
    }
  }
  return cachedBackend;
}
/** @internal Test hook: pin the backend used by resolveSecureBackend(). */
function overrideSecureBackendForTesting(backend) {
  backendOverride = backend;
}
/** @internal Test hook: clear a backend override and re-enable module resolution. */
function resetSecureBackendForTesting() {
  backendOverride = undefined;
  backendResolved = false;
  missingBackendWarned = false;
}
async function getSecureItem(key) {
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
async function setSecureItem(key, value) {
  const backend = resolveSecureBackend();
  if (!backend) {
    throw new Error(
      'react-native-encrypted-storage is not installed; refusing to store credentials in plain AsyncStorage'
    );
  }
  await backend.setItem(key, value);
}
async function removeSecureItem(key) {
  const backend = resolveSecureBackend();
  if (!backend) {
    return;
  }
  await backend.removeItem(key);
}
/**
 * One-time migration: move legacy plain-AsyncStorage credential values into
 * secure storage and delete the plain copies. A plain value is deleted only
 * after it was written to the secure backend, and never over a newer secure
 * value, so a failed migration keeps the legacy value in place instead of
 * losing it.
 */
async function migrateLegacyCredentialStorage() {
  const backend = resolveSecureBackend();
  if (!backend) {
    return;
  }
  const AsyncStorage = getAsyncStorage();
  for (const key of SECURE_STORAGE_CREDENTIAL_KEYS) {
    try {
      const legacyValue = await AsyncStorage.getItem(key);
      if (legacyValue === null || legacyValue === undefined) {
        continue;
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
 * Read the SIP username/password, credential token and push token from secure
 * storage, migrating legacy plain-AsyncStorage copies first.
 */
async function loadStoredCredentials() {
  await migrateLegacyCredentialStorage();
  const [username, password, credentialToken, pushToken] = await Promise.all([
    getSecureItem(exports.SECURE_STORAGE_USERNAME_KEY),
    getSecureItem(exports.SECURE_STORAGE_PASSWORD_KEY),
    getSecureItem(exports.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY),
    getSecureItem(exports.SECURE_STORAGE_PUSH_TOKEN_KEY),
  ]);
  return { username, password, credentialToken, pushToken };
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
async function clearSecureCredentialStorage() {
  let firstError;
  const recordFailure = (key, error) => {
    if (firstError === undefined) {
      firstError = error;
    }
    console.warn(`TelnyxVoipClient: failed to clear stored credential '${key}':`, error);
  };
  const backend = resolveSecureBackend();
  if (backend) {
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
