import { CallStateController } from '../../../src/internal/calls/call-state-controller';
import { TelnyxCallState } from '../../../src/models/call-state';
import { callKitCoordinator } from '../../../src/callkit/callkit-coordinator';
import CallKit from '../../../src/callkit/callkit';

describe('CallStateController', () => {
  const createController = (newCall = jest.fn()) => {
    const sessionManager = {
      telnyxClient: { newCall },
      useTrickleIce: true,
    } as any;

    return new CallStateController(sessionManager);
  };

  const mockTelnyxCall = () => ({
    callId: 'call-123',
    on: jest.fn(),
    off: jest.fn(),
  });

  it('converts record custom headers to the SDK array format when creating a call', async () => {
    const newCall = jest.fn().mockResolvedValue(mockTelnyxCall());
    const controller = createController(newCall);

    await controller.newCall('15551234567', 'Alice', '15557654321', {
      'X-Customer-Id': '123',
      'X-Trace-Id': 'trace-abc',
    });

    expect(newCall).toHaveBeenCalledWith(
      expect.objectContaining({
        customHeaders: [
          { name: 'X-Customer-Id', value: '123' },
          { name: 'X-Trace-Id', value: 'trace-abc' },
        ],
      })
    );
  });

  it('preserves array custom headers when creating a call', async () => {
    const newCall = jest.fn().mockResolvedValue(mockTelnyxCall());
    const controller = createController(newCall);
    const customHeaders = [{ name: 'X-Customer-Id', value: '123' }];

    await controller.newCall('15551234567', undefined, undefined, customHeaders);

    expect(newCall).toHaveBeenCalledWith(
      expect.objectContaining({
        customHeaders,
      })
    );
  });

  describe('re-delivered INVITE after a network change (VSDK-1423)', () => {
    const coordinator = callKitCoordinator as any;

    const telnyxCallMock = (callId: string) => {
      const listeners: Record<string, Array<(...args: any[]) => void>> = {};
      const call: any = {
        callId,
        state: 'ringing',
        on: (event: string, listener: (...args: any[]) => void) => {
          listeners[event] ||= [];
          listeners[event].push(listener);
        },
        off: () => {},
        removeListener: () => {},
        emit: (event: string, ...args: any[]) => {
          for (const listener of [...(listeners[event] || [])]) listener(...args);
        },
      };
      return call;
    };

    const inviteMsg = {
      params: {
        callID: 'call-1',
        caller_id_number: '+15551234567',
        caller_id_name: 'Nabeel Caller',
      },
    };

    beforeEach(() => {
      jest.spyOn(CallKit, 'isAvailable').mockReturnValue(true);
      jest.spyOn(CallKit, 'reportIncomingCall').mockResolvedValue(true);
      jest.spyOn(CallKit, 'reportCallEnded').mockResolvedValue(true);
      coordinator.callMap.clear();
      coordinator.processingCalls.clear();
      coordinator.endedCalls.clear();
      coordinator.connectedCalls.clear();
      coordinator.pendingPushCallUUIDs.clear();
      coordinator.autoAnswerCallUUIDs.clear();
      coordinator.selectedCallKitUUID = null;
      coordinator.voipClient = null;
      coordinator.isCallFromPush = false;
    });

    afterEach(() => {
      jest.restoreAllMocks();
      coordinator.callMap.clear();
    });

    it('replaces a dropped wrapper when the INVITE is re-delivered (VSDK-1423)', () => {
      const controller = createController();

      const first = telnyxCallMock('call-1');
      (controller as any)._handleIncomingCall(first, inviteMsg, false);
      const firstWrapper = controller.getCall('call-1');
      expect(firstWrapper?.currentState).toBe(TelnyxCallState.RINGING);

      first.emit('telnyx.call.state', first, 'dropped');
      expect(firstWrapper?.currentState).toBe(TelnyxCallState.DROPPED);

      const second = telnyxCallMock('call-1');
      (controller as any)._handleIncomingCall(second, inviteMsg, false);

      const secondWrapper = controller.getCall('call-1');
      expect(secondWrapper).not.toBe(firstWrapper);
      expect(secondWrapper?.currentState).toBe(TelnyxCallState.RINGING);
      expect(controller.currentCalls).toHaveLength(1);
      expect(controller.currentActiveCall?.currentState).toBe(TelnyxCallState.RINGING);
      expect(CallKit.reportIncomingCall).toHaveBeenCalledTimes(1);
      expect(CallKit.reportCallEnded).not.toHaveBeenCalled();
      expect(coordinator.callMap.get('call-1')).toBe(second);
    });

    it('routes a CallKit answer action to the replacement signaling call', async () => {
      const controller = createController();

      const first = telnyxCallMock('call-1');
      (controller as any)._handleIncomingCall(first, inviteMsg, false);
      first.emit('telnyx.call.state', first, 'dropped');

      const second = telnyxCallMock('call-1');
      (controller as any)._handleIncomingCall(second, inviteMsg, false);
      const answer = jest.fn().mockResolvedValue(undefined);
      second.answer = answer;
      second.state = 'ringing';
      second.direction = 'inbound';

      expect(coordinator.callMap.get('call-1')).toBe(second);

      await callKitCoordinator.handleCallKitAnswer('CALL-1');

      expect(answer).toHaveBeenCalledTimes(1);
      expect(controller.currentCalls).toHaveLength(1);
      expect(coordinator.callMap.get('call-1')).toBe(second);
    });

    it('does not resurrect a call that already moved past ringing', () => {
      const controller = createController();

      const first = telnyxCallMock('call-1');
      (controller as any)._handleIncomingCall(first, inviteMsg, false);
      const firstWrapper = controller.getCall('call-1');

      first.emit('telnyx.call.state', first, 'connecting');
      expect(firstWrapper?.currentState).toBe(TelnyxCallState.CONNECTING);

      const second = telnyxCallMock('call-1');
      (controller as any)._handleIncomingCall(second, inviteMsg, false);

      expect(controller.getCall('call-1')).toBe(firstWrapper);
      expect(firstWrapper?.currentState).toBe(TelnyxCallState.CONNECTING);
      expect(controller.currentCalls).toHaveLength(1);
    });
  });
});
