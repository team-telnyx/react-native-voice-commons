import CallKit from '../../src/callkit/callkit';
import { CallStateController } from '../../../src/internal/calls/call-state-controller';
import { TelnyxCallState } from '../../../src/models/call-state';
import { callKitCoordinator } from '../../../src/callkit/callkit-coordinator';
import { VoicePnBridge } from '../../../src/internal/voice-pn-bridge';
import { TelnyxVoipClient } from '../../../src/telnyx-voip-client';

jest.mock('../../../src/internal/voice-pn-bridge', () => ({
  VoicePnBridge: {
    getPendingVoipPush: jest.fn(),
    getPendingCallKitAnswer: jest.fn(),
    clearPendingCallKitAnswer: jest.fn(() => Promise.resolve()),
    clearPendingVoipPush: jest.fn(() => Promise.resolve()),
    clearPendingVoipPushIfMatches: jest.fn(() => Promise.resolve(true)),
    endCall: jest.fn(() => Promise.resolve()),
  },
}));

function createMockTelnyxCall(callId: string) {
  const stateListeners: Array<(call: any, state: string) => void> = [];
  const call = {
    callId,
    state: 'ringing',
    direction: 'inbound',
    on: jest.fn((event: string, listener: (...args: any[]) => void) => {
      if (event === 'telnyx.call.state') {
        stateListeners.push(listener);
      }
    }),
    off: jest.fn((event: string, listener: (...args: any[]) => void) => {
      const index = stateListeners.indexOf(listener);
      if (index >= 0) {
        stateListeners.splice(index, 1);
      }
    }),
    removeListener: jest.fn((event: string, listener: (...args: any[]) => void) => {
      const index = stateListeners.indexOf(listener);
      if (index >= 0) {
        stateListeners.splice(index, 1);
      }
    }),
    remoteCallerIdNumber: '+15551234567',
    remoteCallerIdName: 'Test Caller',
  };
  return {
    call,
    triggerState: (state: string) => {
      for (const listener of [...stateListeners]) {
        listener(call, state);
      }
    },
  };
}

const inviteMessage = (callId: string) => ({
  params: {
    callID: callId,
    caller_id_number: '+15551234567',
    caller_id_name: 'Test Caller',
  },
});

