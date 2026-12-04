/**
 * In-memory stand-in for `react-native-encrypted-storage`.
 *
 * The commons SDK resolves the encrypted-storage backend through a
 * jest moduleNameMapper, so every test runs against this double instead of the
 * native iOS Keychain / Android EncryptedSharedPreferences implementation. It
 * keeps the same promise-based API (setItem/getItem/removeItem/clear) and
 * exposes helpers to reset the simulated store between tests and inspect what
 * the SDK persisted.
 */
const store = new Map();

const EncryptedStorage = {
  getItem: jest.fn(async (key) => (store.has(key) ? store.get(key) : null)),
  setItem: jest.fn(async (key, value) => {
    store.set(key, value);
  }),
  removeItem: jest.fn(async (key) => {
    store.delete(key);
  }),
  clear: jest.fn(async () => {
    store.clear();
  }),
};

module.exports = {
  __esModule: true,
  default: EncryptedStorage,
  // Test helpers: reset the simulated secure store between tests and inspect
  // what the SDK persisted without going through per-test jest.mock wiring.
  __resetSecureStorageForTests: () => store.clear(),
  __peekSecureStorageForTests: (key) => (store.has(key) ? store.get(key) : null),
  __deleteSecureStorageForTests: (key) => {
    store.delete(key);
  },
};
