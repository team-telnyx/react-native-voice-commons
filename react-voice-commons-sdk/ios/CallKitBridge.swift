import Foundation
import React

/// Keys and lifetime for push data that is consumed by the connection answering a VoIP push.
///
/// A push payload carries routing hints (`voice_sdk_id`) and the attach metadata for the
/// pending call. Those values belong to the CallKit call that is answering that push, so
/// they are stored together with the owning call ID and an issuance timestamp. Readers
/// ignore expired leases and cleanup only removes the lease owned by the call being
/// finished. This keeps a later ordinary login from inheriting a stale push identity.
enum TelnyxPushLease {
    static let actionKey = "pending_push_action"
    static let metadataKey = "pending_push_metadata"
    static let voipPushKey = "pending_voip_push"
    static let voipActionKey = "pending_voip_action"
    static let ownerKey = "pending_push_owner_call_id"
    static let pushCallIdKey = "pending_push_call_id"
    static let issuedAtKey = "pending_push_issued_at"
    static let callKitUUIDKey = "@pending_callkit_uuid"
    static let callKitAnswerKey = "pending_callkit_answer"

    /// Upper bound for a push lease that never reaches a terminal CallKit outcome. Normal
    /// flows are cleared explicitly when the push-answer connection completes, ends, is
    /// rejected, times out, or fails; this only prevents an abandoned lease from surviving
    /// indefinitely across app restarts.
    static let ttl: TimeInterval = 600

    static let allKeys = [
        actionKey,
        metadataKey,
        voipPushKey,
        voipActionKey,
        ownerKey,
        pushCallIdKey,
        issuedAtKey,
        callKitUUIDKey,
        callKitAnswerKey,
    ]
}