describe('re-delivered pending incoming call (VSDK-1423)', () => {
  let controller: CallStateController;
  const coordinator = callKitCoordinator as any;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(CallKit, 'isAvailable').mockReturnValue(true);
    jest.spyOn(CallKit, 'reportIncomingCall').mockResolvedValue(true);
    coordinator.callMap.clear();
    coordinator.processingCalls.clear();
    coordinator.endedCalls.clear();
    coordinator.connectedCalls.clear();
    coordinator.pendingPushCallUUIDs.clear();
    coordinator.autoAnswerCallUUIDs.clear();
    coordinator.selectedCallKitUUID = null;
    coordinator.voipClient = null;
    coordinator.isCallFromPush = false;
    controller = new CallStateController({
      telnyxClient: null,
      useTrickleIce: false,
    } as any);
  });

  afterEach(() => {
    controller.dispose();
    jest.restoreAllMocks();
  });

  it('follows the replacement signaling call for a re-delivered INVITE', async () => {
    const first = createMockTelnyxCall('pending-call-1');
    const replacement = createMockTelnyxCall('pending-call-1');

    (controller as any)._handleIncomingCall(first.call, inviteMessage('pending-call-1'));
    await flushMicrotasks();

    const wrapper = controller.currentCalls.find((call) => call.callId === 'pending-call-1');
    expect(wrapper?.currentState).toBe(TelnyxCallState.RINGING);
    expect(wrapper?.telnyxCall).toBe(first.call);

    // The platform re-delivers the still-pending INVITE after the signaling
    // session was rebuilt. The wrapper must follow the replacement call so the
    // caller stays answerable instead of the re-delivered invite being lost.
    (controller as any)._handleIncomingCall(replacement.call, inviteMessage('pending-call-1'));
    await flushMicrotasks();

    expect(controller.currentCalls).toHaveLength(1);
    expect(wrapper?.telnyxCall).toBe(replacement.call);
    expect(wrapper?.currentState).toBe(TelnyxCallState.RINGING);

    // State changes from the replacement object keep reaching the wrapper.
    replacement.triggerState('active');
    expect(wrapper?.currentState).toBe(TelnyxCallState.ACTIVE);
  });

  it('keeps the CallKit call mapped to the replacement signaling object', async () => {
    const first = createMockTelnyxCall('pending-call-1');
    const replacement = createMockTelnyxCall('pending-call-1');

    (controller as any)._handleIncomingCall(first.call, inviteMessage('pending-call-1'));
    await flushMicrotasks();

    const wrapper = controller.currentCalls.find((call) => call.callId === 'pending-call-1');
    const callKitUUID = callKitCoordinator.getCallKitUUID(first.call);
    expect(callKitUUID).toBeTruthy();

    (controller as any)._handleIncomingCall(replacement.call, inviteMessage('pending-call-1'));
    await flushMicrotasks();

    // The coordinator must hand CallKit actions to the replacement object so a
    // duplicate CallKit call is never presented for the same caller.
    expect(callKitCoordinator.getWebRTCCall(callKitUUID as string)).toBe(replacement.call);
    expect(wrapper?.telnyxCall).toBe(replacement.call);
  });

  it('detaches the stale signaling object after a re-delivered INVITE', async () => {
    const first = createMockTelnyxCall('pending-call-1');
    const replacement = createMockTelnyxCall('pending-call-1');

    (controller as any)._handleIncomingCall(first.call, inviteMessage('pending-call-1'));
    await flushMicrotasks();

    (controller as any)._handleIncomingCall(replacement.call, inviteMessage('pending-call-1'));
    await flushMicrotasks();

    const wrapper = controller.currentCalls.find((call) => call.callId === 'pending-call-1');

    // Events from the dead signaling object must not reach the live call.
    replacement.triggerState('active');
    expect(wrapper?.currentState).toBe(TelnyxCallState.ACTIVE);
    first.triggerState('failed');
    expect(wrapper?.currentState).toBe(TelnyxCallState.ACTIVE);
    expect(first.call.off).toHaveBeenCalled();
  });

  it('does not rebind a call that is no longer ringing', () => {
    const first = createMockTelnyxCall('pending-call-1');
    const replacement = createMockTelnyxCall('pending-call-1');

    (controller as any)._handleIncomingCall(first.call, inviteMessage('pending-call-1'));
    const wrapper = controller.currentCalls.find((call) => call.callId === 'pending-call-1');
    wrapper?.setConnecting();

    // A duplicate INVITE must not resurrect a wrapper that already moved on.
    (controller as any)._handleIncomingCall(replacement.call, inviteMessage('pending-call-1'));
    expect(wrapper?.telnyxCall).toBe(first.call);
  });

  describe('push wake for an orphaned pending call', () => {
    const createVoipClient = (tracked: boolean) => ({
      setPushNotificationCallKitUUID: jest.fn(),
      queueAnswerFromCallKit: jest.fn(),
      handlePushNotification: jest.fn().mockResolvedValue(undefined),
      hasTrackedSignalingCall: jest.fn().mockReturnValue(tracked),
    });

    beforeEach(() => {
      (VoicePnBridge.getPendingVoipPush as jest.Mock).mockResolvedValue(
        JSON.stringify({
          payload: { metadata: { call_id: 'pending-call-1', voice_sdk_id: 'voice-sdk-id' } },
        })
      );
      (VoicePnBridge.getPendingCallKitAnswer as jest.Mock).mockResolvedValue(null);
    });

    it('re-processes the push for the orphaned pending call', async () => {
      const first = createMockTelnyxCall('pending-call-1');
      const voipClient = createVoipClient(false);
      coordinator.callMap.set('callkit-uuid-1', first.call);
      coordinator.voipClient = voipClient;

      const processed = await callKitCoordinator.handleCallKitPushReceived('CALLKIT-UUID-1', {
        callData: { source: 'push_notification' },
      });

      expect(processed).toBe(true);
      expect(voipClient.setPushNotificationCallKitUUID).toHaveBeenCalledWith('callkit-uuid-1');
      expect(voipClient.handlePushNotification).toHaveBeenCalled();
    });

    it('still ignores a duplicate push while the signaling session tracks the call', async () => {
      const first = createMockTelnyxCall('pending-call-1');
      const voipClient = createVoipClient(true);
      coordinator.callMap.set('callkit-uuid-1', first.call);
      coordinator.voipClient = voipClient;

      const processed = await callKitCoordinator.handleCallKitPushReceived('CALLKIT-UUID-1', {
        callData: { source: 'push_notification' },
      });

      expect(processed).toBe(false);
      expect(voipClient.handlePushNotification).not.toHaveBeenCalled();
      expect(VoicePnBridge.clearPendingVoipPushIfMatches).toHaveBeenCalledWith('callkit-uuid-1');
    });
  });

  describe('signaling session tracking probe', () => {
    it('reports whether the current signaling client tracks a call', () => {
      const voipClient = new TelnyxVoipClient();
      const telnyxClient = {
        getCall: jest.fn((callId: string) => (callId === 'call-1' ? { callId } : null)),
      };
      (voipClient as any)._sessionManager = { telnyxClient };

      expect(voipClient.hasTrackedSignalingCall('call-1')).toBe(true);
      expect(voipClient.hasTrackedSignalingCall('unknown')).toBe(false);
    });

    it('reports nothing tracked when no session exists', () => {
      const voipClient = new TelnyxVoipClient();
      (voipClient as any)._sessionManager = { telnyxClient: undefined };

      expect(voipClient.hasTrackedSignalingCall('call-1')).toBe(false);
    });
  });
});

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
