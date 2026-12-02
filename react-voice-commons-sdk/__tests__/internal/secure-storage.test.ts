import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';
import EncryptedStorage, {
  __deleteSecureStorageForTests,
  __peekSecureStorageForTests,
  __resetSecureStorageForTests,
} from 'react-native-encrypted-storage';
import {
  SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
  SECURE_STORAGE_PASSWORD_KEY,
  SECURE_STORAGE_PUSH_TOKEN_KEY,
  SECURE_STORAGE_USERNAME_KEY,
  SECURE_STORAGE_INSTALL_MARKER_KEY,
  clearSecureCredentialStorage,
  getSecureItem,
  loadStoredCredentials,
  migrateLegacyCredentialStorage,
  overrideSecureBackendForTesting,
  removeSecureItem,
  resetSecureBackendForTesting,
  setSecureItem,
} from '../../src/internal/secure-storage';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));

describe('secure credential storage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetSecureStorageForTests();
    resetSecureBackendForTesting();
  });

  afterEach(() => {
    resetSecureBackendForTesting();
  });

  it('writes credential values to encrypted storage and never to AsyncStorage', async () => {
    await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
    await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');

    expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');
    expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@telnyx_password', 'sip-password');
    // The only plain-AsyncStorage write is the fresh-install marker that lets
    // the load path detect a fresh installation (see loadStoredCredentials).
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(SECURE_STORAGE_INSTALL_MARKER_KEY, '1');
    expect(AsyncStorage.setItem).not.toHaveBeenCalledWith(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
    expect(AsyncStorage.setItem).not.toHaveBeenCalledWith(
      SECURE_STORAGE_PASSWORD_KEY,
      'sip-password'
    );
  });

  it('fails closed when the encrypted-storage backend is missing', async () => {
    overrideSecureBackendForTesting(null);

    await expect(setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user')).rejects.toThrow(
      /react-native-encrypted-storage is not installed/
    );
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBeNull();
  });

  it('reads values back from encrypted storage', async () => {
    await setSecureItem(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY, 'credential-token');

    await expect(getSecureItem(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY)).resolves.toBe(
      'credential-token'
    );
  });

  it('removes values from encrypted storage and is a no-op without a backend', async () => {
    await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'push-token');
    await removeSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY);

    expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@push_token');
    await expect(getSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY)).resolves.toBeNull();

    overrideSecureBackendForTesting(null);
    await expect(removeSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY)).resolves.toBeUndefined();
  });

  describe('migration from legacy plain AsyncStorage', () => {
    it('moves legacy plain values into encrypted storage and deletes the plain copies', async () => {
      const legacyValues: Record<string, string> = {
        '@telnyx_username': 'sip-user',
        '@telnyx_password': 'sip-password',
        '@credential_token': 'credential-token',
        '@push_token': 'push-token',
      };
      (AsyncStorage.getItem as jest.Mock).mockImplementation(
        async (key: string) => legacyValues[key] ?? null
      );
      (AsyncStorage.removeItem as jest.Mock).mockResolvedValue(undefined);

      await expect(loadStoredCredentials()).resolves.toEqual({
        username: 'sip-user',
        password: 'sip-password',
        credentialToken: 'credential-token',
        pushToken: 'push-token',
      });

      expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');
      expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@telnyx_password', 'sip-password');
      expect(EncryptedStorage.setItem).toHaveBeenCalledWith(
        '@credential_token',
        'credential-token'
      );
      expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@push_token', 'push-token');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@credential_token');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@push_token');
    });

    it('does not overwrite a newer secure value with a legacy one', async () => {
      await setSecureItem(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY, 'fresh-token');
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY
          ? '1'
          : key === SECURE_STORAGE_CREDENTIAL_TOKEN_KEY
            ? 'stale-token'
            : null
      );

      await expect(loadStoredCredentials()).resolves.toMatchObject({
        credentialToken: 'fresh-token',
      });
      expect(EncryptedStorage.setItem).not.toHaveBeenCalledWith('@credential_token', 'stale-token');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@credential_token');
    });

    it('keeps the legacy plain value when the secure write fails', async () => {
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_USERNAME_KEY ? 'sip-user' : null
      );
      const failingBackend = {
        getItem: jest.fn().mockResolvedValue(null),
        setItem: jest.fn().mockRejectedValue(new Error('keychain unavailable')),
        removeItem: jest.fn().mockResolvedValue(undefined),
      };
      overrideSecureBackendForTesting(failingBackend);

      await expect(loadStoredCredentials()).resolves.toMatchObject({ username: null });

      expect(failingBackend.setItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');
      expect(AsyncStorage.removeItem).not.toHaveBeenCalledWith('@telnyx_username');
    });

    it('is a no-op when there are no legacy values to migrate', async () => {
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);

      await expect(migrateLegacyCredentialStorage()).resolves.toBeUndefined();

      expect(EncryptedStorage.setItem).not.toHaveBeenCalled();
      expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    });
  });

  describe('clearSecureCredentialStorage', () => {
    it('removes every credential key from the encrypted store and AsyncStorage', async () => {
      // Same installation while seeding: writes only purge retained values on
      // a fresh install, so the marker must read as present here.
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');
      await setSecureItem(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY, 'credential-token');
      await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'push-token');

      await expect(clearSecureCredentialStorage()).resolves.toBeUndefined();

      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@credential_token');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@push_token');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledTimes(4);

      for (const key of [
        SECURE_STORAGE_USERNAME_KEY,
        SECURE_STORAGE_PASSWORD_KEY,
        SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
        SECURE_STORAGE_PUSH_TOKEN_KEY,
      ]) {
        await expect(getSecureItem(key)).resolves.toBeNull();
        expect(AsyncStorage.removeItem).toHaveBeenCalledWith(key);
      }

      await expect(loadStoredCredentials()).resolves.toEqual({
        username: null,
        password: null,
        credentialToken: null,
        pushToken: null,
      });
    });

    it('still removes legacy plain copies when the backend is missing', async () => {
      overrideSecureBackendForTesting(null);
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_USERNAME_KEY ? 'plain-user' : null
      );

      await expect(clearSecureCredentialStorage()).resolves.toBeUndefined();

      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@credential_token');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@push_token');
      expect(EncryptedStorage.removeItem).not.toHaveBeenCalled();
      await expect(loadStoredCredentials()).resolves.toMatchObject({ username: null });
    });

    it('deletes a failed secure key only once and still clears the plain copies', async () => {
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');

      const failingBackend = {
        getItem: jest.fn().mockResolvedValue(null),
        setItem: jest.fn().mockResolvedValue(undefined),
        removeItem: jest.fn(async (key: string) => {
          if (key === SECURE_STORAGE_PASSWORD_KEY) {
            throw new Error('keychain unavailable');
          }
        }),
      };
      overrideSecureBackendForTesting(failingBackend);

      await expect(clearSecureCredentialStorage()).rejects.toThrow('keychain unavailable');

      // The failing key was attempted once; the remaining secure keys were still attempted.
      expect(failingBackend.removeItem).toHaveBeenCalledTimes(4);
      expect(failingBackend.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_USERNAME_KEY);
      expect(failingBackend.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_PASSWORD_KEY);
      expect(failingBackend.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY);
      expect(failingBackend.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_PUSH_TOKEN_KEY);
      // Every plain copy is cleared too, so migration cannot resurrect the
      // values that were successfully deleted.
      for (const key of [
        SECURE_STORAGE_USERNAME_KEY,
        SECURE_STORAGE_PASSWORD_KEY,
        SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
        SECURE_STORAGE_PUSH_TOKEN_KEY,
      ]) {
        expect(AsyncStorage.removeItem).toHaveBeenCalledWith(key);
      }
    });
  });

  describe('fresh-install purge (retained iOS Keychain values)', () => {
    it('purges retained encrypted credentials when the install marker is gone', async () => {
      // Same installation while seeding: writes only purge retained values on
      // a fresh install, so the marker must read as present here.
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue('1');
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'old-user');
      await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'old-push');

      // Plain storage was wiped (fresh install / cleared app data) while the
      // Keychain kept the encrypted copies.
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);

      await expect(loadStoredCredentials()).resolves.toEqual({
        username: null,
        password: null,
        credentialToken: null,
        pushToken: null,
      });

      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@credential_token');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@push_token');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledTimes(4);
      await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBeNull();
      await expect(getSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY)).resolves.toBeNull();
    });

    it('keeps credentials when the install marker is present', async () => {
      // The marker must read as present from the first write on: writes only
      // purge retained values on a fresh install, and this installation has
      // its own credentials throughout.
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'push-token');

      await expect(loadStoredCredentials()).resolves.toMatchObject({
        username: 'sip-user',
        pushToken: 'push-token',
      });
      expect(EncryptedStorage.removeItem).not.toHaveBeenCalled();
    });

    it('does not purge anything when the marker read fails', async () => {
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      (AsyncStorage.getItem as jest.Mock).mockRejectedValue(new Error('async storage unavailable'));

      await expect(loadStoredCredentials()).rejects.toThrow('async storage unavailable');
      expect(EncryptedStorage.removeItem).not.toHaveBeenCalled();
    });

    it('rejects loadStoredCredentials when the purge cannot remove a retained key', async () => {
      const retained: Record<string, string> = {
        [SECURE_STORAGE_USERNAME_KEY]: 'old-user',
        [SECURE_STORAGE_PASSWORD_KEY]: 'old-password',
      };
      // Fresh install (plain store wiped), the Keychain kept two values, and
      // removing the password fails: the load must fail closed instead of
      // reconnecting the previous installation's account.
      const failingBackend = {
        getItem: jest.fn(async (key: string) => retained[key] ?? null),
        setItem: jest.fn().mockResolvedValue(undefined),
        removeItem: jest.fn(async (key: string) => {
          if (key === SECURE_STORAGE_PASSWORD_KEY) {
            throw new Error('keychain unavailable');
          }
        }),
      };
      overrideSecureBackendForTesting(failingBackend);
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);

      await expect(loadStoredCredentials()).rejects.toThrow('keychain unavailable');

      // Every key is still attempted once (best effort), and the value that
      // could not be removed survives for the next launch's purge to retry.
      expect(failingBackend.removeItem).toHaveBeenCalledTimes(4);
      expect(failingBackend.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_USERNAME_KEY);
      expect(failingBackend.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_PASSWORD_KEY);
      expect(AsyncStorage.removeItem).toHaveBeenCalledTimes(4);
      await expect(getSecureItem(SECURE_STORAGE_PASSWORD_KEY)).resolves.toBe('old-password');
    });

    it('purges retained credentials before writing the marker on a fresh-install write', async () => {
      // Same installation while seeding: writes only purge retained values on
      // a fresh install, so the marker must read as present here.
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue('1');
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'old-user');
      await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'old-push');

      // Fresh install: plain storage was wiped while the Keychain kept both
      // values. A direct loginWithToken() then writes a NEW credential.
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);

      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'new-user');

      // The retained values are gone from the secure store — the re-used key
      // was purged and re-written with the new value...
      await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBe('new-user');
      await expect(getSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY)).resolves.toBeNull();
      expect(EncryptedStorage.removeItem).toHaveBeenCalledTimes(4);
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_PUSH_TOKEN_KEY);
      // ...and their plain copies are gone too...
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_USERNAME_KEY);
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith(SECURE_STORAGE_PUSH_TOKEN_KEY);
      // ...while the marker is only written after the purge has finished: a
      // marker written while retained credentials are still present would make
      // the next load trust them and reconnect the previous account.
      let lastMarkerWriteOrder = 0;
      (AsyncStorage.setItem as jest.Mock).mock.calls.forEach((call: unknown[], index: number) => {
        if (call[0] === SECURE_STORAGE_INSTALL_MARKER_KEY) {
          lastMarkerWriteOrder = (AsyncStorage.setItem as jest.Mock).mock.invocationCallOrder[
            index
          ];
        }
      });
      expect(lastMarkerWriteOrder).toBeGreaterThan(0);
      for (const removalOrder of (AsyncStorage.removeItem as jest.Mock).mock.invocationCallOrder) {
        expect(removalOrder).toBeLessThan(lastMarkerWriteOrder);
      }
      for (const removalOrder of EncryptedStorage.removeItem.mock.invocationCallOrder) {
        expect(removalOrder).toBeLessThan(lastMarkerWriteOrder);
      }
    });

    it('fails the write without a marker when the fresh-install purge cannot finish', async () => {
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'old-user');
      const retainedBackend = {
        getItem: jest.fn(async (key: string) =>
          key === SECURE_STORAGE_USERNAME_KEY ? 'old-user' : null
        ),
        setItem: jest.fn().mockResolvedValue(undefined),
        removeItem: jest.fn(async (key: string) => {
          if (key === SECURE_STORAGE_USERNAME_KEY) {
            throw new Error('keychain unavailable');
          }
        }),
      };
      overrideSecureBackendForTesting(retainedBackend);
      // Reset the marker-write record from the seeding call above, then
      // simulate a fresh install (no marker in plain storage).
      (AsyncStorage.setItem as jest.Mock).mockClear();
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);

      await expect(setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'new-user')).rejects.toThrow(
        'keychain unavailable'
      );

      // No marker is established and no value is written while retained
      // credentials from a previous installation could not be purged.
      expect(AsyncStorage.setItem).not.toHaveBeenCalledWith(SECURE_STORAGE_INSTALL_MARKER_KEY, '1');
      expect(retainedBackend.setItem).not.toHaveBeenCalled();
    });
  });

  describe('native iOS secure-storage bridge', () => {
    // The bridge is exposed through react-native's NativeModules; in the jest
    // suite that object is the module-level `{}` from __mocks__/react-native.js,
    // so tests install a stand-in and clean it up afterwards.
    const setNativeBridge = (bridge: unknown) => {
      (NativeModules as unknown as Record<string, unknown>).SecureStorageBridge = bridge;
    };

    const makeNativeBridge = () => {
      const store = new Map<string, string>();
      const bridge = {
        getSecureItem: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
        setSecureItem: jest.fn(async (key: string, value: string) => {
          store.set(key, value);
        }),
        removeSecureItem: jest.fn(async (key: string) => {
          store.delete(key);
        }),
      };
      return bridge;
    };

    afterEach(() => {
      setNativeBridge(undefined);
      resetSecureBackendForTesting();
    });

    it('routes credential storage through the native Keychain bridge when available', async () => {
      const nativeBridge = makeNativeBridge();
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();
      // Same installation while writing: the marker must read as present so the
      // second write's fresh-install check does not purge the first write.
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );

      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');

      expect(nativeBridge.setSecureItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');
      expect(nativeBridge.setSecureItem).toHaveBeenCalledWith('@telnyx_password', 'sip-password');
      // The encrypted-storage backend is bypassed while the bridge is available.
      expect(EncryptedStorage.setItem).not.toHaveBeenCalledWith('@telnyx_username', 'sip-user');
      expect(EncryptedStorage.setItem).not.toHaveBeenCalledWith('@telnyx_password', 'sip-password');

      await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBe('sip-user');
      expect(nativeBridge.getSecureItem).toHaveBeenCalledWith('@telnyx_username');

      await removeSecureItem(SECURE_STORAGE_USERNAME_KEY);
      expect(nativeBridge.removeSecureItem).toHaveBeenCalledWith('@telnyx_username');
      await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBeNull();
    });

    it('migrates legacy plain copies into the native bridge and clears the plain store', async () => {
      const nativeBridge = makeNativeBridge();
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_USERNAME_KEY ? 'sip-user' : null
      );

      await expect(loadStoredCredentials()).resolves.toMatchObject({ username: 'sip-user' });

      expect(nativeBridge.setSecureItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');
      expect(EncryptedStorage.setItem).not.toHaveBeenCalledWith('@telnyx_username', 'sip-user');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
    });

    it('clears every credential through the native bridge', async () => {
      const nativeBridge = makeNativeBridge();
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'push-token');

      await expect(clearSecureCredentialStorage()).resolves.toBeUndefined();

      expect(nativeBridge.removeSecureItem).toHaveBeenCalledWith('@telnyx_username');
      expect(nativeBridge.removeSecureItem).toHaveBeenCalledWith('@telnyx_password');
      expect(nativeBridge.removeSecureItem).toHaveBeenCalledWith('@credential_token');
      expect(nativeBridge.removeSecureItem).toHaveBeenCalledWith('@push_token');
      // The clear also reaches the encrypted-storage fallback store, so a
      // later fallback-to-bridge migration cannot resurrect the credentials.
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@credential_token');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@push_token');
      await expect(loadStoredCredentials()).resolves.toEqual({
        username: null,
        password: null,
        credentialToken: null,
        pushToken: null,
      });
    });

    it('falls back to the encrypted-storage backend when the bridge is absent', async () => {
      const nativeBridge = makeNativeBridge();
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      expect(nativeBridge.setSecureItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');

      setNativeBridge(undefined);
      resetSecureBackendForTesting();
      await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');

      expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@telnyx_password', 'sip-password');
    });

    it('falls back to the encrypted-storage backend when the bridge surface is incomplete', async () => {
      setNativeBridge({ setSecureItem: jest.fn() });
      resetSecureBackendForTesting();

      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');

      expect(EncryptedStorage.setItem).toHaveBeenCalledWith('@telnyx_username', 'sip-user');
    });

    it('migrates encrypted fallback credentials into the native bridge on first load', async () => {
      // Same installation: the plain marker was written by the fallback-era
      // binary, so the fresh-install purge must not fire.
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );
      // Era 1: the binary had not linked the bridge; the fallback backend
      // holds the persisted login.
      await EncryptedStorage.setItem(SECURE_STORAGE_USERNAME_KEY, 'fallback-user');
      await EncryptedStorage.setItem(SECURE_STORAGE_PASSWORD_KEY, 'fallback-password');

      // Era 2: the app updates and the bridge becomes available.
      const nativeBridge = makeNativeBridge();
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();

      await expect(loadStoredCredentials()).resolves.toMatchObject({
        username: 'fallback-user',
        password: 'fallback-password',
      });

      // The values now live in the bridge (its own Keychain service)…
      expect(nativeBridge.setSecureItem).toHaveBeenCalledWith('@telnyx_username', 'fallback-user');
      expect(nativeBridge.setSecureItem).toHaveBeenCalledWith(
        '@telnyx_password',
        'fallback-password'
      );
      // …and the fallback copies are gone, so no later migration can resurrect
      // or duplicate them.
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(__peekSecureStorageForTests(SECURE_STORAGE_USERNAME_KEY)).toBeNull();
      expect(__peekSecureStorageForTests(SECURE_STORAGE_PASSWORD_KEY)).toBeNull();

      // A later load does not touch the (now empty) fallback store again.
      const removeCallsAfterMigration = EncryptedStorage.removeItem.mock.calls.length;
      await loadStoredCredentials();
      expect(EncryptedStorage.removeItem.mock.calls.length).toBe(removeCallsAfterMigration);
    });

    it('keeps a newer bridge value over a stale fallback copy', async () => {
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );
      const nativeBridge = makeNativeBridge();
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();

      // The bridge already holds the post-update credential; the fallback
      // store still holds the pre-update copy.
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'bridge-user');
      await EncryptedStorage.setItem(SECURE_STORAGE_USERNAME_KEY, 'stale-fallback-user');

      await expect(loadStoredCredentials()).resolves.toMatchObject({ username: 'bridge-user' });

      expect(nativeBridge.setSecureItem).not.toHaveBeenCalledWith(
        '@telnyx_username',
        'stale-fallback-user'
      );
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(__peekSecureStorageForTests(SECURE_STORAGE_USERNAME_KEY)).toBeNull();
    });

    it('returns the retained fallback value when the bridge migration write fails', async () => {
      // Same installation: the plain marker was written by the fallback-era
      // binary, so the fresh-install purge must not fire.
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );
      // Era 1: the fallback store holds the persisted login.
      await EncryptedStorage.setItem(SECURE_STORAGE_USERNAME_KEY, 'fallback-user');
      await EncryptedStorage.setItem(SECURE_STORAGE_PASSWORD_KEY, 'fallback-password');

      // Era 2: the app updates and the bridge becomes available, but its
      // write fails for the username — the migration catch keeps that fallback
      // copy in place while the password migrates successfully.
      const nativeBridge = makeNativeBridge();
      (nativeBridge.setSecureItem as jest.Mock).mockRejectedValueOnce(
        new Error('bridge write unavailable')
      );
      setNativeBridge(nativeBridge);
      resetSecureBackendForTesting();

      // The load must still surface the retained fallback value for the
      // current snapshot: resolveSecureBackend() reads only the bridge, whose
      // store lacks the failed key, so a cold-start push can reconnect with
      // the preserved credential while the next load retries the migration.
      await expect(loadStoredCredentials()).resolves.toMatchObject({
        username: 'fallback-user',
        password: 'fallback-password',
      });

      // Only the successful migration removed its fallback copy; the failed
      // one stays behind for the next load to retry.
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_password');
      expect(EncryptedStorage.removeItem).not.toHaveBeenCalledWith('@telnyx_username');
    });

    it('skips the cross-store migration on Android, where both backends alias one store', async () => {
      // On Android the fallback backend and this SDK's bridge write the SAME
      // SharedPreferences file (RN_ENCRYPTED_STORAGE_SHARED_PREF), so the
      // bridge already reads whatever the fallback wrote — and the migration's
      // trailing fallback deletion would erase the bridge's only copy of the
      // credential.
      const previousOS = Platform.OS;
      (Platform as { OS: string }).OS = 'android';
      try {
        (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
          key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
        );
        await EncryptedStorage.setItem(SECURE_STORAGE_USERNAME_KEY, 'fallback-user');

        // The bridge reads the same store the fallback wrote.
        const nativeBridge = makeNativeBridge();
        (nativeBridge.getSecureItem as jest.Mock).mockImplementation(async (key: string) =>
          __peekSecureStorageForTests(key)
        );
        setNativeBridge(nativeBridge);
        resetSecureBackendForTesting();

        await expect(loadStoredCredentials()).resolves.toMatchObject({
          username: 'fallback-user',
        });

        expect(nativeBridge.setSecureItem).not.toHaveBeenCalled();
        expect(EncryptedStorage.removeItem).not.toHaveBeenCalled();
        // The shared copy survives: the next bridge read still sees it.
        expect(__peekSecureStorageForTests(SECURE_STORAGE_USERNAME_KEY)).toBe('fallback-user');
        await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBe('fallback-user');
      } finally {
        (Platform as { OS: string }).OS = previousOS;
      }
    });
  });

  describe('encrypted-storage fallback removal normalization', () => {
    // The real backend's iOS removeItem rejects with errSecItemNotFound when
    // the item is already absent; the adapter must treat that as a successful
    // deletion so clearing/purging all four keys does not fail spuriously.
    let notFoundSpy: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
      notFoundSpy = jest
        .spyOn(EncryptedStorage, 'removeItem')
        .mockImplementation(async (key: string) => {
          if (__peekSecureStorageForTests(key) === null) {
            throw Object.assign(
              new Error('RNEncryptedStorageError: An error occured while removing value'),
              { code: '-25300' }
            );
          }
          __deleteSecureStorageForTests(key);
        });
    });

    afterEach(() => {
      notFoundSpy.mockRestore();
    });

    it('treats absent fallback items as successful deletions when clearing', async () => {
      // Credential auth only ever writes username/password; the credential
      // token and push token keys stay absent, so clearing hits not-found
      // removals for both — and must still resolve.
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');

      await expect(clearSecureCredentialStorage()).resolves.toBeUndefined();

      for (const key of [
        SECURE_STORAGE_USERNAME_KEY,
        SECURE_STORAGE_PASSWORD_KEY,
        SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
        SECURE_STORAGE_PUSH_TOKEN_KEY,
      ]) {
        await expect(getSecureItem(key)).resolves.toBeNull();
        expect(__peekSecureStorageForTests(key)).toBeNull();
        expect(AsyncStorage.removeItem).toHaveBeenCalledWith(key);
      }
    });

    it('treats an absent fallback item as a successful single-key removal', async () => {
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PASSWORD_KEY, 'sip-password');

      // The credential token was never written, so removing it exercises the
      // not-found path; the removal must succeed without touching the values
      // that are still stored.
      await expect(removeSecureItem(SECURE_STORAGE_CREDENTIAL_TOKEN_KEY)).resolves.toBeUndefined();

      await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBe('sip-user');
      await expect(getSecureItem(SECURE_STORAGE_PASSWORD_KEY)).resolves.toBe('sip-password');
    });

    it('completes the fresh-install purge when some keys are already absent', async () => {
      // Fresh install: the plain store is gone while the fallback Keychain
      // kept one value. The other three keys were never stored, so the purge
      // hits not-found removals — and must still finish instead of failing
      // closed on a cleanup that already succeeded.
      (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);
      await EncryptedStorage.setItem(SECURE_STORAGE_USERNAME_KEY, 'old-user');

      await expect(loadStoredCredentials()).resolves.toEqual({
        username: null,
        password: null,
        credentialToken: null,
        pushToken: null,
      });

      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      expect(EncryptedStorage.removeItem).toHaveBeenCalledWith('@push_token');
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('@telnyx_username');
      await expect(getSecureItem(SECURE_STORAGE_USERNAME_KEY)).resolves.toBeNull();
    });
  });
});