#if os(iOS)
    import CallKit
    import AVFoundation
    import UIKit
    import PushKit
    import UserNotifications
    import WebRTC

    /// Small synchronized dictionary used because React Native module methods
    /// and CXProvider delegate callbacks are not guaranteed to share a queue.
    public final class LockedDictionary<Key: Hashable, Value> {
        private var storage: [Key: Value] = [:]
        private let lock: NSRecursiveLock

        init(lock: NSRecursiveLock) {
            self.lock = lock
        }

        public subscript(key: Key) -> Value? {
            get {
                lock.lock()
                defer { lock.unlock() }
                return storage[key]
            }
            set {
                lock.lock()
                defer { lock.unlock() }
                storage[key] = newValue
            }
        }

        public var keys: [Key] {
            lock.lock()
            defer { lock.unlock() }
            return Array(storage.keys)
        }

        public var values: [Value] {
            lock.lock()
            defer { lock.unlock() }
            return Array(storage.values)
        }

        @discardableResult
        public func removeValue(forKey key: Key) -> Value? {
            lock.lock()
            defer { lock.unlock() }
            return storage.removeValue(forKey: key)
        }

        public func removeAll() {
            lock.lock()
            defer { lock.unlock() }
            storage.removeAll()
        }
    }

    @objc(CallKitBridge)
    class CallKitBridge: RCTEventEmitter {

        public static var shared: CallKitBridge?
        private var hasListeners = false

        override init() {
            super.init()
            CallKitBridge.shared = self

            // Explicitly initialize the CallKit manager when React Native bridge loads
            TelnyxCallKitManager.shared.setup()
            NSLog("TelnyxVoice: CallKitBridge initialized with TelnyxCallKitManager active")
        }

        override func supportedEvents() -> [String]! {
            return [
                "CallKitDidReceiveStartCallAction",
                "CallKitDidPerformAnswerCallAction",
                "CallKitDidPerformEndCallAction",
                "CallKitDidPerformHeldCallAction",
                "CallKitDidPerformSetMutedCallAction",
                "CallKitDidReceivePush",
                "AudioSessionActivated",
                "AudioSessionDeactivated",
                "AudioSessionFailed",
                "AudioRouteChanged",
                "CallAudioEvent",
            ]
        }

        override func startObserving() {
            hasListeners = true
            replayBufferedEvents()
        }

        override func stopObserving() {
            hasListeners = false
        }

        // CallKit actions can be performed before the RN bridge finishes loading
        // (killed-app push launch). Events emitted without listeners are lost
        // otherwise; buffer them and replay on startObserving — the same pattern
        // as RNVoipPushNotificationManager.sendEventWithNameWrapper.
        private var bufferedEvents: [[String: Any]] = []

        private func sendOrBufferEvent(withName name: String, body: [String: Any]) {
            if hasListeners {
                sendEvent(withName: name, body: body)
            } else {
                bufferedEvents.append(["name": name, "body": body])
            }
        }

        private func replayBufferedEvents() {
            let events = bufferedEvents
            bufferedEvents.removeAll()
            for event in events {
                guard let name = event["name"] as? String, let body = event["body"] else {
                    continue
                }
                sendEvent(withName: name, body: body)
            }
        }

        // Helper to get the CallKit manager
        private func getCallKitManager() -> TelnyxCallKitManager {
            return TelnyxCallKitManager.shared
        }

        // Direct event emission methods called by TelnyxVoiceAppDelegate
        @discardableResult
        public func emitCallEvent(_ eventName: String, callUUID: UUID, callData: [String: Any]?) -> Bool {
            let eventData: [String: Any] = [
                "callUUID": callUUID.uuidString,
                "callData": callData ?? [:],
            ]

            if hasListeners {
                sendEvent(withName: eventName, body: eventData)
                return true
            }

            // Buffer for replay when JS subscribes. Returning false preserves the
            // existing native persistence fallbacks (e.g. pending_callkit_answer).
            bufferedEvents.append(["name": eventName, "body": eventData])
            return false
        }

        @discardableResult
        public func emitHeldCallEvent(
            callUUID: UUID, isOnHold: Bool, callData: [String: Any]?
        ) -> Bool {
            let eventData: [String: Any] = [
                "callUUID": callUUID.uuidString,
                "isOnHold": isOnHold,
                "callData": callData ?? [:],
            ]

            if hasListeners {
                sendEvent(withName: "CallKitDidPerformHeldCallAction", body: eventData)
                return true
            }

            bufferedEvents.append(["name": "CallKitDidPerformHeldCallAction", "body": eventData])
            return false
        }

        @discardableResult
        public func emitMutedCallEvent(callUUID: UUID, isMuted: Bool) -> Bool {
            guard hasListeners else { return false }
            sendEvent(
                withName: "CallKitDidPerformSetMutedCallAction",
                body: ["callUUID": callUUID.uuidString, "isMuted": isMuted])
            return true
        }

        // Event emission method for audio session changes
        public func emitAudioSessionEvent(_ eventName: String, data: [String: Any]) {
            sendOrBufferEvent(withName: eventName, body: data)
        }

        // MARK: - React Native Exported Methods

        @objc func startOutgoingCall(
            _ callUUID: String, handle: String, displayName: String,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let callController = manager.callKitController else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            let callHandle = CXHandle(type: .phoneNumber, value: handle)
            let startCallAction = CXStartCallAction(call: uuid, handle: callHandle)
            let transaction = CXTransaction(action: startCallAction)

            manager.activeCalls[uuid] = [
                "caller": displayName,
                "handle": handle,
                "uuid": uuid.uuidString,
                "direction": "outgoing",
                // VSDK-771 AFK review: align internal source tag with the
                // new prefixed convention so grep-based family completeness
                // (webrtc-react-native / webrtc-react-native-commons) is
                // clean across the SDK. Not consumed by the wire contract.
                "source": "webrtc-react-native",
            ]

            callController.request(transaction) { error in
                if let error = error {
                    manager.activeCalls.removeValue(forKey: uuid)
                    reject("START_CALL_ERROR", error.localizedDescription, error)
                } else {
                    resolve(["success": true, "callUUID": callUUID])
                }
            }
        }

        @objc func reportIncomingCall(
            _ callUUID: String, handle: String, displayName: String,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let provider = manager.callKitProvider else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            let callHandle = CXHandle(type: .phoneNumber, value: handle)
            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = callHandle
            callUpdate.hasVideo = false
            callUpdate.localizedCallerName = displayName
            callUpdate.supportsHolding = true

            manager.activeCalls[uuid] = [
                "caller": displayName,
                "handle": handle,
                "uuid": uuid.uuidString,
                "direction": "incoming",
                // VSDK-771 AFK review: align internal source tag with the
                // new prefixed convention. See outgoing branch above.
                "source": "webrtc-react-native",
                "isCallKitRegistered": false,
            ]

            provider.reportNewIncomingCall(with: uuid, update: callUpdate) { error in
                if let error = error {
                    manager.activeCalls.removeValue(forKey: uuid)
                    reject("INCOMING_CALL_ERROR", error.localizedDescription, error)
                } else {
                    manager.markCallKitRegistered(uuid)
                    resolve(["success": true, "callUUID": callUUID])
                }
            }
        }

        @objc func endCall(
            _ callUUID: String, resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let callController = manager.callKitController else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            let endCallAction = CXEndCallAction(call: uuid)
            let transaction = CXTransaction(action: endCallAction)

            callController.request(transaction) { error in
                if let error = error {
                    reject("END_CALL_ERROR", error.localizedDescription, error)
                } else {
                    resolve(["success": true, "callUUID": callUUID])
                }
            }
        }

        @objc func completeHeldCallAction(
            _ callUUID: String, success: Bool,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            let completeAction = {
                guard manager.heldActionsAwaitingSignaling.removeValue(forKey: uuid) != nil else {
                    reject("NO_PENDING_HELD_ACTION", "No pending held action for UUID", nil)
                    return
                }

                if !success {
                    NSLog("TelnyxVoice: held-state signaling failed for \(uuid)")
                }
                resolve(["success": success, "callUUID": callUUID])
            }

            if Thread.isMainThread {
                completeAction()
            } else {
                DispatchQueue.main.async(execute: completeAction)
            }
        }

        @objc func setCallHeld(
            _ callUUID: String, isOnHold: Bool,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let callController = manager.callKitController else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            guard manager.activeCalls[uuid] != nil else {
                reject("UNKNOWN_CALL", "Call must be registered with CallKit", nil)
                return
            }

            let action = CXSetHeldCallAction(call: uuid, onHold: isOnHold)
            let transaction = CXTransaction(action: action)
            callController.request(transaction) { error in
                if let error = error {
                    reject("SET_HELD_ERROR", error.localizedDescription, error)
                } else {
                    resolve([
                        "success": true,
                        "callUUID": callUUID,
                        "isOnHold": isOnHold,
                    ])
                }
            }
        }

        @objc func swapCalls(
            _ activeCallUUID: String, heldCallUUID: String,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let activeUUID = UUID(uuidString: activeCallUUID),
                let heldUUID = UUID(uuidString: heldCallUUID)
            else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            guard activeUUID != heldUUID else {
                reject("INVALID_SWAP", "Active and held call UUIDs must be different", nil)
                return
            }

            let manager = getCallKitManager()
            guard let callController = manager.callKitController else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            guard manager.activeCalls[activeUUID] != nil,
                manager.activeCalls[heldUUID] != nil
            else {
                reject("UNKNOWN_CALL", "Both calls must be registered with CallKit", nil)
                return
            }

            let actions: [CXAction] = [
                CXSetHeldCallAction(call: activeUUID, onHold: true),
                CXSetHeldCallAction(call: heldUUID, onHold: false),
            ]
            let transaction = CXTransaction(actions: actions)

            callController.request(transaction) { error in
                if let error = error {
                    reject("SWAP_CALLS_ERROR", error.localizedDescription, error)
                } else {
                    resolve([
                        "success": true,
                        "activeCallUUID": activeCallUUID,
                        "heldCallUUID": heldCallUUID,
                    ])
                }
            }
        }

        @objc func answerCall(
            _ callUUID: String, resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let callController = manager.callKitController else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            guard manager.isCallKitRegistered(uuid) else {
                reject(
                    "UNKNOWN_CALL",
                    "Call was not registered with CallKit or its registration was rejected",
                    nil
                )
                return
            }

            // Mark this call as already answered to prevent duplicate emission
            if var callData = manager.activeCalls[uuid] {
                callData["isAlreadyAnswered"] = true
                manager.activeCalls[uuid] = callData
            }

            let answerCallAction = CXAnswerCallAction(call: uuid)
            let transaction = CXTransaction(action: answerCallAction)

            callController.request(transaction) { error in
                if let error = error {
                    manager.clearPendingPushData(for: callUUID)
                    reject("ANSWER_CALL_ERROR", error.localizedDescription, error)
                } else {
                    resolve(["success": true, "callUUID": callUUID])
                }
            }
        }

        @objc func isCallRegistered(
            _ callUUID: String, resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let registered = getCallKitManager().isCallKitRegistered(uuid)
            resolve([
                "registered": registered,
                "callUUID": callUUID,
            ])
        }

        @objc func reportCallConnected(
            _ callUUID: String, resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let provider = manager.callKitProvider else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            provider.reportOutgoingCall(with: uuid, connectedAt: Date())

            // Fulfill deferred CXAnswerCallAction now that peer connection is ready
            if let pendingAction = manager.pendingAnswerActions.removeValue(forKey: uuid) {
                NSLog("TelnyxVoice: reportCallConnected - fulfilling deferred CXAnswerCallAction")
                pendingAction.fulfill()
            }
            // Answered calls need this as much as outgoing ones: CallKit activates the session
            // asynchronously after fulfill(), and the verification waits for that activation.
            manager.verifyAudioAfterConnection(for: uuid)

            // The push-answer connection has consumed its push metadata.
            manager.clearPendingPushData(for: callUUID)

            resolve(["success": true])
        }

        @objc func restartAudioDevice(
            _ callUUID: String, reason: String,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            let uuid = UUID(uuidString: callUUID)
            DispatchQueue.main.async {
                let restarted = self.getCallKitManager().restartWebRTCAudio(
                    for: uuid, reason: reason)
                resolve(["restarted": restarted])
            }
        }

        #if DEBUG
            @objc func simulateAudioSetupRace(
                _ callUUID: String,
                delayMilliseconds: NSNumber,
                resolver resolve: @escaping RCTPromiseResolveBlock,
                rejecter reject: @escaping RCTPromiseRejectBlock
            ) {
                guard let uuid = UUID(uuidString: callUUID) else {
                    reject("INVALID_UUID", "Invalid UUID format", nil)
                    return
                }
                getCallKitManager().simulateAudioSetupRace(
                    for: uuid,
                    delay: delayMilliseconds.doubleValue / 1_000
                )
                resolve(["scheduled": true, "delayMilliseconds": delayMilliseconds])
            }
        #endif

        @objc func reportCallEnded(
            _ callUUID: String, reason: NSNumber,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let provider = manager.callKitProvider else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            let endReason = CXCallEndedReason(rawValue: reason.intValue) ?? .remoteEnded
            provider.reportCall(with: uuid, endedAt: Date(), reason: endReason)
            manager.activeCalls.removeValue(forKey: uuid)
            manager.pendingAnswerActions.removeValue(forKey: uuid)?.fail()
            manager.heldActionsAwaitingSignaling.removeValue(forKey: uuid)
            manager.clearPendingPushData(for: callUUID)
            resolve(["success": true])
        }

        @objc func getActiveCalls(
            _ resolver: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            let manager = getCallKitManager()
            let activeCalls = Array(manager.activeCalls.values)
            resolver(activeCalls)
        }

        @objc func updateCall(
            _ callUUID: String, displayName: String, handle: String,
            resolver resolve: @escaping RCTPromiseResolveBlock,
            rejecter reject: @escaping RCTPromiseRejectBlock
        ) {
            guard let uuid = UUID(uuidString: callUUID) else {
                reject("INVALID_UUID", "Invalid UUID format", nil)
                return
            }

            let manager = getCallKitManager()
            guard let provider = manager.callKitProvider else {
                reject("NO_CALLKIT", "CallKit not available", nil)
                return
            }

            let callHandle = CXHandle(type: .phoneNumber, value: handle)
            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = callHandle
            callUpdate.localizedCallerName = displayName
            callUpdate.supportsHolding = true

            provider.reportCall(with: uuid, updated: callUpdate)
            resolve(["success": true])
        }
    }

    // MARK: - Missed Call
    enum TelnyxVoiceUserDefaultsKey {
        static let missedCallNotificationsEnabled = "telnyx_enable_missed_call_notifications"
    }

    private enum TelnyxMissedCallPush {
        static let processedMissedCallIdsKey = "telnyx_processed_missed_call_ids"
        private static let missedCallMarkerKeys: Set<String> = [
            "is_missed_call",
            "message",
            "missed",
            "missed_call",
            "notification_type",
            "push_type",
            "type",
        ]
        private static let affirmativeMissedCallValues: Set<String> = [
            "1",
            "missed",
            "missed call",
            "true",
            "yes",
        ]

        static func isMissedCallPayload(_ payload: [AnyHashable: Any]) -> Bool {
            return containsMissedCallMarker(payload)
        }

        static func stableIdentifier(from payload: [AnyHashable: Any]) -> String {
            if let callId = callId(from: payload), !callId.isEmpty {
                return callId
            }

            return "payload-\(hashHex(canonicalString(from: payload)))"
        }

        static func uuid(from identifier: String) -> UUID {
            if let uuid = UUID(uuidString: identifier) {
                return uuid
            }

            let firstHash = hashHex(identifier)
            let secondHash = hashHex("telnyx-\(identifier)")
            let uuidString =
                "\(firstHash.prefix(8))-\(firstHash.dropFirst(8).prefix(4))-\(firstHash.dropFirst(12).prefix(4))-\(secondHash.prefix(4))-\(secondHash.dropFirst(4).prefix(12))"

            return UUID(uuidString: uuidString) ?? UUID()
        }

        static func callId(from payload: [AnyHashable: Any]) -> String? {
            return stringValue(for: ["call_id", "callId"], in: payload)
        }

        static func callerName(from payload: [AnyHashable: Any]) -> String {
            return stringValue(for: ["caller_name", "caller", "from"], in: payload)
                ?? callerNumber(from: payload)
        }

        static func callerNumber(from payload: [AnyHashable: Any]) -> String {
            return stringValue(for: ["caller_number", "caller", "from"], in: payload)
                ?? "Unknown Caller"
        }

        static func missedCallNotificationsEnabled() -> Bool {
            // bool(forKey:) returns false for both "unset" and "false"; default to enabled
            // unless the app explicitly stores a preference.
            guard
                UserDefaults.standard.object(
                    forKey: TelnyxVoiceUserDefaultsKey.missedCallNotificationsEnabled) != nil
            else {
                return true
            }
            return UserDefaults.standard.bool(
                forKey: TelnyxVoiceUserDefaultsKey.missedCallNotificationsEnabled)
        }

        private static func stringValue(for keys: [String], in payload: [AnyHashable: Any]) -> String? {
            if let metadata = payload["metadata"] as? [AnyHashable: Any],
                let value = firstStringValue(for: keys, in: metadata)
            {
                return value
            }

            if let metadata = payload["metadata"] as? [String: Any],
                let value = firstStringValue(for: keys, in: metadata)
            {
                return value
            }

            return firstStringValue(for: keys, in: payload)
        }

        private static func firstStringValue(for keys: [String], in dictionary: [AnyHashable: Any])
            -> String?
        {
            for key in keys {
                if let value = dictionary[key] as? String, !value.isEmpty {
                    return value
                }
            }
            return nil
        }

        private static func firstStringValue(for keys: [String], in dictionary: [String: Any])
            -> String?
        {
            for key in keys {
                if let value = dictionary[key] as? String, !value.isEmpty {
                    return value
                }
            }
            return nil
        }

        private static func containsMissedCallMarker(_ value: Any, key: String? = nil) -> Bool {
            if let key = key, missedCallMarkerKeys.contains(normalizedPayloadKey(key)) {
                if let boolValue = value as? Bool {
                    return boolValue
                }

                if let stringValue = value as? String {
                    return affirmativeMissedCallValues.contains(normalizedMissedCallValue(stringValue))
                }
            }

            if let stringValue = value as? String {
                let normalized = normalizedMissedCallValue(stringValue)
                if normalized == "missed call" || normalized == "missed" {
                    return true
                }
            }

            if let dictionary = value as? [AnyHashable: Any] {
                return dictionary.contains { rawKey, nestedValue in
                    containsMissedCallMarker(nestedValue, key: String(describing: rawKey))
                }
            }

            if let dictionary = value as? [String: Any] {
                return dictionary.contains { key, nestedValue in
                    containsMissedCallMarker(nestedValue, key: key)
                }
            }

            if let array = value as? [Any] {
                return array.contains { containsMissedCallMarker($0) }
            }

            return false
        }

        private static func normalizedPayloadKey(_ key: String) -> String {
            return key
                .lowercased()
                .replacingOccurrences(of: "-", with: "_")
                .replacingOccurrences(of: " ", with: "_")
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }

        private static func normalizedMissedCallValue(_ value: String) -> String {
            return value
                .lowercased()
                .replacingOccurrences(of: "_", with: " ")
                .replacingOccurrences(of: "-", with: " ")
                .replacingOccurrences(of: "!", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }

        private static func canonicalString(from value: Any) -> String {
            if let dictionary = value as? [AnyHashable: Any] {
                return dictionary
                    .map { (String(describing: $0.key), $0.value) }
                    .sorted { $0.0 < $1.0 }
                    .map { "\($0):\(canonicalString(from: $1))" }
                    .joined(separator: "|")
            }

            if let dictionary = value as? [String: Any] {
                return dictionary
                    .sorted { $0.key < $1.key }
                    .map { "\($0):\(canonicalString(from: $1))" }
                    .joined(separator: "|")
            }

            if let array = value as? [Any] {
                return array.map { canonicalString(from: $0) }.joined(separator: ",")
            }

            return String(describing: value)
        }

        private static func hashHex(_ value: String) -> String {
            let prime: UInt64 = 1_099_511_628_211
            var hash: UInt64 = 14_695_981_039_346_656_037

            for byte in value.utf8 {
                hash ^= UInt64(byte)
                hash = hash &* prime
            }

            return String(format: "%016llx", hash)
        }
    }

    // MARK: - TelnyxCallKitManager
    /// TelnyxCallKitManager - Automatically handles CallKit integration for Telnyx Voice
    /// This class sets up CallKit and VoIP push notifications automatically when the app starts
    /// No AppDelegate changes required!
    @objc public class TelnyxCallKitManager: NSObject {

        public static let shared = TelnyxCallKitManager()

        public var voipRegistry: PKPushRegistry?
        public var callKitProvider: CXProvider?
        public var callKitController: CXCallController?
        private let stateLock = NSRecursiveLock()
        private let pendingVoipPushLock = NSLock()
        // Keep terminal missed-call invalidation atomic with registration side effects so a
        // delayed CallKit completion cannot restore an already-ended incoming call.
        private let incomingRegistrationQueue = DispatchQueue(
            label: "com.telnyx.react-voice-commons.incoming-registration")
        public lazy var activeCalls = LockedDictionary<UUID, [String: Any]>(lock: stateLock)
        public lazy var pendingAnswerActions = LockedDictionary<UUID, CXAnswerCallAction>(
            lock: stateLock)
        // isOnHold already applied in CallKit, until JS reports the server result.
        public lazy var heldActionsAwaitingSignaling = LockedDictionary<UUID, Bool>(
            lock: stateLock)
        private var audioLifecycleGeneration = 0
        // True between CallKit's didActivate and didDeactivate. While it is false the app must not
        // activate the session itself: CallKit owns activation and grants it call priority.
        private var callKitAudioSessionActive = false

        private func setCallKitAudioSessionActive(_ active: Bool) {
            stateLock.lock()
            defer { stateLock.unlock() }
            callKitAudioSessionActive = active
        }

        private func isCallKitAudioSessionActive() -> Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            return callKitAudioSessionActive
        }

        private func advanceAudioLifecycleGeneration() -> Int {
            stateLock.lock()
            defer { stateLock.unlock() }
            audioLifecycleGeneration += 1
            return audioLifecycleGeneration
        }

        private func currentAudioLifecycleGeneration() -> Int {
            stateLock.lock()
            defer { stateLock.unlock() }
            return audioLifecycleGeneration
        }

        fileprivate func markCallKitRegistered(_ callUUID: UUID) {
            guard var callData = activeCalls[callUUID] else {
                return
            }

            callData["isCallKitRegistered"] = true
            activeCalls[callUUID] = callData
        }

        fileprivate func isCallKitRegistered(_ callUUID: UUID) -> Bool {
            guard let callData = activeCalls[callUUID] else {
                return false
            }

            if callData["direction"] as? String == "incoming" {
                return callData["isCallKitRegistered"] as? Bool == true
            }

            return true
        }

        @discardableResult
        fileprivate func performIncomingRegistrationIfOwned(
            _ callUUID: UUID,
            token: String,
            effects: () -> Void
        ) -> Bool {
            return incomingRegistrationQueue.sync {
                guard let callData = activeCalls[callUUID],
                    callData["incomingRegistrationToken"] as? String == token
                else {
                    return false
                }

                effects()
                return true
            }
        }

        fileprivate func invalidateIncomingRegistration(_ callUUID: UUID) {
            incomingRegistrationQueue.sync {
                guard var callData = activeCalls[callUUID] else {
                    return
                }

                callData.removeValue(forKey: "incomingRegistrationToken")
                activeCalls[callUUID] = callData
            }
        }

        private override init() {
            super.init()
            // Only setup if explicitly requested via setup() method
            // This prevents automatic initialization conflicts
            NSLog("TelnyxVoice: TelnyxCallKitManager initialized (not yet active)")
        }

        public func setup() {
            // Only initialize once
            guard callKitProvider == nil else {
                NSLog("TelnyxVoice: CallKit already setup, skipping")
                return
            }

            DispatchQueue.main.async {
                self.setupAutomatically()
            }
        }

        @discardableResult
        public func setupSynchronously() -> CXProvider {
            // Only initialize once
            if let callKitProvider = callKitProvider {
                NSLog("TelnyxVoice: CallKit already setup, skipping")
                return callKitProvider
            }

            // CRITICAL: Setup CallKit synchronously for terminated app VoIP push handling
            // This MUST happen in the same run loop as the VoIP push
            NSLog("TelnyxVoice: Synchronous CallKit setup for terminated app scenario...")
            setupCallKit()
            if let callKitProvider = callKitProvider {
                NSLog("TelnyxVoice: ✅ CallKit provider ready for terminated app handling")
                return callKitProvider
            }

            NSLog("TelnyxVoice: CallKit setup did not create a provider; creating fallback provider")
            let callKitProvider = installCallKitProvider()
            NSLog("TelnyxVoice: ✅ CallKit provider ready for terminated app handling")
            return callKitProvider
        }

        private func setupAutomatically() {
            NSLog("TelnyxVoice: Auto-initializing CallKit via TelnyxCallKitManager...")
            // Note: VoIP push registration is handled by AppDelegate, not here
            // setupVoIPPushNotifications()
            setupCallKit()
            observeAppDelegate()
            NSLog("TelnyxVoice: ✅ TelnyxCallKitManager is now the ACTIVE CallKit provider")
            NSLog("TelnyxVoice: ⚠️  VoIP push handled by AppDelegate, not TelnyxCallKitManager")
        }

        private func setupVoIPPushNotifications() {
            voipRegistry = PKPushRegistry(queue: DispatchQueue.main)
            voipRegistry?.delegate = self
            voipRegistry?.desiredPushTypes = [PKPushType.voIP]
        }

        private func setupCallKit() {
            // Guard against duplicate provider creation (async setupAutomatically can overwrite
            // the provider created by setupSynchronously for VoIP push)
            guard callKitProvider == nil else {
                NSLog("TelnyxVoice: setupCallKit() - provider already exists, skipping to prevent overwrite")
                return
            }

            // Set the initial state only when installing the provider. Re-running setup after
            // CallKit activation must never disable a live WebRTC audio device.
            RTCAudioSession.sharedInstance().useManualAudio = true
            RTCAudioSession.sharedInstance().isAudioEnabled = false

            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleAudioRouteChange(_:)),
                name: AVAudioSession.routeChangeNotification,
                object: nil)
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleAudioInterruption(_:)),
                name: AVAudioSession.interruptionNotification,
                object: nil)

            _ = installCallKitProvider()
        }

        @objc private func handleAudioRouteChange(_ notification: Notification) {
            let audioSession = AVAudioSession.sharedInstance()
            let reason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            let outputs = audioSession.currentRoute.outputs
            let isSpeakerEnabled = outputs.contains { $0.portType == .builtInSpeaker }
            NSLog(
                "TelnyxVoice: audio route changed; reason=\(reason.map(String.init) ?? "unknown") category=\(audioSession.category.rawValue) mode=\(audioSession.mode.rawValue) options=\(audioSession.categoryOptions.rawValue) speaker=\(isSpeakerEnabled)"
            )

            // Outside a call the session is .playback, which defaults to the speaker. That says
            // nothing about the call's route, so only report routes for the call category.
            guard audioSession.category == .playAndRecord else { return }

            CallKitBridge.shared?.emitAudioSessionEvent(
                "AudioRouteChanged",
                data: [
                    "isSpeakerEnabled": isSpeakerEnabled,
                    "outputPortType": outputs.first?.portType.rawValue ?? "",
                ])
        }

        @objc private func handleAudioInterruption(_ notification: Notification) {
            guard let info = notification.userInfo,
                let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                let type = AVAudioSession.InterruptionType(rawValue: rawType)
            else { return }

            var fields: [String: Any] = [
                "phase": type == .began ? "began" : "ended",
                "webrtc_audio_enabled": RTCAudioSession.sharedInstance().isAudioEnabled,
            ]
            if #available(iOS 14.5, *), type == .began,
                let reason = info[AVAudioSessionInterruptionReasonKey] as? UInt
            {
                fields["reason_code"] = reason
            }
            if type == .ended, let options = info[AVAudioSessionInterruptionOptionKey] as? UInt {
                fields["should_resume"] =
                    AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume)
            }
            emitCallAudioEvent("audio_session_interruption", fields: fields)
        }

        /// Sends one call audio event to JS, which logs it in Call Report V2.
        private func emitCallAudioEvent(_ name: String, fields: [String: Any]) {
            var fields = fields
            let callIds = activeCalls.keys.map { $0.uuidString.lowercased() }.sorted()
            if !callIds.isEmpty { fields["call_ids"] = callIds }
            let data: [String: Any] = [
                "name": name, "timestampMs": Date().timeIntervalSince1970 * 1000, "fields": fields,
            ]
            let send = { CallKitBridge.shared?.emitAudioSessionEvent("CallAudioEvent", data: data) }
            if Thread.isMainThread { send() } else { DispatchQueue.main.async { send() } }
        }

        private func emitAudioActivationResult(active: Bool, reason: String, error: Error?) {
            var fields: [String: Any] = [
                "active": active,
                "succeeded": error == nil,
                "webrtc_audio_enabled": RTCAudioSession.sharedInstance().isAudioEnabled,
                "reason": reason,
            ]
            if let error = error as NSError? {
                fields["error_domain"] = error.domain
                fields["error_code"] = error.code
            }
            emitCallAudioEvent("callkit_audio_activation_result", fields: fields)
        }

        /// Applies the call audio configuration. CallKit's UI tracks the session's route, and Apple
        /// advises against changing a session's configuration once CallKit has activated it, so
        /// call this before an action that leads to activation. Once applied, later calls change
        /// nothing, because RTCAudioSession only touches the values that differ.
        fileprivate func configureCallAudioSession(reason: String) {
            let webRTCConfig = RTCAudioSessionConfiguration.webRTC()
            // Keep .allowBluetoothA2DP: device testing showed that without it, the CallKit speaker
            // indicator doesn't follow an in-app overrideOutputAudioPort. Apple doesn't document why.
            webRTCConfig.categoryOptions = [
                .allowBluetoothA2DP,
                .duckOthers,
                .allowBluetooth,
                .mixWithOthers,
            ]
            // WebRTC's audio unit applies this global configuration when it starts. Without this,
            // it would replace the options above on the session CallKit just activated.
            RTCAudioSessionConfiguration.setWebRTC(webRTCConfig)

            let rtcAudioSession = RTCAudioSession.sharedInstance()
            rtcAudioSession.lockForConfiguration()
            let optionsBefore = rtcAudioSession.categoryOptions.rawValue
            do {
                try rtcAudioSession.setConfiguration(webRTCConfig)
            } catch {
                NSLog("TelnyxVoice: configureCallAudioSession (\(reason)) error: \(error)")
            }
            NSLog(
                "TelnyxVoice: configureCallAudioSession (\(reason)); requested=\(webRTCConfig.categoryOptions.rawValue) before=\(optionsBefore) after=\(rtcAudioSession.categoryOptions.rawValue)"
            )
            rtcAudioSession.unlockForConfiguration()
        }

        fileprivate func activateWebRTCAudio(
            _ audioSession: AVAudioSession = AVAudioSession.sharedInstance(),
            reason: String
        ) {
            // Normally a no-op: kept so a session that missed pre-activation setup still recovers.
            configureCallAudioSession(reason: reason)

            let rtcAudioSession = RTCAudioSession.sharedInstance()
            rtcAudioSession.lockForConfiguration()
            let wasAudioEnabled = rtcAudioSession.isAudioEnabled
            NSLog("TelnyxVoice: activating WebRTC audio (\(reason)); enabled=\(wasAudioEnabled)")

            var activationSucceeded = false
            var activationError: Error?
            do {
                try rtcAudioSession.setActive(true)
                activationSucceeded = true
            } catch {
                activationError = error
                NSLog("TelnyxVoice: activateWebRTCAudio activation (\(reason)) error: \(error)")
            }
            if activationSucceeded {
                rtcAudioSession.isAudioEnabled = true
            } else if !wasAudioEnabled {
                rtcAudioSession.isAudioEnabled = false
            }
            rtcAudioSession.unlockForConfiguration()
            if activationSucceeded && !wasAudioEnabled {
                rtcAudioSession.audioSessionDidActivate(audioSession)
            }
            emitAudioActivationResult(active: true, reason: reason, error: activationError)
        }

        /// Hands a session CallKit has already activated to WebRTC (VSDK-1396).
        ///
        /// Nothing here may depend on the app activating the session itself. Earlier code called
        /// setActive(true) first and enabled WebRTC audio only if that succeeded, so one failed
        /// call left the audio unit stopped for the whole call: no microphone capture and no
        /// outbound RTP, on answered and outgoing calls alike.
        fileprivate func enableWebRTCAudioForCallKitSession(
            _ audioSession: AVAudioSession,
            reason: String
        ) {
            // Normally a no-op: kept so a session that missed pre-activation setup still recovers.
            configureCallAudioSession(reason: reason)

            let rtcAudioSession = RTCAudioSession.sharedInstance()
            // Tell WebRTC first, every time. This marks its session active and ends any
            // interruption it recorded while CallKit took the session; WebRTC keeps capture
            // stopped while it believes the session is interrupted.
            rtcAudioSession.audioSessionDidActivate(audioSession)

            rtcAudioSession.lockForConfiguration()
            let wasAudioEnabled = rtcAudioSession.isAudioEnabled
            var activationError: Error?
            do {
                // WebRTC now sees the session as active, so this does not touch AVAudioSession. It
                // only balances the activation count that didDeactivate's setActive(false) releases.
                try rtcAudioSession.setActive(true)
            } catch {
                activationError = error
                NSLog("TelnyxVoice: CallKit audio (\(reason)) setActive bookkeeping error: \(error)")
            }
            rtcAudioSession.isAudioEnabled = true
            rtcAudioSession.unlockForConfiguration()

            let route = audioSession.currentRoute
            NSLog(
                "TelnyxVoice: WebRTC audio enabled on CallKit session (\(reason)); wasEnabled=\(wasAudioEnabled) category=\(audioSession.category.rawValue) mode=\(audioSession.mode.rawValue) inputAvailable=\(audioSession.isInputAvailable) inputs=\(route.inputs.map { $0.portType.rawValue }) outputs=\(route.outputs.map { $0.portType.rawValue })"
            )
            emitAudioActivationResult(active: true, reason: reason, error: activationError)
        }

        private static let audioVerificationInterval: TimeInterval = 0.75
        private static let audioVerificationMaxAttempts = 4

        fileprivate func verifyAudioAfterConnection(for callUUID: UUID, attempt: Int = 1) {
            // CallKit calls didActivate asynchronously, after the start or answer action is
            // fulfilled. Check shortly afterwards so either ordering ends with WebRTC audio on.
            let verificationGeneration = currentAudioLifecycleGeneration()
            DispatchQueue.main.asyncAfter(deadline: .now() + TelnyxCallKitManager.audioVerificationInterval) {
                [weak self] in
                guard let self,
                    self.currentAudioLifecycleGeneration() == verificationGeneration,
                    self.activeCalls[callUUID] != nil
                else { return }
                let rtcAudioSession = RTCAudioSession.sharedInstance()
                rtcAudioSession.lockForConfiguration()
                let isAudioEnabled = rtcAudioSession.isAudioEnabled
                rtcAudioSession.unlockForConfiguration()

                if isAudioEnabled {
                    NSLog("TelnyxVoice: audio verification passed for \(callUUID)")
                } else if self.isCallKitAudioSessionActive() {
                    // CallKit activated the session but WebRTC audio was turned off afterwards.
                    NSLog("TelnyxVoice: audio verification re-enabling WebRTC audio for \(callUUID)")
                    self.enableWebRTCAudioForCallKitSession(
                        AVAudioSession.sharedInstance(), reason: "connected-call verification")
                } else if attempt < TelnyxCallKitManager.audioVerificationMaxAttempts {
                    // Activating the session ourselves now would race CallKit's own activation.
                    NSLog(
                        "TelnyxVoice: audio verification waiting for CallKit activation for \(callUUID) (attempt \(attempt))"
                    )
                    self.verifyAudioAfterConnection(for: callUUID, attempt: attempt + 1)
                } else if AVAudioSession.sharedInstance().category != .playAndRecord {
                    NSLog("TelnyxVoice: audio verification skipped for inactive CallKit session \(callUUID)")
                } else {
                    NSLog(
                        "TelnyxVoice: CallKit never activated audio for \(callUUID); activating directly"
                    )
                    self.activateWebRTCAudio(reason: "connected-call verification fallback")
                }
            }
        }

        /// Starts each call with WebRTC audio off, as the native SDK does, so capture waits for
        /// CallKit's didActivate. Skipped while CallKit has a session active for another call.
        fileprivate func resetWebRTCAudioForNewCall(reason: String) {
            guard !isCallKitAudioSessionActive() else { return }
            let rtcAudioSession = RTCAudioSession.sharedInstance()
            rtcAudioSession.lockForConfiguration()
            let wasAudioEnabled = rtcAudioSession.isAudioEnabled
            rtcAudioSession.isAudioEnabled = false
            rtcAudioSession.unlockForConfiguration()
            if wasAudioEnabled {
                NSLog("TelnyxVoice: WebRTC audio was still enabled at \(reason); reset until CallKit activates")
            }
        }

        /// Rebuilds WebRTC's audio unit on the active CallKit session.
        fileprivate func restartWebRTCAudio(for callUUID: UUID?, reason: String) -> Bool {
            let audioSession = AVAudioSession.sharedInstance()
            guard isCallKitAudioSessionActive() else {
                NSLog(
                    "TelnyxVoice: audio restart (\(reason)) skipped: CallKit audio session is not active"
                )
                if let callUUID {
                    verifyAudioAfterConnection(for: callUUID)
                }
                return false
            }

            let rtcAudioSession = RTCAudioSession.sharedInstance()
            rtcAudioSession.lockForConfiguration()
            let wasAudioEnabled = rtcAudioSession.isAudioEnabled
            rtcAudioSession.isAudioEnabled = false
            rtcAudioSession.unlockForConfiguration()

            // Balanced pair: also clears any stale WebRTC interruption.
            rtcAudioSession.audioSessionDidDeactivate(audioSession)
            rtcAudioSession.audioSessionDidActivate(audioSession)

            rtcAudioSession.lockForConfiguration()
            rtcAudioSession.isAudioEnabled = true
            rtcAudioSession.unlockForConfiguration()

            let route = audioSession.currentRoute
            NSLog(
                "TelnyxVoice: WebRTC audio restarted (\(reason)); wasEnabled=\(wasAudioEnabled) category=\(audioSession.category.rawValue) mode=\(audioSession.mode.rawValue) inputAvailable=\(audioSession.isInputAvailable) inputs=\(route.inputs.map { $0.portType.rawValue }) outputs=\(route.outputs.map { $0.portType.rawValue })"
            )
            return true
        }

        #if DEBUG
            fileprivate func simulateAudioSetupRace(for callUUID: UUID, delay: TimeInterval) {
                NSLog("TelnyxVoice: [VSUP-226] scheduling late audio reset in \(delay)s")
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    let rtcAudioSession = RTCAudioSession.sharedInstance()
                    rtcAudioSession.isAudioEnabled = false
                    NSLog("TelnyxVoice: [VSUP-226] injected late setup reset; enabled=false")
                    self?.verifyAudioAfterConnection(for: callUUID)
                }
            }
        #endif

        private func installCallKitProvider() -> CXProvider {
            // Use the localizedName from the app's bundle display name or fallback
            let appName =
                Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
                ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String
                ?? "Voice Call"

            let configuration = CXProviderConfiguration(localizedName: appName)
            configuration.supportsVideo = false
            configuration.maximumCallGroups = 2
            configuration.maximumCallsPerCallGroup = 1
            configuration.supportedHandleTypes = [.phoneNumber, .generic]
            configuration.includesCallsInRecents = true

            let provider = CXProvider(configuration: configuration)
            provider.setDelegate(self, queue: nil)
            callKitProvider = provider
            callKitController = CXCallController()

            NSLog("TelnyxVoice: CallKit provider and controller created")
            return provider
        }

        fileprivate func reportAndEndWatchdogCall(
            callUUID: UUID,
            callerName: String,
            callerNumber: String,
            payload: [AnyHashable: Any],
            source: String,
            endedReason: CXCallEndedReason,
            completion: (() -> Void)? = nil
        ) {
            let callKitProvider = setupSynchronously()

            activeCalls[callUUID] = [
                "caller": callerName,
                "handle": callerNumber,
                "payload": payload,
                "uuid": callUUID.uuidString,
                "direction": "incoming",
                "source": source,
                "watchdogPlaceholder": true,
            ]

            let handle = CXHandle(type: .phoneNumber, value: callerNumber)
            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = handle
            callUpdate.hasVideo = false
            callUpdate.localizedCallerName = callerName
            callUpdate.supportsHolding = true

            callKitProvider.reportNewIncomingCall(with: callUUID, update: callUpdate) { error in
                if let error = error {
                    NSLog(
                        "TelnyxVoice: Watchdog CallKit report failed for \(source): \(error.localizedDescription)"
                    )
                } else {
                    NSLog("TelnyxVoice: Watchdog CallKit call reported for \(source)")
                }

                callKitProvider.reportCall(with: callUUID, endedAt: Date(), reason: endedReason)
                self.activeCalls.removeValue(forKey: callUUID)

                self.pendingAnswerActions.removeValue(forKey: callUUID)?.fail()
                self.heldActionsAwaitingSignaling.removeValue(forKey: callUUID)

                completion?()
            }
        }

        private func observeAppDelegate() {
            // Automatically hook into app lifecycle if needed
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(appDidBecomeActive),
                name: UIApplication.didBecomeActiveNotification,
                object: nil
            )
        }

        @objc private func appDidBecomeActive() {
            // Ensure CallKit is still properly configured
            if callKitProvider == nil {
                setupCallKit()
            }
        }

        @discardableResult
        public func handleMissedCallPushIfNeeded(
            _ payload: [AnyHashable: Any],
            completion: (() -> Void)? = nil
        ) -> Bool {
            guard TelnyxMissedCallPush.isMissedCallPayload(payload)
                || TelnyxVoipPushTelemetry.messageKind(forPayload: payload) == "answered_elsewhere"
            else {
                return false
            }

            NSLog("TelnyxVoice: Cleanup VoIP push received: \(payload)")

            // Call Report V2: this is the genuine PushKit delivery callback for a
            // cleanup (missed call / answered elsewhere) push. It is a separate
            // delivery, so it keeps its own correlation id; the id is minted here
            // once, at the OS callback.
            let telemetry = TelnyxVoipPushTelemetry.deliveryTelemetry(
                payload,
                messageKind: TelnyxVoipPushTelemetry.messageKind(forPayload: payload)
            )

            let callKitProvider = setupSynchronously()

            let callId = TelnyxMissedCallPush.callId(from: payload)
            let missedCallId = TelnyxMissedCallPush.stableIdentifier(from: payload)
            let callUUID = TelnyxMissedCallPush.uuid(from: missedCallId)
            let callerName = TelnyxMissedCallPush.callerName(from: payload)
            let callerNumber = TelnyxMissedCallPush.callerNumber(from: payload)
            let isAnsweredElsewhere = (telemetry["message_kind"] as? String) == "answered_elsewhere"

            if hasProcessedMissedCall(id: missedCallId) {
                NSLog("TelnyxVoice: Suppressing duplicate missed call notification: \(missedCallId)")
                reportAndEndWatchdogCall(
                    callUUID: UUID(),
                    callerName: callerName,
                    callerNumber: callerNumber,
                    payload: payload,
                    source: "missed_call_duplicate_watchdog",
                    endedReason: .remoteEnded,
                    completion: completion
                )
                return true
            }

            // Durable receipt, recorded after the duplicate suppression so a
            // redelivered cleanup push is not replayed twice: JS is not always
            // running when the cleanup push lands, so the SDK replays this
            // delivery from storage at its next start or call push handling —
            // exactly once.
            if let pushId = telemetry["push_id"] as? String {
                TelnyxPushReceiptStore.recordReceipt(
                    pushId: pushId,
                    callId: callId,
                    messageKind: telemetry["message_kind"] as? String,
                    channel: telemetry["channel"] as? String ?? "apns_voip",
                    provider: "apns",
                    receivedAtMs: telemetry["callback_at_ms"] as? Double ?? 0
                )
                // Call Report V2: durably record that this cleanup push removed
                // the incoming-call notification and ended the call, so the SDK
                // replays the removal and the call_ended exactly once at its
                // next start.
                TelnyxPushReceiptStore.recordCallCleanup(
                    pushId: pushId,
                    callId: callId,
                    messageKind: telemetry["message_kind"] as? String,
                    removedAtMs: Date().timeIntervalSince1970 * 1000
                )
            }

            let finishMissedCall = {
                callKitProvider.reportCall(with: callUUID, endedAt: Date(), reason: .remoteEnded)
                self.activeCalls.removeValue(forKey: callUUID)

                self.pendingAnswerActions.removeValue(forKey: callUUID)?.fail()
                self.heldActionsAwaitingSignaling.removeValue(forKey: callUUID)

                NSLog("TelnyxVoice: Ended stale CallKit call for missed call UUID: \(callUUID)")
                self.clearPendingPushData(for: callId)
                if !isAnsweredElsewhere {
                    self.showMissedCallNotification(
                        callerName: callerName,
                        callerNumber: callerNumber,
                        missedCallId: missedCallId
                    )
                }
                self.markMissedCallProcessed(id: missedCallId)
                completion?()
            }

            if let activeCall = activeCalls[callUUID] {
                let activeSource = activeCall["source"] as? String

                // A missed-call push normally reuses the original incoming
                // push's call_id. End that still-ringing CallKit call and show
                // the notification instead of treating it as a UUID collision.
                if activeSource == "push_notification" || activeSource == "terminated_app_push"
                    || activeSource == "push"
                {
                    NSLog(
                        "TelnyxVoice: Missed call matched active incoming push UUID: \(callUUID)"
                    )
                    // Stop the original report callback from persisting or emitting
                    // this call while the missed-call watchdog report is pending.
                    invalidateIncomingRegistration(callUUID)
                    // This is a second PushKit delivery, so report it to CallKit
                    // with a fresh UUID before ending the original ringing call.
                    reportAndEndWatchdogCall(
                        callUUID: UUID(),
                        callerName: callerName,
                        callerNumber: callerNumber,
                        payload: payload,
                        source: "missed_call_matched_watchdog",
                        endedReason: .remoteEnded
                    ) {
                        finishMissedCall()
                    }
                    return true
                }

                guard activeSource == "missed_call_push" else {
                    NSLog("TelnyxVoice: Suppressing missed call notification because UUID belongs to an active call: \(callUUID)")
                    markMissedCallProcessed(id: missedCallId)
                    reportAndEndWatchdogCall(
                        callUUID: UUID(),
                        callerName: callerName,
                        callerNumber: callerNumber,
                        payload: payload,
                        source: "missed_call_collision_watchdog",
                        endedReason: .remoteEnded,
                        completion: completion
                    )
                    return true
                }

                reportAndEndWatchdogCall(
                    callUUID: UUID(),
                    callerName: callerName,
                    callerNumber: callerNumber,
                    payload: payload,
                    source: "missed_call_active_watchdog",
                    endedReason: .remoteEnded
                ) {
                    finishMissedCall()
                }
                return true
            }

            activeCalls[callUUID] = [
                "caller": callerName,
                "handle": callerNumber,
                "payload": payload,
                "uuid": callUUID.uuidString,
                "direction": "incoming",
                "source": "missed_call_push",
            ]

            let handle = CXHandle(type: .phoneNumber, value: callerNumber)
            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = handle
            callUpdate.hasVideo = false
            callUpdate.localizedCallerName = callerName
            callUpdate.supportsHolding = true

            callKitProvider.reportNewIncomingCall(with: callUUID, update: callUpdate) { error in
                if let error = error {
                    NSLog("TelnyxVoice: Missed call CallKit report failed: \(error.localizedDescription)")
                    callKitProvider.reportCall(with: callUUID, endedAt: Date(), reason: .failed)
                    self.activeCalls.removeValue(forKey: callUUID)
                    self.clearPendingPushData(for: callId)
                    completion?()
                    return
                }

                finishMissedCall()
            }

            return true
        }

        func clearPendingPushData(for callId: String?) {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            if hasPendingPushData(forDifferentCallThan: callId) {
                NSLog(
                    "TelnyxVoice: Skipping pending push cleanup; pending data belongs to a different call"
                )
                return
            }

            clearPendingPushKeysLocked()
        }

        /// Caller must hold `pendingVoipPushLock`.
        private func clearPendingPushKeysLocked() {
            TelnyxPushLease.allKeys.forEach {
                UserDefaults.standard.removeObject(forKey: $0)
            }
            UserDefaults.standard.synchronize()
        }

        private func hasPendingPushData(forDifferentCallThan callId: String?) -> Bool {
            guard let callId = callId, !callId.isEmpty else {
                return false
            }

            let pendingIds = pendingPushIdentitiesLocked()
            guard !pendingIds.isEmpty else {
                return false
            }

            // A push lease is known by the CallKit UUID of the call answering it and by the
            // Telnyx call id carried in its payload. It belongs to `callId` when any of those
            // identities matches; only a lease with no matching identity is foreign.
            return !pendingIds.contains(where: {
                $0.caseInsensitiveCompare(callId) == .orderedSame
            })
        }

        /// Only authoritative lease identities may authorize delete-all cleanup.
        /// Legacy payload/UUID slots can still contain a different, older push.
        /// Caller must hold `pendingVoipPushLock`.
        private func pendingPushIdentitiesLocked() -> [String] {
            let leaseIds = [
                UserDefaults.standard.string(forKey: TelnyxPushLease.ownerKey),
                UserDefaults.standard.string(forKey: TelnyxPushLease.pushCallIdKey),
            ].compactMap { $0 }.filter { !$0.isEmpty }
            if !leaseIds.isEmpty {
                return leaseIds
            }
            // Older SDKs did not record an owner. Prefer the current action's
            // metadata over an unrelated VoIP payload or global CallKit UUID.
            if let metadataId = pendingCallId(fromJsonForKey: TelnyxPushLease.metadataKey) {
                return [metadataId]
            }
            if let voipId = pendingCallId(fromJsonForKey: TelnyxPushLease.voipPushKey) {
                return [voipId]
            }
            return [UserDefaults.standard.string(forKey: TelnyxPushLease.callKitUUIDKey)]
                .compactMap { $0 }.filter { !$0.isEmpty }
        }

        /// Stores a push under the lock that `clearPendingVoipPush(ifMatches:)` holds, so a new push
        /// can't land between that method's check and its delete.
        fileprivate func storePendingPushAction(
            action: String = "incoming_call",
            metadata: String,
            ownerCallId: String,
            pushCallId: String?
        ) {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            if hasPendingPushData(forDifferentCallThan: ownerCallId) {
                clearPendingPushKeysLocked()
            }
            UserDefaults.standard.set(action, forKey: TelnyxPushLease.actionKey)
            UserDefaults.standard.set(metadata, forKey: TelnyxPushLease.metadataKey)
            recordPendingPushLeaseLocked(ownerCallId: ownerCallId, pushCallId: pushCallId)
        }

        /// Replaces push data supplied by JavaScript. The caller has no CallKit identity to
        /// attach, so any previous owner is dropped and the new lease is timestamped.
        func replacePendingPushAction(action: String, metadata: String) {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            UserDefaults.standard.set(action, forKey: TelnyxPushLease.actionKey)
            UserDefaults.standard.set(metadata, forKey: TelnyxPushLease.metadataKey)
            recordPendingPushLeaseLocked(ownerCallId: nil, pushCallId: nil)
        }

        /// Drops the action a JavaScript consumer just handled. The VoIP payload of a
        /// still-answering call is left alone so it can keep owning its CallKit identity.
        func clearPendingPushAction() {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            UserDefaults.standard.removeObject(forKey: TelnyxPushLease.actionKey)
            UserDefaults.standard.removeObject(forKey: TelnyxPushLease.metadataKey)

            // Keep a VoIP payload that still belongs to a ringing CallKit call; its owner
            // bookkeeping must survive until that call finishes. With no payload left the
            // lease has been fully consumed, so drop the remaining bookkeeping too.
            if UserDefaults.standard.string(forKey: TelnyxPushLease.voipPushKey) == nil {
                UserDefaults.standard.removeObject(forKey: TelnyxPushLease.ownerKey)
                UserDefaults.standard.removeObject(forKey: TelnyxPushLease.pushCallIdKey)
                UserDefaults.standard.removeObject(forKey: TelnyxPushLease.issuedAtKey)
            }
            UserDefaults.standard.synchronize()
        }

        /// Publish the entire accepted push lease under the cleanup lock. No reader
        /// can observe B's owner/metadata paired with A's payload or CallKit UUID.
        fileprivate func writePendingVoipPush(
            _ json: String, metadata: String, ownerCallId: String, pushCallId: String?
        ) {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            if hasPendingPushData(forDifferentCallThan: ownerCallId) {
                clearPendingPushKeysLocked()
            }
            UserDefaults.standard.set("incoming_call", forKey: TelnyxPushLease.actionKey)
            UserDefaults.standard.set(metadata, forKey: TelnyxPushLease.metadataKey)
            UserDefaults.standard.set(json, forKey: "pending_voip_push")
            UserDefaults.standard.set(ownerCallId, forKey: TelnyxPushLease.callKitUUIDKey)
            recordPendingPushLeaseLocked(ownerCallId: ownerCallId, pushCallId: pushCallId)
        }

        /// Caller must hold `pendingVoipPushLock`.
        private func recordPendingPushLeaseLocked(ownerCallId: String?, pushCallId: String?) {
            if let ownerCallId = ownerCallId, !ownerCallId.isEmpty {
                UserDefaults.standard.set(ownerCallId, forKey: TelnyxPushLease.ownerKey)
            } else {
                UserDefaults.standard.removeObject(forKey: TelnyxPushLease.ownerKey)
            }
            if let pushCallId = pushCallId, !pushCallId.isEmpty {
                UserDefaults.standard.set(pushCallId, forKey: TelnyxPushLease.pushCallIdKey)
            } else {
                UserDefaults.standard.removeObject(forKey: TelnyxPushLease.pushCallIdKey)
            }
            UserDefaults.standard.set(
                Date().timeIntervalSince1970, forKey: TelnyxPushLease.issuedAtKey)
            UserDefaults.standard.synchronize()
        }

        struct PendingPushSnapshot {
            let action: String?
            let metadata: String?
            let voipPush: String?
        }

        /// Returns the push data for the push-answer connection. An expired lease is cleared
        /// instead of being handed to a later, unrelated connection.
        func pendingPushSnapshot() -> PendingPushSnapshot {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            if pendingPushLeaseExpiredLocked() {
                NSLog("TelnyxVoice: Discarding expired pending push data")
                clearPendingPushKeysLocked()
                return PendingPushSnapshot(action: nil, metadata: nil, voipPush: nil)
            }

            return PendingPushSnapshot(
                action: UserDefaults.standard.string(forKey: TelnyxPushLease.actionKey),
                metadata: UserDefaults.standard.string(forKey: TelnyxPushLease.metadataKey),
                voipPush: UserDefaults.standard.string(forKey: TelnyxPushLease.voipPushKey)
            )
        }

        /// Caller must hold `pendingVoipPushLock`.
        private func pendingPushLeaseExpiredLocked(now: Date = Date()) -> Bool {
            let issuedAt = UserDefaults.standard.double(forKey: TelnyxPushLease.issuedAtKey)
            guard issuedAt > 0 else {
                return false
            }

            return now.timeIntervalSince1970 - issuedAt > TelnyxPushLease.ttl
        }

        /// Clears the stored push only if it still belongs to `callId`. Checking and deleting in
        /// separate bridge calls could delete a newer push for a different call. A push without a
        /// call ID can't belong to a different call, so it's cleared too.
        func clearPendingVoipPush(ifMatches callId: String) -> Bool {
            pendingVoipPushLock.lock()
            defer { pendingVoipPushLock.unlock() }

            guard UserDefaults.standard.string(forKey: "pending_voip_push") != nil else {
                return false
            }
            let pendingIds = pendingPushIdentitiesLocked()
            if !pendingIds.isEmpty,
                !pendingIds.contains(where: {
                    $0.caseInsensitiveCompare(callId) == .orderedSame
                })
            {
                return false
            }

            UserDefaults.standard.removeObject(forKey: "pending_voip_push")
            UserDefaults.standard.synchronize()
            return true
        }

        private func pendingCallId(fromJsonForKey key: String) -> String? {
            guard let jsonString = UserDefaults.standard.string(forKey: key),
                let data = jsonString.data(using: .utf8),
                let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else {
                return nil
            }

            if let directCallId = callId(from: json) {
                return directCallId
            }

            if let payload = json["payload"] as? [String: Any] {
                return callId(from: payload)
            }

            return nil
        }

        private func callId(from dictionary: [String: Any]) -> String? {
            for key in ["call_id", "callId", "telnyx_call_id"] {
                if let value = dictionary[key] as? String, !value.isEmpty {
                    return value
                }
            }

            if let metadata = dictionary["metadata"] as? [String: Any] {
                return callId(from: metadata)
            }

            return nil
        }

        private func hasProcessedMissedCall(id: String) -> Bool {
            return processedMissedCallIds().contains(id)
        }

        private func markMissedCallProcessed(id: String) {
            var ids = processedMissedCallIds().filter { $0 != id }
            ids.append(id)
            UserDefaults.standard.set(Array(ids.suffix(50)), forKey: TelnyxMissedCallPush.processedMissedCallIdsKey)
            UserDefaults.standard.synchronize()
        }

        private func processedMissedCallIds() -> [String] {
            return UserDefaults.standard.stringArray(
                forKey: TelnyxMissedCallPush.processedMissedCallIdsKey) ?? []
        }

        private func showMissedCallNotification(
            callerName: String, callerNumber: String, missedCallId: String
        ) {
            guard TelnyxMissedCallPush.missedCallNotificationsEnabled() else {
                NSLog("TelnyxVoice: Missed call local notification disabled")
                return
            }

            let content = UNMutableNotificationContent()
            content.title = "Missed Call"
            content.body = "You missed a call from \(callerName)"
            content.sound = .default
            content.userInfo = [
                "call_id": missedCallId,
                "caller_name": callerName,
                "caller_number": callerNumber,
            ]

            let identifier = "telnyx.missed-call.\(missedCallId)"
            let request = UNNotificationRequest(
                identifier: identifier,
                content: content,
                trigger: nil
            )

            let notificationCenter = UNUserNotificationCenter.current()
            notificationCenter.getNotificationSettings { settings in
                guard settings.authorizationStatus == .authorized
                    || settings.authorizationStatus == .provisional
                    || settings.authorizationStatus == .ephemeral
                else {
                    NSLog(
                        "TelnyxVoice: Missed call notification not shown; notification authorization status: \(settings.authorizationStatus.rawValue)"
                    )
                    return
                }

                notificationCenter.add(request) { error in
                    if let error = error {
                        NSLog("TelnyxVoice: Failed to show missed call notification: \(error)")
                    } else {
                        NSLog("TelnyxVoice: Missed call notification scheduled")
                    }
                }
            }
        }
    }

    // MARK: - PKPushRegistryDelegate
    extension TelnyxCallKitManager: PKPushRegistryDelegate {

        public func pushRegistry(
            _ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials,
            for type: PKPushType
        ) {
            NSLog("TelnyxVoice: VoIP push token updated")
            let deviceToken = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
            NSLog("TelnyxVoice: VoIP Push Token: \(deviceToken)")

            // Store token in both keys for compatibility
            UserDefaults.standard.set(deviceToken, forKey: "telnyx_voip_push_token")
            UserDefaults.standard.set(deviceToken, forKey: "voip_push_token")  // For VoicePnBridge compatibility
            UserDefaults.standard.synchronize()

            // Forward the token to RNVoipPushNotificationManager for React Native compatibility
            if let RNVoipPushNotificationManager = NSClassFromString(
                "RNVoipPushNotificationManager") as? NSObject.Type
            {
                if RNVoipPushNotificationManager.responds(
                    to: Selector(("didUpdatePushCredentials:forType:")))
                {
                    RNVoipPushNotificationManager.perform(
                        Selector(("didUpdatePushCredentials:forType:")),
                        with: pushCredentials,
                        with: type.rawValue
                    )
                    NSLog("TelnyxVoice: Forwarded token to RNVoipPushNotificationManager")
                } else {
                    NSLog(
                        "TelnyxVoice: RNVoipPushNotificationManager doesn't respond to didUpdatePushCredentials"
                    )
                }
            } else {
                NSLog("TelnyxVoice: RNVoipPushNotificationManager class not found")
            }
        }

        public func pushRegistry(
            _ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType
        ) {
            NSLog("TelnyxVoice: VoIP push token invalidated")
            UserDefaults.standard.removeObject(forKey: "telnyx_voip_push_token")
        }

        public func pushRegistry(
            _ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload,
            for type: PKPushType, completion: @escaping () -> Void
        ) {
            NSLog("TelnyxVoice: Received VoIP push notification: \(payload.dictionaryPayload)")

            if handleMissedCallPushIfNeeded(payload.dictionaryPayload, completion: completion) {
                return
            }

            let callUUID = UUID()
            var caller = "Unknown Caller"
            var callId: String?

            if let metadata = payload.dictionaryPayload["metadata"] as? [String: Any] {
                caller =
                    metadata["caller_name"] as? String ?? metadata["caller_number"] as? String
                    ?? "Unknown Caller"
                callId = metadata["call_id"] as? String
            } else {
                caller =
                    payload.dictionaryPayload["caller"] as? String ?? payload.dictionaryPayload[
                        "from"] as? String ?? "Unknown Caller"
                callId =
                    payload.dictionaryPayload["call_id"] as? String ?? payload.dictionaryPayload[
                        "callId"] as? String
            }

            // Scope the push payload to the CallKit call that answers it. The stored
            // voice_sdk_id/attach metadata must not outlive this push-answer connection.
            do {
                let jsonData = try JSONSerialization.data(withJSONObject: payload.dictionaryPayload)
                let jsonString = String(data: jsonData, encoding: .utf8) ?? ""

                storePendingPushAction(
                    action: "incoming_call",
                    metadata: jsonString,
                    ownerCallId: callUUID.uuidString,
                    pushCallId: callId
                )
                NSLog("TelnyxVoice: Stored VoIP push data for VoicePnBridge")
            } catch {
                NSLog("TelnyxVoice: Error converting VoIP payload to JSON: \(error)")
                storePendingPushAction(
                    action: "incoming_call",
                    metadata: "{}",
                    ownerCallId: callUUID.uuidString,
                    pushCallId: callId
                )
            }

            activeCalls[callUUID] = [
                "caller": caller,
                "callId": callId as Any,
                "payload": payload.dictionaryPayload,
                "uuid": callUUID.uuidString,
                "direction": "incoming",
                "source": "push",
                "isCallKitRegistered": false,
            ]

            let handle = CXHandle(type: .phoneNumber, value: caller)
            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = handle
            callUpdate.hasVideo = false
            callUpdate.localizedCallerName = caller
            callUpdate.supportsHolding = true

            callKitProvider?.reportNewIncomingCall(with: callUUID, update: callUpdate) {
                [weak self] error in
                if let error = error {
                    NSLog("TelnyxVoice: CallKit error: \(error.localizedDescription)")
                    self?.activeCalls.removeValue(forKey: callUUID)
                    self?.clearPendingPushData(for: callUUID.uuidString)
                } else {
                    self?.markCallKitRegistered(callUUID)
                    NSLog("TelnyxVoice: CallKit incoming call reported successfully")
                }
                completion()
            }
        }
    }

    // MARK: - CXProviderDelegate
    extension TelnyxCallKitManager: CXProviderDelegate {

        public func providerDidReset(_ provider: CXProvider) {
            NSLog("📞 TelnyxVoice: CALLKIT PROVIDER RESET - Provider: \(provider)")
            NSLog("TelnyxVoice: CallKit provider reset - ending all active calls")
            activeCalls.removeAll()
            setCallKitAudioSessionActive(false)
            pendingAnswerActions.values.forEach { $0.fail() }
            pendingAnswerActions.removeAll()
            heldActionsAwaitingSignaling.removeAll()
            clearPendingPushData(for: nil)
        }

        public func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
            NSLog("📞 TelnyxVoice: CALLKIT ANSWER ACTION - Provider: \(provider), Action: \(action)")
            NSLog("TelnyxVoice: User answered call with UUID: \(action.callUUID)")

            if activeCalls[action.callUUID]?["watchdogPlaceholder"] as? Bool == true {
                NSLog("TelnyxVoice: Failing answer for watchdog placeholder call: \(action.callUUID)")
                activeCalls.removeValue(forKey: action.callUUID)
                action.fail()
                return
            }

            guard isCallKitRegistered(action.callUUID) else {
                NSLog("TelnyxVoice: Failing answer for unknown UUID: \(action.callUUID)")
                action.fail()
                return
            }

            guard pendingAnswerActions[action.callUUID] == nil else {
                NSLog("TelnyxVoice: Failing duplicate answer for UUID: \(action.callUUID)")
                action.fail()
                return
            }

            resetWebRTCAudioForNewCall(reason: "CXAnswerCallAction")
            configureCallAudioSession(reason: "CXAnswerCallAction")

            // Check if this is a programmatic answer (call already answered in WebRTC)
            // vs a user answer from CallKit UI
            if let callData = activeCalls[action.callUUID],
                let isAlreadyAnswered = callData["isAlreadyAnswered"] as? Bool,
                isAlreadyAnswered
            {
                NSLog("TelnyxVoice: Call already answered in WebRTC, skipping emission")
            } else {
                // Notify React Native via CallKit bridge (only for user-initiated answers)
                let eventDelivered = CallKitBridge.shared?.emitCallEvent(
                    "CallKitDidPerformAnswerCallAction", callUUID: action.callUUID,
                    callData: activeCalls[action.callUUID]) ?? false
                if !eventDelivered {
                    UserDefaults.standard.set(action.callUUID.uuidString, forKey: "pending_callkit_answer")
                    UserDefaults.standard.synchronize()
                    NSLog("TelnyxVoice: Stored pending CallKit answer for UUID: \(action.callUUID)")
                }
            }

            // Defer action.fulfill() until reportCallConnected when peer connection is ready
            NSLog("TelnyxVoice: Deferring CXAnswerCallAction.fulfill() until peer connection is ready")
            self.pendingAnswerActions[action.callUUID] = action
        }

        public func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
            NSLog(
                "TelnyxVoice: User requested held=\(action.isOnHold) for UUID: \(action.callUUID)"
            )

            guard activeCalls[action.callUUID] != nil else {
                NSLog("TelnyxVoice: Failing held action for unknown UUID: \(action.callUUID)")
                action.fail()
                return
            }

            guard heldActionsAwaitingSignaling[action.callUUID] == nil else {
                NSLog("TelnyxVoice: Failing held action while signaling is pending for UUID: \(action.callUUID)")
                action.fail()
                return
            }

            // Holding can deactivate the session, which resets its category, so restore the
            // configuration before CallKit reactivates it on resume.
            if !action.isOnHold {
                configureCallAudioSession(reason: "CXSetHeldCallAction resume")
            }

            heldActionsAwaitingSignaling[action.callUUID] = action.isOnHold
            let emitted = CallKitBridge.shared?.emitHeldCallEvent(
                callUUID: action.callUUID,
                isOnHold: action.isOnHold,
                callData: activeCalls[action.callUUID]
            ) ?? false

            guard emitted else {
                heldActionsAwaitingSignaling.removeValue(forKey: action.callUUID)
                action.fail()
                return
            }

            // Fulfil now like the native SDK: CallKit only reactivates audio on resume after this.
            if var callData = activeCalls[action.callUUID] {
                callData["isOnHold"] = action.isOnHold
                activeCalls[action.callUUID] = callData
            }
            action.fulfill()
            NSLog("TelnyxVoice: Fulfilled held=\(action.isOnHold) for UUID: \(action.callUUID)")

            if !action.isOnHold {
                verifyAudioAfterConnection(for: action.callUUID)
            }
        }

        public func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
            NSLog("TelnyxVoice: CallKit requested muted=\(action.isMuted) for UUID: \(action.callUUID)")
            guard activeCalls[action.callUUID] != nil,
                CallKitBridge.shared?.emitMutedCallEvent(
                    callUUID: action.callUUID, isMuted: action.isMuted) == true
            else {
                action.fail()
                return
            }
            action.fulfill()
        }

        public func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
            NSLog("TelnyxVoice: User ended call with UUID: \(action.callUUID)")

            guard let callData = activeCalls[action.callUUID] else {
                NSLog("TelnyxVoice: Failing end action for unknown UUID: \(action.callUUID)")
                action.fail()
                return
            }
            if UserDefaults.standard.string(forKey: "pending_callkit_answer") == action.callUUID.uuidString {
                UserDefaults.standard.removeObject(forKey: "pending_callkit_answer")
                UserDefaults.standard.synchronize()
            }

            // Notify React Native via CallKit bridge
            CallKitBridge.shared?.emitCallEvent(
                "CallKitDidPerformEndCallAction", callUUID: action.callUUID,
                callData: callData)

            _ = advanceAudioLifecycleGeneration()
            activeCalls.removeValue(forKey: action.callUUID)
            pendingAnswerActions.removeValue(forKey: action.callUUID)?.fail()
            heldActionsAwaitingSignaling.removeValue(forKey: action.callUUID)
            clearPendingPushData(for: action.callUUID.uuidString)
            NSLog("📞 TelnyxVoice: Fulfilling CXEndCallAction for call UUID: \(action.callUUID)")
            action.fulfill()
            NSLog("📞 TelnyxVoice: ✅ CXEndCallAction fulfilled successfully")
        }

        public func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
            NSLog("TelnyxVoice: Starting outgoing call with UUID: \(action.callUUID)")

            resetWebRTCAudioForNewCall(reason: "CXStartCallAction")
            configureCallAudioSession(reason: "CXStartCallAction")

            // Notify React Native via CallKit bridge
            CallKitBridge.shared?.emitCallEvent(
                "CallKitDidReceiveStartCallAction", callUUID: action.callUUID,
                callData: activeCalls[action.callUUID])

            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = action.handle
            callUpdate.hasVideo = false
            callUpdate.supportsHolding = true
            provider.reportCall(with: action.callUUID, updated: callUpdate)

            NSLog("📞 TelnyxVoice: Fulfilling CXStartCallAction for call UUID: \(action.callUUID)")
            action.fulfill()
            NSLog("📞 TelnyxVoice: ✅ CXStartCallAction fulfilled successfully")
        }

        public func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
            if let answerAction = action as? CXAnswerCallAction {
                pendingAnswerActions.removeValue(forKey: answerAction.callUUID)
                clearPendingPushData(for: answerAction.callUUID.uuidString)
            }
            action.fail()
        }

        public func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
            NSLog("TelnyxVoice: Audio session activated by CallKit")
            // No lifecycle generation bump here: a pending connected-call verification must survive
            // activation so it can still repair audio. didDeactivate and call end invalidate it.
            setCallKitAudioSessionActive(true)
            emitCallAudioEvent("callkit_audio_activation", fields: ["active": true])
            enableWebRTCAudioForCallKitSession(audioSession, reason: "CallKit didActivate")

            // Emit audio session activated event to React Native
            CallKitBridge.shared?.emitAudioSessionEvent(
                "AudioSessionActivated",
                data: [
                    "category": audioSession.category.rawValue,
                    "mode": audioSession.mode.rawValue,
                    "isActive": true,
                ])
        }

        public func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
            NSLog("TelnyxVoice: Audio session deactivated by CallKit")
            _ = advanceAudioLifecycleGeneration()
            setCallKitAudioSessionActive(false)
            emitCallAudioEvent("callkit_audio_activation", fields: ["active": false])

            let rtcAudioSession = RTCAudioSession.sharedInstance()

            // Same order as the native SDK: tell WebRTC first, so the setActive(false) below only
            // balances its count instead of deactivating a session CallKit already ended.
            rtcAudioSession.audioSessionDidDeactivate(audioSession)

            let avAudioSession = AVAudioSession.sharedInstance()
            do {
                try avAudioSession.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            } catch {
                NSLog("TelnyxVoice: didDeactivateAudioSession - setCategory error: \(error)")
            }

            rtcAudioSession.lockForConfiguration()
            var deactivationError: Error?
            do {
                try rtcAudioSession.setActive(false)
            } catch {
                deactivationError = error
                NSLog("TelnyxVoice: didDeactivateAudioSession - setActive(false) error: \(error)")
            }
            rtcAudioSession.isAudioEnabled = false
            rtcAudioSession.unlockForConfiguration()
            emitAudioActivationResult(
                active: false, reason: "CallKit didDeactivate", error: deactivationError)

            // Emit audio session deactivated event to React Native
            CallKitBridge.shared?.emitAudioSessionEvent(
                "AudioSessionDeactivated",
                data: [
                    "category": audioSession.category.rawValue,
                    "mode": audioSession.mode.rawValue,
                    "isActive": false,
                ])
        }
    }

    // MARK: - VoIP Push Handler
    // This class provides VoIP push notification handling for the main AppDelegate
    // It integrates with the react-voice-commons CallKit system

    /// Call Report V2 helper: derives the correlation record for one PushKit
    /// delivery at the genuine OS callback. Only observed fields are carried.
    @objc public class TelnyxVoipPushTelemetry: NSObject {
        /// What the push is about: the backend cleanup messages map to their own
        /// message kinds; every other payload is an incoming call.
        @objc public static func messageKind(forPayload payload: [AnyHashable: Any]) -> String {
            let metadata = payload["metadata"] as? [AnyHashable: Any] ?? [:]
            for container: [AnyHashable: Any] in [payload, metadata] {
                guard let message = container["message"] as? String, !message.isEmpty else {
                    continue
                }
                if message.caseInsensitiveCompare("Missed call!") == .orderedSame {
                    return "missed_call"
                }
                if message.caseInsensitiveCompare("Answered Elsewhere") == .orderedSame {
                    return "answered_elsewhere"
                }
            }
            return "incoming_call"
        }

        @objc public static func deliveryTelemetry(
            _ payload: [AnyHashable: Any],
            messageKind: String
        ) -> [String: Any] {
            let metadata = payload["metadata"] as? [String: Any] ?? [:]
            let supplied = metadata["telnyx_telemetry_push_id"] as? String
                ?? metadata["telnyx_push_id"] as? String
            var telemetry: [String: Any] = [
                "push_id": supplied ?? newPushId(),
                "provider": "apns",
                "channel": "apns_voip",
                "callback_at_ms": Date().timeIntervalSince1970 * 1000,
            ]
            if !messageKind.isEmpty {
                telemetry["message_kind"] = messageKind
            }
            if let callId = (metadata["call_id"] as? String) ?? (payload["call_id"] as? String),
               !callId.isEmpty {
                telemetry["call_id"] = callId
            }
            return telemetry
        }

        private static func newPushId() -> String {
            let time = UInt64(Date().timeIntervalSince1970 * 1000)
            let random = UInt64.random(in: 0...UInt64.max)
            return String(format: "push-%016llx-%016llx", time, random)
        }
    }

        @objc public class TelnyxVoipPushHandler: NSObject {

            @objc public static let shared = TelnyxVoipPushHandler()

            // Call Report V2: correlation record captured at the genuine PushKit
            // callback and consumed once when the push is persisted.
            private var pendingDeliveryTelemetry: [String: Any] = [:]

            private override init() {
                super.init()
            }

            private func storePendingVoipPush(_ payload: [AnyHashable: Any], ownerCallId: String) {
                // Capture this registration's owner directly, never through a shared UUID slot.
                storePendingVoipPush(
                    payload, ownerCallId: ownerCallId, pushCallId: Self.callId(from: payload))
            }

            /// Telnyx call id carried by the push payload, alongside the CallKit UUID that owns it.
            private static func callId(from payload: [AnyHashable: Any]) -> String? {
                if let metadata = payload["metadata"] as? [String: Any] {
                    for key in ["call_id", "callId", "telnyx_call_id"] {
                        if let value = metadata[key] as? String, !value.isEmpty {
                            return value
                        }
                    }
                }

                for key in ["call_id", "callId", "telnyx_call_id"] {
                    if let value = payload[key] as? String, !value.isEmpty {
                        return value
                    }
                }

                return nil
            }

            private func storePendingVoipPush(
                _ payload: [AnyHashable: Any], ownerCallId: String, pushCallId: String?
            ) {
                do {
                    let jsonData = try JSONSerialization.data(withJSONObject: payload)
                    let jsonString = String(data: jsonData, encoding: .utf8) ?? ""

                    let callKitManager = TelnyxCallKitManager.shared
                    var voipPushData: [String: Any] = [
                        "payload": payload
                    ]
                    // Consume the delivery record captured at the PushKit callback.
                    let telemetry = self.pendingDeliveryTelemetry
                    self.pendingDeliveryTelemetry = [:]
                    if !telemetry.isEmpty {
                        voipPushData["telnyx_telemetry"] = telemetry
                    }
                    let voipJsonData = try JSONSerialization.data(withJSONObject: voipPushData)
                    let voipJsonString = String(data: voipJsonData, encoding: .utf8) ?? ""
                    callKitManager.writePendingVoipPush(
                        voipJsonString, metadata: jsonString,
                        ownerCallId: ownerCallId, pushCallId: pushCallId)
                    NSLog(
                        "[TelnyxVoipPushHandler] Stored VoIP push data after CallKit registration succeeded"
                    )
                } catch {
                    NSLog("[TelnyxVoipPushHandler] Error converting VoIP payload to JSON: \(error)")
                    let callKitManager = TelnyxCallKitManager.shared
                    callKitManager.writePendingVoipPush(
                        "{\"payload\":{}}", metadata: "{}",
                        ownerCallId: ownerCallId, pushCallId: pushCallId)
                }
        }

        /**
         * Initialize VoIP push registration
         * Call this from the main app's AppDelegate didFinishLaunchingWithOptions
         */
        @objc public static func initializeVoipRegistration() {
            if let RNVoipPushNotificationManager = NSClassFromString(
                "RNVoipPushNotificationManager") as? NSObject.Type
            {
                if RNVoipPushNotificationManager.responds(to: Selector(("voipRegistration"))) {
                    RNVoipPushNotificationManager.perform(Selector(("voipRegistration")))
                    NSLog("[TelnyxVoipPushHandler] VoIP registration initialized")
                } else {
                    NSLog(
                        "[TelnyxVoipPushHandler] RNVoipPushNotificationManager doesn't respond to voipRegistration"
                    )
                }
            } else {
                NSLog("[TelnyxVoipPushHandler] RNVoipPushNotificationManager class not found")
            }
        }

        /**
         * Call this method from your AppDelegate's didReceiveIncomingPushWith method
         * to handle VoIP push notifications using the react-voice-commons CallKit system
         */
        @objc public func handleVoipPush(
            _ payload: PKPushPayload,
            type: PKPushType,
            completion: @escaping () -> Void
        ) {
            NSLog("[TelnyxVoipPushHandler] VoIP push received for type: \(type.rawValue)")
            NSLog("[TelnyxVoipPushHandler] VoIP payload: \(payload.dictionaryPayload)")

            if TelnyxCallKitManager.shared.handleMissedCallPushIfNeeded(
                payload.dictionaryPayload,
                completion: completion
            ) {
                return
            }

            // Call Report V2: this is the genuine PushKit delivery callback. The
            // correlation id and callback time travel with the stored push so a
            // cold start can report the delivery exactly once per push message.
            self.pendingDeliveryTelemetry = TelnyxVoipPushTelemetry.deliveryTelemetry(
                payload.dictionaryPayload,
                messageKind: "incoming_call"
            )

            // Durable receipt: when JS is not running the stored handoff may
            // never be consumed, so the SDK replays this delivery from storage
            // at its next start or call push handling — exactly once.
            let incomingTelemetry = self.pendingDeliveryTelemetry
            if let pushId = incomingTelemetry["push_id"] as? String {
                TelnyxPushReceiptStore.recordReceipt(
                    pushId: pushId,
                    callId: incomingTelemetry["call_id"] as? String,
                    messageKind: incomingTelemetry["message_kind"] as? String,
                    channel: incomingTelemetry["channel"] as? String ?? "apns_voip",
                    provider: "apns",
                    receivedAtMs: incomingTelemetry["callback_at_ms"] as? Double ?? 0
                )
                // The incoming delivery's push id is the correlation target for
                // any later missed_call / answered_elsewhere push of this call.
                TelnyxPushReceiptStore.rememberIncomingPushId(
                    callId: incomingTelemetry["call_id"] as? String,
                    pushId: pushId,
                    recordedAtMs: incomingTelemetry["callback_at_ms"] as? Double ?? 0
                )
            }

            // Configure audio session early for VoIP call
            TelnyxCallKitManager.shared.configureCallAudioSession(reason: "VoIP push")

            // Extract caller information and call_id from the payload
            var callerName = "Unknown Caller"
            var callerNumber = "Unknown"
            var callId: String?

            if let metadata = payload.dictionaryPayload["metadata"] as? [String: Any] {
                callerName =
                    metadata["caller_name"] as? String ?? metadata["caller_number"] as? String
                    ?? "Unknown Caller"
                callerNumber = metadata["caller_number"] as? String ?? callerName
                callId = metadata["call_id"] as? String
            } else {
                callerName =
                    payload.dictionaryPayload["caller"] as? String ?? payload.dictionaryPayload[
                        "from"] as? String ?? "Unknown Caller"
                callerNumber = payload.dictionaryPayload["caller_number"] as? String ?? callerName
                callId = payload.dictionaryPayload["call_id"] as? String
            }

            // Use call_id as CallKit UUID to ensure matching with WebRTC.
            guard let callIdString = callId, let callUUID = UUID(uuidString: callIdString) else {
                NSLog(
                    "[TelnyxVoipPushHandler] ⚠️ Invalid or missing call_id in payload (\(callId ?? "nil")); reporting failed watchdog placeholder"
                )
                TelnyxCallKitManager.shared.reportAndEndWatchdogCall(
                    callUUID: UUID(),
                    callerName: callerName,
                    callerNumber: callerNumber,
                    payload: payload.dictionaryPayload,
                    source: "malformed_push_watchdog",
                    endedReason: .failed,
                    completion: completion
                )
                return
            }

            NSLog(
                "[TelnyxVoipPushHandler] Processing call - Call ID as UUID: \(callUUID.uuidString), Caller: \(callerName), Number: \(callerNumber)"
            )

            // Use unified CallKit handling path that works for both running and terminated app scenarios
            NSLog("[TelnyxVoipPushHandler] Using unified CallKit handling path")

            // Use the existing TelnyxCallKitManager which has CallKit setup
            let callKitManager = TelnyxCallKitManager.shared

            // CRITICAL: Setup CallKit SYNCHRONOUSLY - no async dispatch allowed
            // This must happen in the same run loop as the VoIP push
            let callKitProvider = callKitManager.setupSynchronously()

            NSLog("[TelnyxVoipPushHandler] ✅ CallKit provider ready, reporting incoming call")


            // Store call data manually and report to CallKit
            let isAppRunning = CallKitBridge.shared != nil
            let registrationToken = UUID().uuidString
            callKitManager.activeCalls[callUUID] = [
                "caller": callerName,
                "handle": callerNumber,
                "payload": payload.dictionaryPayload,
                "uuid": callUUID.uuidString,
                "direction": "incoming",
                "source": isAppRunning ? "push_notification" : "terminated_app_push",
                "isCallKitRegistered": false,
                "incomingRegistrationToken": registrationToken,
            ]

            // Report to CallKit immediately
            let handle = CXHandle(type: .phoneNumber, value: callerNumber)
            let callUpdate = CXCallUpdate()
            callUpdate.remoteHandle = handle
            callUpdate.hasVideo = false
            callUpdate.localizedCallerName = callerName
            callUpdate.supportsHolding = true

            callKitProvider.reportNewIncomingCall(with: callUUID, update: callUpdate) { error in
                defer { completion() }

                let handled = callKitManager.performIncomingRegistrationIfOwned(
                    callUUID, token: registrationToken
                ) {
                    if let error = error {
                        let nsError = error as NSError
                        let reason =
                            nsError.domain == CXErrorDomainIncomingCall && nsError.code == 3
                            ? "filteredByDoNotDisturb" : "registrationRejected"
                        NSLog(
                            "[TelnyxVoipPushHandler] CallKit incoming registration rejected: domain=\(nsError.domain), code=\(nsError.code), reason=\(reason)"
                        )
                        callKitManager.activeCalls.removeValue(forKey: callUUID)
                        callKitManager.clearPendingPushData(for: callUUID.uuidString)
                    } else {
                        NSLog(
                            "[TelnyxVoipPushHandler] ✅ CallKit call reported successfully via unified path"
                        )

                        callKitManager.markCallKitRegistered(callUUID)

                        // UUID, owner, action and payload are one atomic push lease.
                        self.storePendingVoipPush(
                            payload.dictionaryPayload, ownerCallId: callUUID.uuidString)

                        // Try to emit push received event if CallKit bridge is available
                        if let callKitBridge = CallKitBridge.shared {
                            let source =
                                isAppRunning ? "push_notification" : "terminated_app_push"
                            callKitBridge.emitCallEvent(
                                "CallKitDidReceivePush", callUUID: callUUID,
                                callData: [
                                    "caller": callerName,
                                    "handle": callerNumber,
                                    "payload": payload.dictionaryPayload,
                                    "uuid": callUUID.uuidString,
                                    "direction": "incoming",
                                    "source": source,
                                ])
                            NSLog(
                                "[TelnyxVoipPushHandler] ✅ Emitted CallKitDidReceivePush event to React Native"
                            )
                        } else {
                            NSLog(
                                "[TelnyxVoipPushHandler] ⚠️ React Native bridge not ready - event will be emitted when bridge becomes available"
                            )
                        }
                    }
                }

                if !handled {
                    NSLog(
                        "[TelnyxVoipPushHandler] Ignoring stale incoming registration completion for ended call: \(callUUID.uuidString)"
                    )
                }
            }
        }

        /**
         * Call this method from your AppDelegate's didUpdate pushCredentials method
         * to handle VoIP token updates
         */
        @objc public func handleVoipTokenUpdate(
            _ pushCredentials: PKPushCredentials,
            type: PKPushType
        ) {
            NSLog(
                "[TelnyxVoipPushHandler] VoIP push credentials updated for type: \(type.rawValue)")

            let tokenString = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
            NSLog("[TelnyxVoipPushHandler] VoIP token: \(tokenString)")

            // Store token in UserDefaults for VoicePnBridge access
            UserDefaults.standard.set(tokenString, forKey: "voip_push_token")
            UserDefaults.standard.synchronize()
            NSLog("[TelnyxVoipPushHandler] VoIP Push Token stored in UserDefaults")

            // Forward to RNVoipPushNotificationManager for React Native compatibility
            if let RNVoipPushNotificationManager = NSClassFromString(
                "RNVoipPushNotificationManager") as? NSObject.Type
            {
                if RNVoipPushNotificationManager.responds(
                    to: Selector(("didUpdatePushCredentials:forType:")))
                {
                    RNVoipPushNotificationManager.perform(
                        Selector(("didUpdatePushCredentials:forType:")),
                        with: pushCredentials,
                        with: type.rawValue
                    )
                    NSLog(
                        "[TelnyxVoipPushHandler] Forwarded token to RNVoipPushNotificationManager")
                } else {
                    NSLog(
                        "[TelnyxVoipPushHandler] RNVoipPushNotificationManager doesn't respond to didUpdatePushCredentials"
                    )
                }
            } else {
                NSLog("[TelnyxVoipPushHandler] RNVoipPushNotificationManager class not found")
            }
        }
    }

#endif
