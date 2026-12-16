jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active' },
  NativeModules: { VoicePnBridge: {} },
  NativeEventEmitter: jest.fn().mockImplementation(() => ({
    addListener: jest.fn(),
    removeAllListeners: jest.fn(),
  })),
}));

jest.mock('../../src/internal/voice-pn-bridge', () => ({
  VoicePnBridge: {
    getPendingVoipPush: jest.fn().mockResolvedValue(null),
    clearPendingVoipPush: jest.fn().mockResolvedValue(undefined),
    clearPendingVoipPushIfMatches: jest.fn().mockResolvedValue(true),
  },
}));

jest.mock('../../src/callkit/callkit', () => ({
  __esModule: true,
  default: {
    isAvailable: jest.fn(() => false),
    reportCallEnded: jest.fn().mockResolvedValue(true),
    reportCallConnected: jest.fn().mockResolvedValue(true),
    completeHeldCallAction: jest.fn().mockResolvedValue(false),
    setCallHeld: jest.fn().mockResolvedValue(true),
    restartAudioDevice: jest.fn().mockResolvedValue(true),
  },
  CallEndReason: { Failed: 1, RemoteEnded: 2 },
}));

import CallKit from '../../src/callkit/callkit';
import { callKitCoordinator } from '../../src/callkit/callkit-coordinator';

