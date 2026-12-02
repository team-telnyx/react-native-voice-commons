import AsyncStorage from '@react-native-async-storage/async-storage';
import EncryptedStorage, { __resetSecureStorageForTests } from 'react-native-encrypted-storage';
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
      await setSecureItem(SECURE_STORAGE_USERNAME_KEY, 'sip-user');
      await setSecureItem(SECURE_STORAGE_PUSH_TOKEN_KEY, 'push-token');
      (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) =>
        key === SECURE_STORAGE_INSTALL_MARKER_KEY ? '1' : null
      );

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
  });
});
