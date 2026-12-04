import Foundation
import React
import Security

/**
 * Keychain-backed secure credential storage for the Telnyx Voice Commons SDK (iOS).
 *
 * SIP credentials and push tokens must stay readable when iOS cold-starts the app
 * from a PushKit call while the device is locked: the cold-start path in
 * session-manager.ts loads the stored login to reconnect, and a Keychain item is
 * only readable while locked when its accessibility class allows it.
 * `react-native-encrypted-storage` writes items without an accessibility class, so
 * iOS applies the platform default (`kSecAttrAccessibleWhenUnlocked`) and its reads
 * reject while locked (its issue #91), which leaves the stored login unreadable and
 * the incoming call missed. This bridge stores items with
 * `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`: readable while locked once the
 * device has been unlocked at least once after a reboot (Apple's recommended class
 * for background access), while still never leaving the device (no iCloud
 * synchronization, matching the non-synchronizable default of the fallback backend).
 *
 * Values are never logged. Read failures while locked surface as a rejection so the
 * load path fails closed instead of silently reconnecting.
 */
@objc(SecureStorageBridge)
class SecureStorageBridge: NSObject {
    /// Fixed service name qualifying every Keychain query this bridge issues.
    ///
    /// Generic-password identity on iOS includes the service attribute. Without it a
    /// query that matches only on `kSecAttrAccount` can return (and, on delete, remove)
    /// items belonging to other services whose account string happens to collide with an
    /// SDK key (e.g. an unrelated `@push_token` stored by the host app). Scoping reads,
    /// writes and deletes to this SDK-owned service keeps the bridge from touching the
    /// host app's own Keychain items.
    private static let service = "com.telnyx.rn-voice-commons.secure-storage"

    @objc
    static func requiresMainQueueSetup() -> Bool {
        return false
    }

    private static func baseQuery(key: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
    }

    @objc
    func getSecureItem(_ key: String,
                       resolver resolve: @escaping RCTPromiseResolveBlock,
                       rejecter reject: @escaping RCTPromiseRejectBlock) {
        var query = SecureStorageBridge.baseQuery(key: key)
        query[kSecReturnData as String] = kCFBooleanTrue
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)

        if status == errSecSuccess, let data = item as? Data {
            if let value = String(data: data, encoding: .utf8) {
                resolve(value)
            } else {
                reject("ERR_SECURE_STORAGE", "Secure storage value could not be decoded", nil)
            }
        } else if status == errSecItemNotFound {
            resolve(nil)
        } else if status == errSecInteractionNotAllowed {
            reject(
                "ERR_SECURE_STORAGE_LOCKED",
                "Secure storage is not available while the device is locked before its first unlock",
                nil
            )
        } else {
            reject("ERR_SECURE_STORAGE", "Keychain read failed with OSStatus \(status)", nil)
        }
    }

    @objc
    func setSecureItem(_ key: String,
                       value: String,
                       resolver resolve: @escaping RCTPromiseResolveBlock,
                       rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard let data = value.data(using: .utf8) else {
            reject("ERR_SECURE_STORAGE", "Credential value could not be encoded", nil)
            return
        }

        var attributes = SecureStorageBridge.baseQuery(key: key)
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        // Update an existing item in place instead of delete-then-add. SecItemUpdate
        // rewrites the value and accessibility class without removing the old
        // credential first, so a transient Keychain failure leaves the previously
        // valid value in place (the JS login paths warn and continue, and a lost
        // credential would break the next relaunch or cold-start reconnect).
        // SecItemAdd runs only when no item exists yet, where a failure cannot
        // destroy anything.
        var status = SecItemUpdate(
            SecureStorageBridge.baseQuery(key: key) as CFDictionary,
            [
                kSecValueData as String: data,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ] as CFDictionary
        )
        if status == errSecItemNotFound {
            status = SecItemAdd(attributes as CFDictionary, nil)
            if status == errSecDuplicateItem {
                // An item appeared between the update attempt and the add; update it
                // in place rather than deleting it, keeping the same
                // preserve-until-confirmed guarantee for the concurrent writer.
                status = SecItemUpdate(
                    SecureStorageBridge.baseQuery(key: key) as CFDictionary,
                    [
                        kSecValueData as String: data,
                        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                    ] as CFDictionary
                )
            }
        }
        if status == errSecSuccess {
            resolve(true)
        } else {
            reject("ERR_SECURE_STORAGE", "Keychain write failed with OSStatus \(status)", nil)
        }
    }

    @objc
    func removeSecureItem(_ key: String,
                          resolver resolve: @escaping RCTPromiseResolveBlock,
                          rejecter reject: @escaping RCTPromiseRejectBlock) {
        let status = SecItemDelete(SecureStorageBridge.baseQuery(key: key) as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            resolve(true)
        } else {
            reject("ERR_SECURE_STORAGE", "Keychain delete failed with OSStatus \(status)", nil)
        }
    }
}
