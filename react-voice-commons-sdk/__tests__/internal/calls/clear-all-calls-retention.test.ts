import { CallStateController } from '../../../src/internal/calls/call-state-controller';
import { TelnyxCallState } from '../../../src/models/call-state';

/**
 * Reproduction for VSDK-1423: an incoming call in RINGING (or CONNECTING)
 * state must NOT be torn down when the socket drops in the background.
 *
 * Flow being exercised:
 *   network change -> socket drop -> SessionManager.disconnect() ->
 *   _onDisconnect() -> CallStateController.clearAllCalls()
 *
 * On the base commit clearAllCalls() disposes every tracked call — including
 * those in non-terminal states — so the RETTACH/INVITE re-delivery on reconnect
 * finds no matching call and CallKit surfaces a permanent DROPPED state. The
 * fix preserves non-terminal calls so reattach recovery can resume them.
 *
 * No CallKit / voice-pn mocks are needed here because, under the react-native
 * mock, `callKitCoordinator.isAvailable()` is false (NativeModules === {}),
 * which is exactly the path exercised by the sibling call-state-controller tests.
 */
describe('CallStateController.clearAllCalls — non-terminal call retention (VSDK-1423)', () => {
  const createController = (newCall: jest.Mock) => {
    const sessionManager = {
      telnyxClient: { newCall },
      useTrickleIce: true,
    } as any;
    return new CallStateController(sessionManager);
  };

  const mockTelnyxCall = (callId: string) => ({
    callId,
    on: jest.fn(),
    off: jest.fn(),
  });

  it('preserves a RINGING call instead of disposing it on disconnect', async () => {
    const newCall = jest.fn().mockResolvedValue(mockTelnyxCall('incoming-ringing'));
    const controller = createController(newCall);

    const call = await controller.newCall('15551234567');
    expect(call.currentState).toBe(TelnyxCallState.RINGING);

    const disposeSpy = jest.spyOn(call, 'dispose');
    controller.clearAllCalls();

    // The call is non-terminal: a background socket drop must not tear it down
    // so the INVITE re-delivery / reattach can recover it instead of leaving
    // CallKit stuck on a permanent DROPPED state.
    expect(controller.getCall(call.callId)).toBe(call);
    expect(controller.currentCalls).toEqual([call]);
    expect(controller.currentActiveCall).toBe(call);
    expect(disposeSpy).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('preserves a CONNECTING call across disconnect for reattach recovery', async () => {
    const newCall = jest.fn().mockResolvedValue(mockTelnyxCall('push-connecting'));
    const controller = createController(newCall);

    const call = await controller.newCall('15551234567');
    controller.setCallConnecting(call.callId);
    expect(call.currentState).toBe(TelnyxCallState.CONNECTING);

    const disposeSpy = jest.spyOn(call, 'dispose');
    controller.clearAllCalls();

    expect(controller.getCall(call.callId)).toBe(call);
    expect(controller.currentCalls).toEqual([call]);
    expect(disposeSpy).not.toHaveBeenCalled();

    controller.dispose();
  });
});