describe('CallKitCoordinator audio recovery', () => {
  const coordinator = callKitCoordinator as any;

  const makeCall = (callId: string, state = 'active') => {
    const iceListeners = new Set<() => void>();
    const peerConnection = {
      iceConnectionState: 'connected',
      addEventListener: (_event: string, listener: () => void) => iceListeners.add(listener),
      removeEventListener: (_event: string, listener: () => void) => iceListeners.delete(listener),
    };
    const call = {
      callId,
      direction: 'inbound',
      state,
      setIceState: (iceState: string) => {
        peerConnection.iceConnectionState = iceState;
        iceListeners.forEach((listener) => listener());
      },
      peer: { getPeerConnection: () => peerConnection },
      mute: jest.fn(),
      unmute: jest.fn(),
      hold: jest.fn(async () => {
        call.state = 'held';
      }),
      unhold: jest.fn(async () => {
        call.state = 'active';
      }),
      on: jest.fn(),
      removeListener: jest.fn(),
    };
    coordinator.callMap.set(callId, call);
    coordinator.setupWebRTCCallListeners(call, callId);
    return call;
  };

  const emitState = async (call: ReturnType<typeof makeCall>, state: string) => {
    call.state = state;
    const listener = call.on.mock.calls.find(([event]) => event === 'telnyx.call.state')![1];
    await listener(call, state);
  };

  const emitStall = (call: ReturnType<typeof makeCall>, attempt = 1) => {
    const listener = call.on.mock.calls.find(
      ([event]) => event === 'telnyx.call.outboundAudioStalled'
    )![1];
    listener(call, { attempt, packetsSent: 0, packetsReceived: 100 });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    coordinator.voipClient = {
      findCallByTelnyxCall: jest.fn((call) => ({ callId: call.callId })),
      setActiveCall: jest.fn(),
    };
  });

  afterEach(() => {
    for (const uuid of Array.from(coordinator.callMap.keys())) {
      coordinator.cleanupCall(uuid);
    }
    coordinator.voipClient = null;
    coordinator.pendingSwap = null;
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('restarts the audio device when the core SDK reports a stalled microphone', () => {
    const call = makeCall('call-a');

    emitStall(call, 2);

    expect(CallKit.restartAudioDevice).toHaveBeenCalledWith(
      'call-a',
      'outbound audio stalled (attempt 2)'
    );
  });

  it('stops listening for stalls once the call is cleaned up', async () => {
    const call = makeCall('call-a');
    await emitState(call, 'active');
    await emitState(call, 'ended');

    expect(call.removeListener).toHaveBeenCalledWith(
      'telnyx.call.outboundAudioStalled',
      expect.any(Function)
    );
    expect(coordinator.iceRecoveryWatchers.size).toBe(0);
  });

  it('resets the audio device after ICE reconnects', async () => {
    const call = makeCall('call-a');
    await emitState(call, 'active');

    call.setIceState('disconnected');
    call.setIceState('connected');
    expect(CallKit.restartAudioDevice).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(200);
    expect(CallKit.restartAudioDevice).toHaveBeenCalledWith('call-a', 'ICE reconnected');
  });

  it('resets the audio device when a dropped call becomes active again', async () => {
    const call = makeCall('call-a');
    await emitState(call, 'active');
    await emitState(call, 'dropped');
    await emitState(call, 'active');

    await jest.advanceTimersByTimeAsync(200);
    expect(CallKit.restartAudioDevice).toHaveBeenCalledWith('call-a', 'call reconnected');
  });

  it('does not reset audio for a call that ends before the reset runs', async () => {
    const call = makeCall('call-a');
    await emitState(call, 'active');
    call.setIceState('disconnected');
    call.setIceState('connected');
    await emitState(call, 'ended');

    await jest.advanceTimersByTimeAsync(1000);
    expect(CallKit.restartAudioDevice).not.toHaveBeenCalled();
  });

  it('mutes and unmutes the app call from the CallKit call screen', async () => {
    const call = makeCall('call-a');
    const appCall = {
      currentIsMuted: false,
      mute: jest.fn(async () => {
        appCall.currentIsMuted = true;
      }),
      unmute: jest.fn(async () => {
        appCall.currentIsMuted = false;
      }),
    };
    coordinator.voipClient.findCallByTelnyxCall = jest.fn(() => appCall);

    await callKitCoordinator.handleCallKitMuted('CALL-A', true);
    await callKitCoordinator.handleCallKitMuted('call-a', true);
    await callKitCoordinator.handleCallKitMuted('call-a', false);

    expect(appCall.mute).toHaveBeenCalledTimes(1);
    expect(appCall.unmute).toHaveBeenCalledTimes(1);
    expect(call.mute).not.toHaveBeenCalled();
  });

  it('mutes the WebRTC call directly when there is no app call', async () => {
    const call = makeCall('call-a');
    coordinator.voipClient.findCallByTelnyxCall = jest.fn(() => null);

    await callKitCoordinator.handleCallKitMuted('call-a', true);

    expect(call.mute).toHaveBeenCalledTimes(1);
  });

  it('moves CallKit back to resumed when the server hold fails', async () => {
    const call = makeCall('call-a');
    call.hold.mockRejectedValueOnce(new Error('socket closed'));

    await callKitCoordinator.handleCallKitHeld('call-a', true);

    expect(CallKit.completeHeldCallAction).toHaveBeenCalledWith('call-a', false);
    expect(CallKit.setCallHeld).toHaveBeenCalledWith('call-a', false);
  });

  it('moves CallKit back to held when the server resume fails', async () => {
    const call = makeCall('call-a', 'held');
    call.unhold.mockRejectedValueOnce(new Error('socket closed'));

    await callKitCoordinator.handleCallKitHeld('call-a', false);

    expect(CallKit.setCallHeld).toHaveBeenCalledWith('call-a', true);
  });

  it('leaves a failed swap to the swap rollback', async () => {
    const call = makeCall('call-a');
    call.hold.mockRejectedValueOnce(new Error('socket closed'));
    coordinator.pendingSwap = {
      mode: 'restoring',
      activeCallKitUUID: 'call-a',
      heldCallKitUUID: 'call-b',
      resolve: jest.fn(),
      timeout: undefined,
    };

    await callKitCoordinator.handleCallKitHeld('call-a', true);

    expect(CallKit.setCallHeld).not.toHaveBeenCalled();
  });
});
