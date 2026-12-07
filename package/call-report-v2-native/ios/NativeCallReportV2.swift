import Foundation
import CoreFoundation
import TelnyxSharedModule

/// Engine detach never shuts down the process registry. Explicit shutdown invalidates its handle.
final class NativeCallReportV2 {
    private static let lock = NSLock()
    private static var inFlight = 0
    private static var dataInFlight = 0
    private static var shutdownInFlight = 0
    func operation(inputJson: String) throws -> () async throws -> String {
        guard inputJson.utf8.count <= 256 * 1024 else { throw rejected() }
        guard let command = try JSONSerialization.jsonObject(with: Data(inputJson.utf8)) as? [String: Any] else { throw rejected() }
        let name = try string(command, "operation")
        let shutdown = name == "shutdown"
        let control = ["configure", "sip", "token", "context", "suspend", "resume"].contains(name)
        Self.lock.lock()
        guard shutdown ? Self.shutdownInFlight < 64 : (Self.inFlight < 64 && (control || Self.dataInFlight < 60)) else { Self.lock.unlock(); throw rejected() }
        if shutdown { Self.shutdownInFlight += 1 } else { Self.inFlight += 1; if !control { Self.dataInFlight += 1 } }
        Self.lock.unlock()
        return {
            defer { self.release(shutdown: shutdown, control: control) }
            let output = try await self.run(command)
            let encoded = try JSONSerialization.data(withJSONObject: output, options: [.fragmentsAllowed, .sortedKeys])
            return String(decoding: encoded, as: UTF8.self)
        }
    }
    private func release(shutdown: Bool, control: Bool) {
        Self.lock.lock()
        if shutdown { Self.shutdownInFlight -= 1 } else { Self.inFlight -= 1; if !control { Self.dataInFlight -= 1 } }
        Self.lock.unlock()
    }
    private func run(_ command: [String: Any]) async throws -> Any {
        let registry = AppleV2BridgeFactory.shared.registry
        let operation = try string(command, "operation")
        if operation == "configure" {
            guard let c = command["configuration"] as? [String: Any], try string(c, "flavor") == "react-native" else { throw rejected() }
            let config = V2BridgeConfiguration(nativeClientKey: try string(c, "nativeClientKey"),
                sdkInstanceId: try string(c, "sdkInstanceId"), sdkVersion: try string(c, "sdkVersion"),
                osVersion: try string(c, "osVersion"), flavor: "react-native", environment: try string(c, "environment"),
                loginType: try string(c, "loginType"), captureOnly: try boolean(c, "captureOnly"), enabled: try boolean(c, "enabled"))
            return try await value { registry.configure(configuration: config, completionHandler: $0) }
        }
        let handle = try string(command, "sessionHandle")
        if operation == "shutdown" { try await void { registry.shutdown(sessionHandle: handle, completionHandler: $0) }; return NSNull() }
        let client: V2BridgeClient = try await value { registry.client(sessionHandle: handle, completionHandler: $0) }
        switch operation {
        case "sip":
            let login = try string(command, "login"), password = try string(command, "password")
            let timestamp = try optional(command, "timestamp")
            try await void { client.configureSipAt(login: login, password: password, timestamp: timestamp, completionHandler: $0) }
        case "token":
            let token = try string(command, "token")
            let timestamp = try optional(command, "timestamp")
            try await void { client.configureTokenAt(token: token, timestamp: timestamp, completionHandler: $0) }
        case "context":
            let login: LoginType
            switch try string(command, "loginType") {
            case "sip_credentials": login = .sipCredentials
            case "gencred": login = .gencred
            case "token": login = .token
            case "anonymous": login = .anonymous
            default: throw rejected()
            }
            var generation: KotlinLong?
            if command["generation"] != nil && !(command["generation"] is NSNull) {
                let numeric = try number(command, "generation")
                guard numeric > 0 && numeric <= 9_007_199_254_740_991 && numeric.rounded() == numeric else { throw rejected() }
                generation = KotlinLong(longLong: Int64(numeric))
            }
            let voice = try optional(command, "voiceSdkId"), session = try optional(command, "serverSessionId")
            try await void { client.updateSignalingContext(generation: generation, voiceSdkId: voice, serverSessionId: session, loginType: login, completionHandler: $0) }
        case "beginCall":
            let callId = try string(command, "callId")
            if try boolean(command, "replace") { return try await value { client.beginCall(callId: callId, completionHandler: $0) } }
            return try await value { client.adoptCall(callId: callId, completionHandler: $0) }
        case "submit":
            guard let records = command["facts"] as? [[String: Any]], records.count <= 100 else { throw rejected() }
            let facts = try records.map(fact)
            try await void { client.submit(facts: facts, completionHandler: $0) }
        case "capturedFrames": return try await value { client.capturedFrames(completionHandler: $0) } as [String]
        case "suspend": try await void { client.suspendTelemetry(completionHandler: $0) }
        case "resume": try await void { client.resumeTelemetry(completionHandler: $0) }
        default: throw rejected()
        }
        return NSNull()
    }
    private func fact(_ record: [String: Any]) throws -> V2BridgeFact {
        let facts = V2BridgeFacts.shared
        let timestamp = try optional(record, "timestamp")
        switch try string(record, "kind") {
        case "socketStarting": return try facts.socketStarting(url: string(record, "url"), timestamp: timestamp)
        case "socketOpened": return try facts.socketOpened(url: string(record, "url"), timestamp: timestamp)
        case "socketClosed":
            var code: KotlinInt?
            if record["code"] != nil && !(record["code"] is NSNull) {
                let numeric = try number(record, "code")
                guard numeric >= Double(Int32.min) && numeric <= Double(Int32.max) && numeric.rounded() == numeric else { throw rejected() }
                code = KotlinInt(int: Int32(numeric))
            }
            return try facts.socketClosed(code: code, reason: optional(record, "reason"), failed: boolean(record, "failed"), byClient: boolean(record, "byClient"), timestamp: timestamp)
        case "signalingFrame": return try facts.signalingFrame(text: string(record, "text"), outbound: boolean(record, "outbound"), timestamp: timestamp)
        case "clientReady": return facts.clientReady(timestamp: timestamp)
        case "gateway": return try facts.gateway(state: string(record, "state"), timestamp: timestamp)
        case "sdkCreated": return try facts.sdkCreated(durationMs: number(record, "durationMs"), timestamp: timestamp)
        case "appState": return try facts.appState(state: string(record, "state"), timestamp: timestamp)
        case "callStarted":
            let count = try number(record, "iceServersCount")
            guard count >= 0 && count <= Double(Int32.max) && count.rounded() == count else { throw rejected() }
            return try facts.callStarted(callHandle: string(record, "callHandle"), direction: string(record, "direction"),
                trickleIce: boolean(record, "trickleIce"), forceRelay: boolean(record, "forceRelay"), isReattach: boolean(record, "isReattach"),
                audioEnabled: boolean(record, "audioEnabled"), videoEnabled: boolean(record, "videoEnabled"),
                iceServersCount: Int32(count), customIceServers: boolean(record, "customIceServers"), timestamp: timestamp,
                callerNumber: nil, callerName: nil, destinationNumber: nil, preferredCodecs: nil, customHeaderNames: nil)
        case "peerCreated": return try facts.peerCreated(callHandle: string(record, "callHandle"), timestamp: timestamp)
        case "callState": return try facts.callState(callHandle: string(record, "callHandle"), state: string(record, "state"), timestamp: timestamp)
        case "stats":
            guard let raw = record["numbers"] as? [String: Any] else { throw rejected() }
            var numbers: [String: KotlinDouble] = [:]
            for key in raw.keys { numbers[key] = KotlinDouble(double: try number(raw, key)) }
            return try facts.stats(callHandle: string(record, "callHandle"), numbers: numbers,
                intervalMs: number(record, "intervalMs"), candidatePairId: optional(record, "candidatePairId"), timestamp: timestamp)
        case "callEnded": return try facts.callEnded(callHandle: string(record, "callHandle"), reason: string(record, "reason"),
            lastState: string(record, "lastState"), answered: boolean(record, "answered"), durationMs: number(record, "durationMs"), timestamp: timestamp)
        case "callEndedWithCause": return try facts.callEndedWithCause(callHandle: string(record, "call_handle"), reason: string(record, "reason"),
            lastState: string(record, "last_state"), answered: boolean(record, "answered"), durationMs: number(record, "duration_ms"),
            cause: try textOrNull(record, "cause"), causeCode: try intOrNull(record, "cause_code"), sipCode: try intOrNull(record, "sip_code"),
            sipReason: try textOrNull(record, "sip_reason"), initiator: try textOrNull(record, "initiator"), timestamp: timestamp)
        case "callWarning": return try facts.callWarning(callHandle: string(record, "call_handle"), code: Int32(try int(record, "code")),
            name: try textOrNull(record, "name"), metric: try textOrNull(record, "metric"), value: try doubleOrNull(record, "value"),
            threshold: try doubleOrNull(record, "threshold"), message: try textOrNull(record, "message"), timestamp: timestamp)
        case "iceCandidate": return try facts.iceCandidate(callHandle: string(record, "call_handle"), candidateLine: string(record, "candidate_line"),
            side: string(record, "side"), relayProtocol: try textOrNull(record, "relay_protocol"), url: try textOrNull(record, "url"),
            signaled: boolOrNull(record, "signaled"), sinceGatheringStartedMs: try doubleOrNull(record, "since_gathering_started_ms"),
            sdpMid: try textOrNull(record, "sdp_mid"), sdpMLineIndex: try intOrNull(record, "sdp_m_line_index"),
            iceGatheringState: try textOrNull(record, "ice_gathering_state"), timestamp: timestamp)
        case "mediaSnapshot": return try facts.mediaSnapshot(callHandle: string(record, "call_handle"), json: string(record, "payload"), timestamp: timestamp)
        case "error": return try facts.error(callHandle: string(record, "call_handle"), name: try textOrNull(record, "name"),
            message: try textOrNull(record, "message") ?? "", code: try textOrNull(record, "code"),
            isFatal: (record["is_fatal"] as? NSNumber)?.boolValue ?? false, details: try textOrNull(record, "details"), timestamp: timestamp)
        case "logEntry": return try facts.logEntry(level: string(record, "level"), message: string(record, "message"), timestamp: timestamp)
        case "networkChanged": return try facts.networkChanged(networkType: string(record, "network_type"), online: boolean(record, "online"),
            initial: (record["initial"] as? NSNumber)?.boolValue ?? false, effectiveType: try textOrNull(record, "effective_type"),
            downlinkMbps: try doubleOrNull(record, "downlink_mbps"), trigger: try textOrNull(record, "trigger"),
            connectionType: try textOrNull(record, "connection_type"), timestamp: timestamp)
        case "nativePush":
            let family = try string(record, "family")
            guard let payload = record["payload"] as? [String: Any] else { throw rejected() }
            let encoded = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
            return try facts.nativePush(name: family, json: String(decoding: encoded, as: UTF8.self), timestamp: timestamp)
        default: throw rejected()
        }
    }
    private func value<T>(_ operation: (@escaping (T?, Error?) -> Void) -> Void) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in operation { result, error in
            if let error = error { continuation.resume(throwing: error) }
            else if let result = result { continuation.resume(returning: result) }
            else { continuation.resume(throwing: self.rejected()) }
        } }
    }
    private func void(_ operation: (@escaping (Error?) -> Void) -> Void) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in operation { error in
            if let error = error { continuation.resume(throwing: error) } else { continuation.resume() }
        } }
    }
    private func string(_ value: [String: Any], _ key: String) throws -> String { guard let result = value[key] as? String else { throw rejected() }; return result }
    private func optional(_ value: [String: Any], _ key: String) throws -> String? { if value[key] == nil || value[key] is NSNull { return nil }; return try string(value, key) }
    private func number(_ value: [String: Any], _ key: String) throws -> Double { guard let result = value[key] as? NSNumber, CFGetTypeID(result) != CFBooleanGetTypeID(), result.doubleValue.isFinite else { throw rejected() }; return result.doubleValue }
    private func boolean(_ value: [String: Any], _ key: String) throws -> Bool { guard let result = value[key] as? NSNumber, CFGetTypeID(result) == CFBooleanGetTypeID() else { throw rejected() }; return result.boolValue }
    private func int(_ value: [String: Any], _ key: String) throws -> Int {
        let number = try number(value, key)
        guard number.rounded() == number, number >= Double(Int32.min), number <= Double(Int32.max) else { throw rejected() }
        return Int(number)
    }

    /// Empty strings collapse to nil, mirroring the bridge's `takeIf { it.isNotEmpty() }`.
    private func textOrNull(_ record: [String: Any], _ key: String) throws -> String? {
        guard let value = record[key] as? String else { return nil }
        guard !value.isEmpty && value.utf8.count <= 4096 else { throw rejected() }
        return value
    }

    private func boolOrNull(_ record: [String: Any], _ key: String) -> KotlinBoolean? {
        guard let value = record[key] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
        return KotlinBoolean(bool: value.boolValue)
    }

    private func doubleOrNull(_ record: [String: Any], _ key: String) throws -> KotlinDouble? {
        guard let value = record[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
        let double = value.doubleValue
        guard double.isFinite else { throw rejected() }
        return KotlinDouble(double: double)
    }

    private func intOrNull(_ record: [String: Any], _ key: String) throws -> KotlinInt? {
        guard let value = record[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
        let double = value.doubleValue
        guard double.isFinite, double.rounded() == double,
              double >= Double(Int32.min), double <= Double(Int32.max) else { throw rejected() }
        return KotlinInt(int: Int32(double))
    }
    private func rejected() -> NSError { NSError(domain: "TelnyxCallReportV2", code: 1, userInfo: [NSLocalizedDescriptionKey: "V2 native operation rejected"]) }
}
