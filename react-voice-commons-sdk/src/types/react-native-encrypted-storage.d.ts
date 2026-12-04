/**
 * Ambient declaration for `react-native-encrypted-storage`.
 *
 * The library resolves the encrypted-storage backend at runtime through the
 * host app's installed `react-native-encrypted-storage` package (iOS Keychain /
 * Android EncryptedSharedPreferences). In the jest suite the module specifier
 * is mapped to `__mocks__/react-native-encrypted-storage.js`, whose in-memory
 * store also exposes the `__resetSecureStorageForTests` /
 * `__peekSecureStorageForTests` helpers used by tests. The declaration mirrors
 * both so TypeScript can type-check imports of either surface.
 */
declare module 'react-native-encrypted-storage' {
  interface EncryptedStorageStatic {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
    removeItem(key: string): Promise<void>;
    clear(): Promise<void>;
  }

  const EncryptedStorage: EncryptedStorageStatic & {
    /** @internal Test helper: clear the mock's in-memory store. */
    __resetSecureStorageForTests?: () => void;
    /** @internal Test helper: read a value from the mock's in-memory store. */
    __peekSecureStorageForTests?: (key: string) => string | null;
  };

  export default EncryptedStorage;
  export function __resetSecureStorageForTests(): void;
  export function __peekSecureStorageForTests(key: string): string | null;
}
