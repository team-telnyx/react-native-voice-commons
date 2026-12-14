/**
 * TelnyxVoiceApp keeps a dropped call the SDK may still reattach (#176), and re-checks that
 * decision when the reattach window closes: the SDK's own attempt can fail silently inside the
 * window, and AppState handlers only run again on the next transition.
 */
let mockHookIndex = 0;
const mockRefs: Array<{ current: unknown }> = [];
const mockEffectCleanups: Array<() => void> = [];
let mockAppStateListener: ((nextAppState: string) => Promise<void>) | undefined;

jest.mock('react', () => ({
  __esModule: true,
  default: {},
  useState: jest.fn((initialValue: unknown) => [initialValue, jest.fn()]),
  useCallback: jest.fn((callback: unknown) => callback),
  useRef: jest.fn((initialValue: unknown) => {
    const ref = mockRefs[mockHookIndex] ?? { current: initialValue };
    mockRefs[mockHookIndex] = ref;
    mockHookIndex += 1;
    return ref;
  }),
  useEffect: jest.fn((effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (typeof cleanup === 'function') {
      mockEffectCleanups.push(cleanup);
    }
  }),
}));

jest.mock('react/jsx-runtime', () => ({ jsx: jest.fn(), jsxs: jest.fn() }));

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  NativeModules: {},
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn(
      (_event: string, listener: (nextAppState: string) => Promise<void>) => {
        mockAppStateListener = listener;
        return { remove: jest.fn() };
      }
    ),
  },
}));

jest.mock('../src/context/TelnyxVoiceContext', () => ({ TelnyxVoiceProvider: jest.fn() }));

jest.mock('../src/callkit/callkit-coordinator', () => ({
  callKitCoordinator: {
    getIsCallFromPush: jest.fn(() => false),
    setVoipClient: jest.fn(),
    hasProcessingCalls: jest.fn(() => false),
  },
}));

jest.mock('../src/telnyx-voip-client', () => ({
  TelnyxVoipClient: jest.fn(),
  createBackgroundTelnyxVoipClient: jest.fn(),
}));

import { BehaviorSubject } from 'rxjs';
import { Call } from '../src/models/call';
import { TelnyxCallState } from '../src/models/call-state';
import { TelnyxConnectionState } from '../src/models/connection-state';
import { DROPPED_CALL_REATTACH_WINDOW_MS } from '../src/internal/calls/dropped-call-recovery';
import { TelnyxVoiceApp } from '../src/telnyx-voice-app';

const START = 1_700_000_000_000;

const createDroppedCall = () => {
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
  const setState = (state: string) => emitState?.(telnyxCall, state);
  setState('dropped');
  expect(call.currentState).toBe(TelnyxCallState.DROPPED);
  return { call, setState };
};

const createVoipClient = (calls: Call[], connectionState: TelnyxConnectionState) => {
  const connectionState$ = new BehaviorSubject(connectionState);
  return {
    connectionState$,
    calls$: new BehaviorSubject(calls),
    get currentConnectionState() {
      return connectionState$.value;
    },
    currentCalls: calls,
    currentActiveCall: null,
    options: { enableAppStateManagement: true },
    logout: jest.fn().mockResolvedValue(undefined),
    loginFromStoredConfig: jest.fn().mockResolvedValue(true),
  };
};

const render = (voipClient: ReturnType<typeof createVoipClient>) => {
  mockHookIndex = 0;
  (TelnyxVoiceApp as any)({ voipClient, children: null });
};

const transition = async (nextAppState: string) => {
  if (!mockAppStateListener) {
    throw new Error('AppState listener was not registered');
  }
  await mockAppStateListener(nextAppState);
};

describe('TelnyxVoiceApp dropped call recovery', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(START);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    mockRefs.length = 0;
    mockEffectCleanups.length = 0;
    mockAppStateListener = undefined;
  });

  afterEach(() => {
    mockEffectCleanups.forEach((cleanup) => cleanup());
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps the socket in the background while the dropped call can be reattached', async () => {
    const { call } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.ERROR);
    render(voipClient);

    await transition('inactive');

    expect(voipClient.logout).not.toHaveBeenCalled();
  });

  it('disconnects once the window closes if the app stayed in the background', async () => {
    const { call } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.CONNECTED);
    render(voipClient);

    await transition('inactive');
    // iOS passes through inactive on the way to background; that must keep the re-check.
    await transition('background');
    await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS - 1000);
    expect(voipClient.logout).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(2000);
    expect(voipClient.logout).toHaveBeenCalledTimes(1);
  });

  it('does not disconnect at expiry when the call was reattached', async () => {
    const { call, setState } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.ERROR);
    render(voipClient);

    await transition('background');
    setState('active');
    voipClient.connectionState$.next(TelnyxConnectionState.CONNECTED);
    await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS + 1000);

    expect(voipClient.logout).not.toHaveBeenCalled();
  });

  it('defers reconnecting on resume, then reconnects if recovery failed by window expiry', async () => {
    const { call } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.ERROR);
    render(voipClient);

    await transition('background');
    await jest.advanceTimersByTimeAsync(5000);
    await transition('active');
    expect(voipClient.loginFromStoredConfig).not.toHaveBeenCalled();

    // The SDK's reconnect failed: still ERROR with the call DROPPED when the window closes.
    await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS);
    expect(voipClient.loginFromStoredConfig).toHaveBeenCalledTimes(1);
    expect(voipClient.logout).not.toHaveBeenCalled();
  });

  it('does not log in again at expiry after an explicit disconnect', async () => {
    const { call } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.ERROR);
    render(voipClient);

    await transition('background');
    await transition('active');
    voipClient.connectionState$.next(TelnyxConnectionState.DISCONNECTED);
    await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS + 1000);

    expect(voipClient.loginFromStoredConfig).not.toHaveBeenCalled();
  });

  it('cancels a pending re-check on unmount', async () => {
    const { call } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.CONNECTED);
    render(voipClient);

    await transition('background');
    mockEffectCleanups.forEach((cleanup) => cleanup());
    mockEffectCleanups.length = 0;
    await jest.advanceTimersByTimeAsync(DROPPED_CALL_REATTACH_WINDOW_MS + 1000);

    expect(voipClient.logout).not.toHaveBeenCalled();
  });

  it('reconnects on resume straight away once the window has already closed', async () => {
    const { call } = createDroppedCall();
    const voipClient = createVoipClient([call], TelnyxConnectionState.ERROR);
    render(voipClient);

    await transition('background');
    jest.setSystemTime(START + DROPPED_CALL_REATTACH_WINDOW_MS + 1);
    await transition('active');

    expect(voipClient.loginFromStoredConfig).toHaveBeenCalledTimes(1);
  });
});
