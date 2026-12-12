import Foundation

/// Durable pending push receipts for Call Report V2, shared between the PushKit
/// delivery callbacks and the JS reporting layer.
///
/// PushKit sees the genuine delivery callback but the JS engine that reports it
/// is not always running. Every delivery therefore persists a small receipt
/// (ids, message kind and the callback time only) in the app's UserDefaults;
/// when the SDK starts or handles a call push, JS takes the receipts and
/// reports each delivery exactly once. The same correlation id the stored
/// handoff carries rides in the receipt, so a delivery is never reported twice.
///
/// Bounds: at most [maxReceipts] entries, incoming deliveries expire after
/// [incomingTtlMs] and cleanup deliveries after [cleanupTtlMs]. Only ids and
/// timestamps are stored.
@objc public class TelnyxPushReceiptStore: NSObject {
    private static let receiptsKey = "telnyx_pending_push_receipts"
    private static let incomingIdsKey = "telnyx_incoming_push_ids"
    private static let cleanupsKey = "telnyx_pending_call_cleanups"
    private static let startedCallsKey = "telnyx_call_started_ids"
    private static let kindIncomingCall = "incoming_call"
    private static let kindMissedCall = "missed_call"
    private static let kindAnsweredElsewhere = "answered_elsewhere"
    private static let propertyPushId = "push_id"
    private static let propertyCallId = "call_id"
    private static let propertyMessageKind = "message_kind"
    private static let propertyChannel = "channel"
    private static let propertyProvider = "provider"
    private static let propertyReceivedAtMs = "received_at_ms"
    private static let propertyRecordedAtMs = "recorded_at_ms"
    private static let propertyRemovedAtMs = "removed_at_ms"

    /// How many pending receipts are retained at most.
    @objc public static let maxReceipts: Int = 8
    /// How long an incoming delivery stays replayable.
    @objc public static let incomingTtlMs: Double = 120_000
    /// How long a cleanup delivery (missed call / answered elsewhere) stays replayable.
    @objc public static let cleanupTtlMs: Double = 24 * 60 * 60 * 1000
    /// How many call id -> incoming push id mappings are retained at most.
    @objc public static let maxIncomingIds: Int = 32

    /// Persists one delivery receipt, replacing any pending receipt of the same delivery.
    @objc public static func recordReceipt(
        pushId: String,
        callId: String?,
        messageKind: String?,
        channel: String,
        provider: String,
        receivedAtMs: Double
    ) {
        let defaults = UserDefaults.standard
        var receipts = storedReceipts()
        let isCleanup = messageKind.map { $0 != kindIncomingCall } ?? false
        let ttlMs = isCleanup ? cleanupTtlMs : incomingTtlMs
        let nowMs = Date().timeIntervalSince1970 * 1000
        receipts = receipts.filter { entry in
            let recordedAtMs = entry[propertyReceivedAtMs] as? Double ?? 0
            guard nowMs - recordedAtMs <= ttlMs else { return false }
            return entry[propertyPushId] as? String != pushId
        }
        var receipt: [String: Any] = [
            propertyPushId: pushId,
            propertyChannel: channel,
            propertyProvider: provider,
            propertyReceivedAtMs: receivedAtMs,
        ]
        if let callId = callId { receipt[propertyCallId] = callId }
        if let messageKind = messageKind { receipt[propertyMessageKind] = messageKind }
        receipts.append(receipt)
        while receipts.count > maxReceipts {
            if let oldestIndex = receipts.indices.min(by: {
                (receipts[$0][propertyReceivedAtMs] as? Double ?? 0)
                    < (receipts[$1][propertyReceivedAtMs] as? Double ?? 0)
            }) {
                receipts.remove(at: oldestIndex)
            } else {
                receipts.removeFirst()
            }
        }
        if let json = try? JSONSerialization.data(withJSONObject: receipts) {
            defaults.set(String(data: json, encoding: .utf8) ?? "[]", forKey: receiptsKey)
        }
    }

