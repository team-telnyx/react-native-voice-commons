#if os(iOS)
    import AVFoundation
    import WebRTC
    import XCTest
    @testable import TelnyxVoiceCommons

    /// Regression coverage for VSDK-1396.
    ///
    /// Answered calls defer `CXAnswerCallAction.fulfill()` until the WebRTC peer connection is
    /// ready, so CallKit activates the audio session asynchronously after `reportCallConnected`
    /// has already returned. If that activation fails, the connected-call verification must
    /// still enable WebRTC audio; otherwise the microphone stays muted and the call sends no RTP.
    ///
    /// The repository does not currently ship an XCTest target. CI enforces the wiring through
    /// `__tests__/internal/callkit-bridge-ios.test.js`; this file exercises the recovery helper
    /// once a host target imports the module.
    final class CallKitBridgeAudioTests: XCTestCase {
        func testVerificationEnablesWebRTCAudioForConnectedCall() throws {
            let manager = TelnyxCallKitManager.shared
            let callUUID = UUID()
            manager.activeCalls[callUUID] = ["direction": "incoming"]
            defer { manager.activeCalls.removeValue(forKey: callUUID) }

            let rtcAudioSession = RTCAudioSession.sharedInstance()
            rtcAudioSession.useManualAudio = true
            rtcAudioSession.lockForConfiguration()
            rtcAudioSession.isAudioEnabled = false
            rtcAudioSession.unlockForConfiguration()

            try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat)

            let verified = expectation(description: "verification enables WebRTC audio")
            manager.verifyAudioAfterConnection(for: callUUID)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                verified.fulfill()
            }
            wait(for: [verified], timeout: 3.0)

            rtcAudioSession.lockForConfiguration()
            defer { rtcAudioSession.unlockForConfiguration() }
            XCTAssertTrue(rtcAudioSession.isAudioEnabled)
        }
    }
#endif
