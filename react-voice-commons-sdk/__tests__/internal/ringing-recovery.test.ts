import { CallStateController } from '../../src/internal/calls/call-state-controller';
import { CallStateHelpers, TelnyxCallState } from '../../src/models/call-state';
import type { Call } from '../../src/models/call';
import { callKitCoordinator } from '../../src/callkit/callkit-coordinator';
import CallKit, { CallEndReason } from '../../src/callkit/callkit';

jest.mock('../../src/internal/voice-pn-bridge', () => ({
  VoicePnBridge: {
    getPendingVoipPush: jest.fn().mockResolvedValue(null),
    clearPendingVoipPush: jest.fn().mockResolvedValue(true),
    clearPendingVoipPushIfMatches: jest.fn().mockResolvedValue(true),
  },
}));

type CallStateListener = (call: any, state: string) => void;

const PUSH_CALL_KIT_UUID = 'b6801c89-0451-4a06-8f3c-2f5d1e9a4b7c';
const INVITE_PARAMS = {
  params: {
    caller_id_number: '15550001111',
    caller_id_name: 'Nabeel Caller',
  },
};

function createTelnyxCall(callId: string, callKitUUID?: string) {
  const stateListeners: CallStateListener[] = [];
  const call: any = {
    callId,
    state: 'ringing',
    direction: 'inbound',
    remoteCallerIdNumber: '15550001111',
    remoteCallerIdName: 'Nabeel Caller',
    inviteCustomHeaders: null,
    answer: jest.fn().mockResolvedValue(undefined),
    hangup: jest.fn(),
    on: jest.fn((event: string, listener: CallStateListener) => {
      if (event === 'telnyx.call.state') {
        stateListeners.push(listener);
      }
    }),
    off: jest.fn((event: string, listener: CallStateListener) => {
      const index = stateListeners.indexOf(listener);
      if (index >= 0) {
        stateListeners.splice(index, 1);
      }
    }),
    removeListener: jest.fn((event: string, listener: CallStateListener) => {
      const index = stateListeners.indexOf(listener);
      if (index >= 0) {
        stateListeners.splice(index, 1);
      }
    }),
  };
  if (callKitUUID) {
    // The CallKit identity a push assigned before the INVITE arrived.
    call._callKitUUID = callKitUUID;
  }
  return {
    call,
    setState: (state: string) => {
      call.state = state;
      for (const listener of [...stateListeners]) {
        listener(call, state);
      }
    },
  };
}