    /// Takes (and deletes) every non-expired pending receipt. Returns a JSON array string.
    @objc public static func takePendingReceipts() -> String {
        let defaults = UserDefaults.standard
        let nowMs = Date().timeIntervalSince1970 * 1000
        let kept = storedReceipts().filter { entry in
            let isCleanup = (entry[propertyMessageKind] as? String ?? kindIncomingCall) != kindIncomingCall
            let ttlMs = isCleanup ? cleanupTtlMs : incomingTtlMs
            let receivedAtMs = entry[propertyReceivedAtMs] as? Double ?? 0
            return nowMs - receivedAtMs <= ttlMs
        }
        defaults.removeObject(forKey: receiptsKey)
        return (try? JSONSerialization.data(withJSONObject: kept))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
    }

    /// Records one call cleanup the missed_call / answered_elsewhere push
    /// performed while JS was not necessarily running: the incoming-call
    /// notification was removed at `removedAtMs`, so the SDK replays it as the
    /// call_notification removal record and closes the call under that call id
    /// exactly once. A push id without a call id still records: the correlation
    /// stays absent, never invented.
    @objc public static func recordCallCleanup(
        pushId: String?,
        callId: String?,
        messageKind: String?,
        removedAtMs: Double
    ) {
        if (pushId ?? "").isEmpty && (callId ?? "").isEmpty { return }
        if messageKind != kindMissedCall && messageKind != kindAnsweredElsewhere { return }
        let defaults = UserDefaults.standard
        let nowMs = Date().timeIntervalSince1970 * 1000
        var cleanups = storedCleanups()
        cleanups.removeAll { entry in
            nowMs - (entry[propertyRemovedAtMs] as? Double ?? 0) > cleanupTtlMs
        }
        if let pushId = pushId, !pushId.isEmpty {
            cleanups.removeAll { entry in
                (entry[propertyPushId] as? String ?? "") == pushId
            }
        }
        var record: [String: Any] = [propertyRemovedAtMs: removedAtMs]
        if let pushId = pushId, !pushId.isEmpty { record[propertyPushId] = pushId }
        if let callId = callId, !callId.isEmpty { record[propertyCallId] = callId }
        if let messageKind = messageKind, !messageKind.isEmpty {
            record[propertyMessageKind] = messageKind
        }
        cleanups.append(record)
        while cleanups.count > maxReceipts {
            cleanups.removeFirst()
        }
        if let json = try? JSONSerialization.data(withJSONObject: cleanups) {
            defaults.set(String(data: json, encoding: .utf8) ?? "[]", forKey: cleanupsKey)
        }
    }

    /// Takes (and deletes) every non-expired pending call cleanup. Returns a JSON array string.
    @objc public static func takeCallCleanups() -> String {
        let defaults = UserDefaults.standard
        let nowMs = Date().timeIntervalSince1970 * 1000
        let kept = storedCleanups().filter { entry in
            let removedAtMs = entry[propertyRemovedAtMs] as? Double ?? 0
            return nowMs - removedAtMs <= cleanupTtlMs
        }
        defaults.removeObject(forKey: cleanupsKey)
        return (try? JSONSerialization.data(withJSONObject: kept))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
    }

    private static func storedCleanups() -> [[String: Any]] {
        guard
            let raw = UserDefaults.standard.string(forKey: cleanupsKey),
            let data = raw.data(using: .utf8),
            let decoded = try? JSONSerialization.jsonObject(with: data),
            let entries = decoded as? [[String: Any]]
        else {
            return []
        }
        return entries
    }

    /// Remembers which push id delivered the incoming-call push for `callId`,
    /// so a later missed_call / answered_elsewhere delivery of the same call can
    /// carry `extra.incoming_push_id`. A call id already mapped keeps its
    /// recorded id: the first incoming_call delivery is the correlation target.
    @objc public static func rememberIncomingPushId(callId: String?, pushId: String?, recordedAtMs: Double) {
        guard let callId = callId, !callId.isEmpty, let pushId = pushId, !pushId.isEmpty else { return }
        let defaults = UserDefaults.standard
        var entries = storedIncomingIds()
        let nowMs = Date().timeIntervalSince1970 * 1000
        entries = entries.filter { entry in
            nowMs - (entry[propertyRecordedAtMs] as? Double ?? 0) <= cleanupTtlMs
        }
        if entries.contains { $0[propertyCallId] as? String == callId } { return }
        entries.append([
            propertyCallId: callId,
            propertyPushId: pushId,
            propertyRecordedAtMs: recordedAtMs,
        ])
        while entries.count > maxIncomingIds {
            if let oldestIndex = entries.indices.min(by: {
                (entries[$0][propertyRecordedAtMs] as? Double ?? 0)
                    < (entries[$1][propertyRecordedAtMs] as? Double ?? 0)
            }) {
                entries.remove(at: oldestIndex)
            } else {
                entries.removeFirst()
            }
        }
        if let json = try? JSONSerialization.data(withJSONObject: entries) {
            defaults.set(String(data: json, encoding: .utf8) ?? "[]", forKey: incomingIdsKey)
        }
    }

