#if os(iOS)
    import AVFoundation
    import WebRTC
    import XCTest
    @testable import TelnyxVoiceCommons

    /// Regression coverage for VSDK-1396.
    ///
    /// An incoming call answered through CallKit defers its `CXAnswerCallAction.fulfill()` until
    /// the WebRTC peer connection is ready. `didActivate` can then fail (or never arrive) and
    /// leave WebRTC audio disabled, so the device sends no microphone RTP. The post-connection
    /// verification must recover that state without waiting for another CallKit callback.
    ///
    /// The repository does not currently ship an XCTest target, so this file documents and
    /// exercises the recovery helper when one is added. CI enforces the wiring through
    /// `__tests__/internal/callkit-bridge-ios.test.js`.
    final class CallKitBridgeAudioTests: XCTestCase {
        func testVerificationEnablesDisabledAudioForAnActiveCall() {
            let manager = TelnyxCallKitManager.shared
            let callUUID = UUID()
            manager.activeCalls[callUUID] = ["direction": "incoming"]

            let rtcAudioSession = RTCAudioSession.sharedInstance()
            rtcAudioSession.lockForConfiguration()
            rtcAudioSession.isAudioEnabled = false
            rtcAudioSession.unlockForConfiguration()

            let audioSession = AVAudioSession.sharedInstance()
            try? audioSession.setCategory(.playAndRecord, mode: .voiceChat, options: [])

            let verified = expectation(description: "verification recovered WebRTC audio")
            manager.verifyAudioAfterConnection(for: callUUID)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.25) {
                verified.fulfill()
            }
            wait(for: [verified], timeout: 2.0)

            rtcAudioSession.lockForConfiguration()
            XCTAssertTrue(rtcAudioSession.isAudioEnabled)
            rtcAudioSession.unlockForConfiguration()

            manager.activeCalls.removeValue(forKey: callUUID)
        }
    }
#endif
