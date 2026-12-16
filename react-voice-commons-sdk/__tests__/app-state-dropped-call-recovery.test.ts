let mockHookIndex = 0;
const mockRefs: Array<{ current: unknown }> = [];
let mockAppStateListener: ((nextAppState: string) => void | Promise<void>) | undefined;
let mockEffectCleanup: (() => void) | undefined;

jest.mock('react', () => ({
  __esModule: true,
  default: {},
  useRef: jest.fn((initialValue: unknown) => {
    const ref = mockRefs[mockHookIndex] ?? { current: initialValue };
    mockRefs[mockHookIndex] = ref;
    mockHookIndex += 1;
    return ref;
  }),
  useEffect: jest.fn((effect: () => void | (() => void)) => {
    const cleanup = effect();
    mockEffectCleanup = typeof cleanup === 'function' ? cleanup : undefined;
  }),
}));

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn(
      (_event: string, listener: (nextAppState: string) => void | Promise<void>) => {
        mockAppStateListener = listener;
        return { remove: jest.fn() };
      }
    ),
  },
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(() => Promise.resolve(null)),
  },
}));

jest.mock('../src/telnyx-voip-client', () => ({
  TelnyxVoipClient: jest.fn(),
}));

import { AppState } from 'react-native';
import { Call } from '../src/models/call';
import { TelnyxCallState } from '../src/models/call-state';
import { TelnyxConnectionState } from '../src/models/connection-state';
import { useAppStateHandler } from '../src/hooks/useAppStateHandler';
import { DROPPED_CALL_REATTACH_WINDOW_MS } from '../src/internal/calls/dropped-call-recovery';

const createDroppedCall = (): Call => {
  let emitState: ((call: unknown, state: string) => void) | undefined;
  const telnyxCall = {
    callId: 'dropped-call-id',
    on: jest.fn((event: string, listener: (call: unknown, state: string) => void) => {
      if (event === 'telnyx.call.state') {
        emitState = listener;
      }
    }),
    off: jest.fn(),
  };

  const call = new Call(telnyxCall as any, telnyxCall.callId, '+15551234567', true);
  emitState?.(telnyxCall, 'dropped');

  if (call.currentState !== TelnyxCallState.DROPPED) {
    throw new Error('Failed to move the call to DROPPED');
  }

  return call;
};

const triggerBackground = async (): Promise<void> => {
  if (!mockAppStateListener) {
    throw new Error('AppState listener was not registered');
  }
  await mockAppStateListener('background');
};

const createVoipClient = (calls: Call[]) => ({
  currentConnectionState: TelnyxConnectionState.CONNECTED,
  currentCalls: calls,
  logout: jest.fn().mockResolvedValue(undefined),
});

describe('useAppStateHandler dropped call recovery', () => {
  beforeEach(() => {
    mockHookIndex = 0;
    mockRefs.length = 0;
    mockAppStateListener = undefined;
    mockEffectCleanup = undefined;
    (AppState as any).currentState = 'active';
  });

  afterEach(() => {
    mockEffectCleanup?.();
    jest.restoreAllMocks();
  });

  it('keeps the socket connected while a dropped call can still be reattached', async () => {
    const call = createDroppedCall();
    const voipClient = createVoipClient([call]);

    useAppStateHandler({ voipClient: voipClient as any });
    await triggerBackground();

    expect(voipClient.logout).not.toHaveBeenCalled();
  });

  it('disconnects once the dropped call reattach window has expired', async () => {
    const now = 1_700_000_000_000;
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    const call = createDroppedCall();
    dateNow.mockReturnValue(now + 120_000);
    const voipClient = createVoipClient([call]);

    useAppStateHandler({ voipClient: voipClient as any });
    await triggerBackground();

    expect(voipClient.logout).toHaveBeenCalledTimes(1);
  });

  describe('when the window closes while the app stays in the background', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('disconnects if the call was not reattached', async () => {
      const call = createDroppedCall();
      const voipClient = createVoipClient([call]);

      useAppStateHandler({ voipClient: voipClient as any });
      await triggerBackground();
      expect(voipClient.logout).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS + 1000);
      expect(voipClient.logout).toHaveBeenCalledTimes(1);
    });

    it('stays connected if the app returned to the foreground first', async () => {
      const call = createDroppedCall();
      const voipClient = createVoipClient([call]);

      useAppStateHandler({ voipClient: voipClient as any });
      await triggerBackground();
      await mockAppStateListener?.('active');

      await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS + 1000);
      expect(voipClient.logout).not.toHaveBeenCalled();
    });
  });
});