    /// The recorded incoming push id for `callId`, or nil when none is known or
    /// fresh. Unknown mappings are never synthesized from the call id.
    @objc public static func incomingPushId(forCallId callId: String?) -> String? {
        guard let callId = callId, !callId.isEmpty else { return nil }
        let nowMs = Date().timeIntervalSince1970 * 1000
        for entry in storedIncomingIds() {
            guard entry[propertyCallId] as? String == callId else { continue }
            guard nowMs - (entry[propertyRecordedAtMs] as? Double ?? 0) <= cleanupTtlMs else {
                return nil
            }
            return entry[propertyPushId] as? String
        }
        return nil
    }

    private static func storedIncomingIds() -> [[String: Any]] {
        guard
            let raw = UserDefaults.standard.string(forKey: incomingIdsKey),
            let data = raw.data(using: .utf8),
            let decoded = try? JSONSerialization.jsonObject(with: data),
            let entries = decoded as? [[String: Any]]
        else {
            return []
        }
        return entries
    }

    /// Remembers that a call already produced a `call_started` fact, so a later
    /// replay of a missed / answered-elsewhere cleanup for the same call never
    /// emits a second one. Expired like the other persisted sets; only ids and
    /// timestamps are stored.
    @objc public static func markCallStarted(_ callId: String?, recordedAtMs: Double) {
        guard let callId = callId, !callId.isEmpty else { return }
        let defaults = UserDefaults.standard
        var entries = storedStartedCalls()
        let nowMs = Date().timeIntervalSince1970 * 1000
        entries = entries.filter { entry in
            nowMs - (entry[propertyRecordedAtMs] as? Double ?? 0) <= cleanupTtlMs
        }
        if let index = entries.firstIndex(where: { $0[propertyCallId] as? String == callId }) {
            entries[index][propertyRecordedAtMs] = recordedAtMs
        } else {
            entries.append([
                propertyCallId: callId,
                propertyRecordedAtMs: recordedAtMs,
            ])
        }
        while entries.count > maxIncomingIds {
            if let oldestIndex = entries.indices.min(by: {
                (entries[$0][propertyRecordedAtMs] as? Double ?? 0)
                    < (entries[$1][propertyRecordedAtMs] as? Double ?? 0)
            }) {
                entries.remove(at: oldestIndex)
            } else {
                entries.removeFirst()
            }
        }
        if let json = try? JSONSerialization.data(withJSONObject: entries) {
            defaults.set(String(data: json, encoding: .utf8) ?? "[]", forKey: startedCallsKey)
        }
    }

    /// Whether `callId` already produced a `call_started` recently. Unknown
    /// mappings are never synthesized from the call id.
    @objc public static func hasCallStarted(_ callId: String?) -> Bool {
        guard let callId = callId, !callId.isEmpty else { return false }
        let nowMs = Date().timeIntervalSince1970 * 1000
        for entry in storedStartedCalls() {
            guard entry[propertyCallId] as? String == callId else { continue }
            return nowMs - (entry[propertyRecordedAtMs] as? Double ?? 0) <= cleanupTtlMs
        }
        return false
    }

    private static func storedStartedCalls() -> [[String: Any]] {
        guard
            let raw = UserDefaults.standard.string(forKey: startedCallsKey),
            let data = raw.data(using: .utf8),
            let decoded = try? JSONSerialization.jsonObject(with: data),
            let entries = decoded as? [[String: Any]]
        else {
            return []
        }
        return entries
    }

    private static func storedReceipts() -> [[String: Any]] {
        guard
            let raw = UserDefaults.standard.string(forKey: receiptsKey),
            let data = raw.data(using: .utf8),
            let decoded = try? JSONSerialization.jsonObject(with: data),
            let entries = decoded as? [[String: Any]]
        else {
            return []
        }
        return entries
    }
}
