import Foundation

let bridge = NativeCallReportV2()
let adopted = NativeCallReportV2()
func execute(_ command: [String: Any], using owner: NativeCallReportV2 = bridge) async throws -> Any {
    let input = String(decoding: try JSONSerialization.data(withJSONObject: command), as: UTF8.self)
    let operation = try owner.operation(inputJson: input)
    let output = try await operation()
    return try JSONSerialization.jsonObject(with: Data(output.utf8), options: [.fragmentsAllowed])
}
func expectRejected(_ operation: () async throws -> Any) async {
    do { _ = try await operation(); preconditionFailure("Expected native rejection") } catch { }
}
Task {
    do {
        let configuration: [String: Any] = ["nativeClientKey": "rn-native-pre-js-probe", "sdkInstanceId": "rn-sdk-native-probe",
            "sdkVersion": "1.2.1-beta.1", "osVersion": "simulator", "flavor": "react-native", "environment": "production",
            "loginType": "sip_credentials", "captureOnly": true, "enabled": true]
        let session = try await execute(["operation": "configure", "configuration": configuration]) as! String
        let same = try await execute(["operation": "configure", "configuration": configuration], using: adopted) as! String
        precondition(session == same)
        let callID = "call-\u{0000}-😀"
        let call = try await execute(["operation": "beginCall", "sessionHandle": session, "callId": callID, "replace": false]) as! String
        _ = try await execute(["operation": "submit", "sessionHandle": session, "facts": [["kind": "callState", "callHandle": call,
            "state": "active", "timestamp": "2026-11-04T00:00:00.000Z"]]])
        let adoptedCall = try await execute(["operation": "beginCall", "sessionHandle": session, "callId": callID, "replace": false], using: adopted) as! String
        precondition(adoptedCall == call)
        _ = try await execute(["operation": "submit", "sessionHandle": session, "facts": [["kind": "peerCreated", "callHandle": call]]])
        let before = try await execute(["operation": "capturedFrames", "sessionHandle": session], using: adopted) as! [String]
        precondition(before.count == 1)
        let rpc = try JSONSerialization.jsonObject(with: Data(before[0].utf8)) as! [String: Any]
        let event = rpc["params"] as! [String: Any], ids = event["ids"] as! [String: Any]
        precondition(ids["call_id"] as! String == callID)
        precondition(ids["sdk_instance_id"] as! String == "rn-sdk-native-probe")
        precondition(event["timestamp"] as! String == "2026-11-04T00:00:00.000Z")
        await expectRejected { try await execute(["operation": "submit", "sessionHandle": session, "facts": [
            ["kind": "callState", "callHandle": call, "state": "held"],
            ["kind": "stats", "callHandle": call, "numbers": ["in.bytesReceived": true], "intervalMs": 1000]]]) }
        let after = try await execute(["operation": "capturedFrames", "sessionHandle": session]) as! [String]
        precondition(before == after)
        await expectRejected { try await execute(["operation": "context", "sessionHandle": session, "generation": 1e100,
            "loginType": "sip_credentials"]) }
        do { _ = try bridge.operation(inputJson: String(repeating: "😀", count: 70000)); preconditionFailure("UTF8 cap") } catch { }
        let text = String(decoding: try JSONSerialization.data(withJSONObject: ["operation": "capturedFrames", "sessionHandle": session]), as: UTF8.self)
        var pending: [() async throws -> String] = []
        for _ in 0..<60 { pending.append(try bridge.operation(inputJson: text)) }
        do { _ = try adopted.operation(inputJson: text); preconditionFailure("Process ingress cap") } catch { }
        for operation in pending { _ = try await operation() }
        let rotated = try await execute(["operation": "beginCall", "sessionHandle": session, "callId": callID, "replace": true]) as! String
        precondition(rotated != call)
        await expectRejected { try await execute(["operation": "submit", "sessionHandle": session, "facts": [["kind": "callState", "callHandle": call, "state": "held"]]]) }
        _ = try await execute(["operation": "submit", "sessionHandle": session, "facts": [["kind": "callStarted", "callHandle": rotated,
            "direction": "outbound", "trickleIce": true, "forceRelay": false, "isReattach": true,
            "audioEnabled": true, "videoEnabled": false, "iceServersCount": 2, "customIceServers": true]]])
        _ = try await execute(["operation": "submit", "sessionHandle": session, "facts": [
            ["kind": "socketStarting", "url": "wss://rtc.telnyx.com"],
            ["kind": "socketOpened", "url": "wss://rtc.telnyx.com"],
            ["kind": "signalingFrame", "text": "{\"method\":\"telnyx_rtc.login\",\"params\":{\"login\":\"private-user\",\"passwd\":\"secret-password\"}}", "outbound": true],
            ["kind": "clientReady"], ["kind": "gateway", "state": "REGED"],
            ["kind": "socketClosed", "code": NSNull(), "reason": NSNull(), "failed": false, "byClient": true]]])
        let semanticFrames = try await execute(["operation": "capturedFrames", "sessionHandle": session]) as! [String]
        precondition(!semanticFrames.joined().contains("secret-password"))
        precondition(semanticFrames.joined().contains("socket_connected"))
        _ = try await execute(["operation": "sip", "sessionHandle": session, "login": "fixture-user", "password": "fixture-password", "timestamp": "2026-11-04T00:00:00.000Z"])
        _ = try await execute(["operation": "submit", "sessionHandle": session, "facts": [["kind": "clientReady", "timestamp": "2026-11-04T00:00:25.000Z"]]])
        let timedFrames = try await execute(["operation": "capturedFrames", "sessionHandle": session]) as! [String]
        let loginSucceeded = try timedFrames.map { try JSONSerialization.jsonObject(with: Data($0.utf8)) as! [String: Any] }
            .compactMap { $0["params"] as? [String: Any] }.first { $0["name"] as? String == "login_succeeded" }
        precondition((loginSucceeded?["payload"] as? [String: Any])?["login_duration_ms"] as? Double == 25000)
        let saturated = String(decoding: try JSONSerialization.data(withJSONObject: ["operation": "resume", "sessionHandle": session]), as: UTF8.self)
        var controls: [() async throws -> String] = []
        for _ in 0..<64 { controls.append(try bridge.operation(inputJson: saturated)) }
        _ = try await execute(["operation": "shutdown", "sessionHandle": session])
        for operation in controls { do { _ = try await operation() } catch { } }
        await expectRejected { try await execute(["operation": "capturedFrames", "sessionHandle": session]) }
        let replacement = try await execute(["operation": "configure", "configuration": configuration]) as! String
        precondition(replacement != session)
        _ = try await execute(["operation": "shutdown", "sessionHandle": replacement])
        print("PASS RN native adapter: registry adoption, NUL/emoji, original timestamp, atomic invalid batch, numeric safety, UTF8/ingress bounds, stale generation")
        exit(0)
    } catch { print("FAIL RN native adapter: \(error)"); exit(1) }
}
DispatchQueue.global().asyncAfter(deadline: .now() + 20) { exit(2) }
dispatchMain()