function createTelnyxClient() {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  return {
    on: (event: string, listener: (...args: any[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    },
    off: (event: string, listener: (...args: any[]) => void) => {
      const existing = listeners.get(event) ?? [];
      const index = existing.indexOf(listener);
      if (index >= 0) {
        existing.splice(index, 1);
      }
    },
    listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
    emit: (event: string, ...args: any[]) => {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
  };
}

const REMOTE_CANCEL = {
  cause: 'ORIGINATOR_CANCEL',
  causeCode: 487,
  sipCode: 487,
  sipReason: 'Request Terminated',
  sipCallId: 'sip-call-777',
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('Ringing incoming call recovery after a network interruption (VSDK-1423)', () => {
  const coordinator = callKitCoordinator as any;
  let telnyxClient: ReturnType<typeof createTelnyxClient>;
  let controller: CallStateController;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    coordinator.callMap.clear();
    coordinator.processingCalls.clear();
    coordinator.endedCalls.clear();
    coordinator.connectedCalls.clear();
    coordinator.pendingPushCallUUIDs.clear();
    coordinator.autoAnswerCallUUIDs.clear();
    coordinator.selectedCallKitUUID = null;
    coordinator.voipClient = null;
    for (const request of coordinator.pendingHeldRequests.values()) {
      clearTimeout(request.timeout);
    }
    coordinator.pendingHeldRequests.clear();
    if (coordinator.pendingSwap) {
      clearTimeout(coordinator.pendingSwap.timeout);
      coordinator.pendingSwap = null;
    }

    jest.spyOn(CallKit, 'isAvailable').mockReturnValue(true);
    jest.spyOn(CallKit, 'isCallRegistered').mockResolvedValue(true);
    jest.spyOn(CallKit, 'reportIncomingCall').mockResolvedValue(true);
    jest.spyOn(CallKit, 'reportCallConnected').mockResolvedValue(true);
    jest.spyOn(CallKit, 'reportCallEnded').mockResolvedValue(true);

    telnyxClient = createTelnyxClient();
    controller = new CallStateController({ telnyxClient, useTrickleIce: false } as any);
    controller.initializeClientListeners();
  });

  afterEach(() => {
    controller.dispose();
    jest.runAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('recovers a ringing call when the gateway re-delivers its INVITE', () => {
    // A push wakes the app, CallKit rings, the INVITE arrives and the call is RINGING.
    const ringingCall = createTelnyxCall('call-777', PUSH_CALL_KIT_UUID);
    telnyxClient.emit('telnyx.call.incoming', ringingCall.call, INVITE_PARAMS);
    expect(controller.currentActiveCall?.currentState).toBe(TelnyxCallState.RINGING);

    // A background network change tears the socket down while still ringing.
    ringingCall.setState('dropped');
    expect(controller.currentCalls[0]?.currentState).toBe(TelnyxCallState.DROPPED);

    // The session is re-established and the gateway offers the same call again.
    const replacement = createTelnyxCall('call-777');
    telnyxClient.emit('telnyx.call.incoming', replacement.call, INVITE_PARAMS);

    const activeCall: Call | null = controller.currentActiveCall;
    expect(activeCall?.callId).toBe('call-777');
    expect(activeCall?.currentState).toBe(TelnyxCallState.RINGING);
    expect(CallStateHelpers.canAnswer(activeCall!.currentState)).toBe(true);
    expect(controller.currentCalls).toHaveLength(1);
  });

  it('keeps the CallKit call that already rings instead of reporting another one', async () => {
    const ringingCall = createTelnyxCall('call-777', PUSH_CALL_KIT_UUID);
    telnyxClient.emit('telnyx.call.incoming', ringingCall.call, INVITE_PARAMS);
    ringingCall.setState('dropped');

    // The push context was consumed by the first INVITE, so the replacement
    // call arrives without a CallKit UUID and must adopt the existing one.
    const replacement = createTelnyxCall('call-777');
    telnyxClient.emit('telnyx.call.incoming', replacement.call, INVITE_PARAMS);
    await flushMicrotasks();

    expect(CallKit.reportIncomingCall).not.toHaveBeenCalled();
    expect(CallKit.reportCallEnded).not.toHaveBeenCalled();
    expect(callKitCoordinator.getWebRTCCall(PUSH_CALL_KIT_UUID)).toBe(replacement.call);
    expect(callKitCoordinator.getCallKitUUID(replacement.call)).toBe(
      PUSH_CALL_KIT_UUID.toLowerCase()
    );

    ringingCall.setState('ended');
    await flushMicrotasks();
    expect(CallKit.reportCallEnded).not.toHaveBeenCalled();
    expect(callKitCoordinator.getWebRTCCall(PUSH_CALL_KIT_UUID)).toBe(replacement.call);
  });

  it('recovers a foreground socket-delivered call the same way without CallKit', () => {
    jest.spyOn(CallKit, 'isAvailable').mockReturnValue(false);

    const ringingCall = createTelnyxCall('call-foreground');
    telnyxClient.emit('telnyx.call.incoming', ringingCall.call, INVITE_PARAMS);
    expect(controller.currentActiveCall?.currentState).toBe(TelnyxCallState.RINGING);

    ringingCall.setState('dropped');
    const replacement = createTelnyxCall('call-foreground');
    telnyxClient.emit('telnyx.call.incoming', replacement.call, INVITE_PARAMS);

    const activeCall: Call | null = controller.currentActiveCall;
    expect(activeCall?.callId).toBe('call-foreground');
    expect(activeCall?.currentState).toBe(TelnyxCallState.RINGING);
    expect(controller.currentCalls).toHaveLength(1);
  });

  it('does not resurrect a call that has already been answered', () => {
    const answeredCall = createTelnyxCall('call-answered', PUSH_CALL_KIT_UUID);
    telnyxClient.emit('telnyx.call.incoming', answeredCall.call, INVITE_PARAMS);
    const wrapper = controller.currentActiveCall;
    answeredCall.setState('active');
    expect(wrapper?.currentState).toBe(TelnyxCallState.ACTIVE);

    const replacement = createTelnyxCall('call-answered');
    telnyxClient.emit('telnyx.call.incoming', replacement.call, INVITE_PARAMS);

    expect(controller.currentActiveCall).toBe(wrapper);
    expect(wrapper?.currentState).toBe(TelnyxCallState.ACTIVE);

    answeredCall.setState('dropped');
    telnyxClient.emit('telnyx.call.incoming', replacement.call, INVITE_PARAMS);
    expect(controller.getCall('call-answered')).toBe(wrapper);
    expect(wrapper?.currentState).toBe(TelnyxCallState.DROPPED);
  });

  it.each(['ringing', 'active'])(
    'delivers ENDED before disposing an ordinary %s call',
    async (state) => {
      const incoming = createTelnyxCall('call-normal', PUSH_CALL_KIT_UUID);
      telnyxClient.emit('telnyx.call.incoming', incoming.call, INVITE_PARAMS);
      incoming.setState(state);
      const wrapper = controller.getCall('call-normal')!;
      const states: TelnyxCallState[] = [];
      const completed = jest.fn();
      wrapper.callState$.subscribe({ next: (value) => states.push(value), complete: completed });

      telnyxClient.emit('telnyx.call.remoteEnded', PUSH_CALL_KIT_UUID, REMOTE_CANCEL);
      expect(completed).not.toHaveBeenCalled();
      incoming.setState('ended');
      expect(states[states.length - 1]).toBe(TelnyxCallState.ENDED);

      await flushMicrotasks();
      jest.runOnlyPendingTimers();
      expect(completed).toHaveBeenCalledTimes(1);
      expect(controller.getCall('call-normal')).toBeNull();
    }
  );

  it('ends the recovered call instead of leaving it ringing after a remote hangup', async () => {
    const ringingCall = createTelnyxCall('call-777', PUSH_CALL_KIT_UUID);
    telnyxClient.emit('telnyx.call.incoming', ringingCall.call, INVITE_PARAMS);
    ringingCall.setState('dropped');

    const replacement = createTelnyxCall('call-777');
    telnyxClient.emit('telnyx.call.incoming', replacement.call, INVITE_PARAMS);
    coordinator.pendingPushCallUUIDs.add(PUSH_CALL_KIT_UUID.toLowerCase());

    // The caller gives up while the phone is reconnecting: the BYE reaches the
    // client as a remote-ended event for the CallKit identity of the call.
    const recovered = controller.getCall('call-777')!;
    const states: TelnyxCallState[] = [];
    recovered.callState$.subscribe((state) => states.push(state));
    telnyxClient.emit('telnyx.call.remoteEnded', PUSH_CALL_KIT_UUID.toLowerCase(), REMOTE_CANCEL);
    await flushMicrotasks();
    jest.runOnlyPendingTimers();
    expect(states[states.length - 1]).toBe(TelnyxCallState.ENDED);

    // A delayed INVITE for the same call cannot bring the ringing UI back.
    telnyxClient.emit('telnyx.call.incoming', createTelnyxCall('call-777').call, INVITE_PARAMS);

    expect(CallKit.reportCallEnded).toHaveBeenCalledWith(
      PUSH_CALL_KIT_UUID.toLowerCase(),
      CallEndReason.RemoteEnded
    );
    expect(callKitCoordinator.getWebRTCCall(PUSH_CALL_KIT_UUID)).toBeNull();
    expect(controller.currentCalls).toHaveLength(0);
    expect(controller.currentActiveCall).toBeNull();
  });

  it('drops the tracked call when a remote BYE arrives for it', async () => {
    const ringingCall = createTelnyxCall('call-foreground');
    telnyxClient.emit('telnyx.call.incoming', ringingCall.call, INVITE_PARAMS);
    ringingCall.setState('dropped');

    telnyxClient.emit('telnyx.call.remoteEnded', 'call-foreground', {
      cause: 'NORMAL_CLEARING',
      causeCode: 16,
      sipCode: 200,
      sipReason: 'Normal Call Clearing',
      sipCallId: 'sip-call-foreground',
    });
    await flushMicrotasks();
    jest.runOnlyPendingTimers();

    expect(CallKit.reportCallEnded).toHaveBeenCalledWith(
      'call-foreground',
      CallEndReason.RemoteEnded
    );
    expect(callKitCoordinator.getWebRTCCall('call-foreground')).toBeNull();
    expect(controller.currentCalls).toHaveLength(0);
    expect(controller.currentActiveCall).toBeNull();
  });
});
