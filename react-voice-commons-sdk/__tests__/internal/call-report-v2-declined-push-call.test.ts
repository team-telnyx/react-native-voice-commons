/**
 * A Decline tapped on the Android notification resolves the call natively: the
 * push-lease design clears the retained push flow before JS runs, so no JS call
 * exists to carry the Call Report V2 record. When the app later observes the
 * pending call action, the declined push call must close with the same
 * call-scoped records the attached call used to emit (call_started, and a
 * call_ended classified rejected / USER_BUSY / answered false), exactly once.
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

const voicePnBridge = {
  getPendingCallAction: jest.fn(),
  clearPendingCallAction: jest.fn().mockResolvedValue(true),
  getPendingPushAction: jest.fn().mockResolvedValue({ action: null, metadata: null }),
  addCallActionListener: jest.fn(() => ({ remove: jest.fn() })),
  removeCallActionListener: jest.fn(),
};

jest.mock('react-native', () => ({
  Platform: { OS: 'android', select: jest.fn((obj) => obj.android) },
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn(
      (_event: string, listener: (nextAppState: string) => Promise<void>) => {
        mockAppStateListener = listener;
        return { remove: jest.fn() };
      }
    ),
  },
  NativeModules: { VoicePnBridge: voicePnBridge },
}));

jest.mock('../../src/context/TelnyxVoiceContext', () => ({ TelnyxVoiceProvider: jest.fn() }));

jest.mock('../../src/callkit/callkit-coordinator', () => ({
  callKitCoordinator: {
    getIsCallFromPush: jest.fn(() => false),
    setVoipClient: jest.fn(),
    hasProcessingCalls: jest.fn(() => false),
  },
}));

jest.mock('../../src/telnyx-voip-client', () => ({
  TelnyxVoipClient: jest.fn(),
  createBackgroundTelnyxVoipClient: jest.fn(),
}));

import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { BehaviorSubject } from 'rxjs';
import { TelnyxConnectionState } from '../../src/models/connection-state';
import { CallReportV2Telemetry } from '../../src/internal/call-report-v2';
import { TelnyxVoiceApp } from '../../src/telnyx-voice-app';

const START = 1_700_000_000_000;
const CALL_ID = '2f3a9840-2da2-4e75-b748-31e25a62f14d';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const createVoipClient = (options: { currentCalls?: unknown[] } = {}) => {
  const connectionState$ = new BehaviorSubject(TelnyxConnectionState.DISCONNECTED);
  const currentCalls = options.currentCalls ?? [];
  return {
    connectionState$,
    calls$: new BehaviorSubject(currentCalls),
    get currentConnectionState() {
      return connectionState$.value;
    },
    currentCalls,
    currentActiveCall: null,
    options: { enableAppStateManagement: true },
    logout: jest.fn().mockResolvedValue(undefined),
    loginFromStoredConfig: jest.fn().mockResolvedValue(true),
    callReportV2: new CallReportV2Telemetry(),
  };
};

const render = (voipClient: ReturnType<typeof createVoipClient>) => {
  mockHookIndex = 0;
  (TelnyxVoiceApp as any)({ voipClient, children: null });
};

describe('declined push call report', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(START);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockRefs.length = 0;
    mockEffectCleanups.length = 0;
    mockAppStateListener = undefined;
    voicePnBridge.getPendingCallAction.mockReset();
    voicePnBridge.clearPendingCallAction.mockClear().mockResolvedValue(true);
    voicePnBridge.getPendingPushAction
      .mockClear()
      .mockResolvedValue({ action: null, metadata: null });
    voicePnBridge.addCallActionListener.mockClear();
  });

  afterEach(() => {
    mockEffectCleanups.forEach((cleanup) => cleanup());
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reports the declined push call once the session starts', async () => {
    voicePnBridge.getPendingCallAction.mockResolvedValue({
      action: 'reject',
      callId: CALL_ID,
      timestamp: START,
    });
    const voipClient = createVoipClient();
    render(voipClient);

    // The app opens from the notification action: the decline is observed
    // before any reporting owner exists, and the stored action is consumed.
    await jest.advanceTimersByTimeAsync(200);
    expect(voicePnBridge.clearPendingCallAction).toHaveBeenCalledTimes(1);

    const telemetry = voipClient.callReportV2;
    await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: 'inst-1',
    });
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.beginCall).toHaveBeenCalledWith(CALL_ID);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledWith({
      callHandle: 'mock-call-handle',
      reason: 'rejected',
      lastState: 'ringing',
      answered: false,
      durationMs: 0,
      cause: 'USER_BUSY',
      causeCode: 17,
    });
    const startedBatch = owner.submit.mock.calls
      .map((call: any[]) => call[0])
      .flat()
      .filter((fact: any) => fact.kind === 'callStarted');
    expect(startedBatch).toHaveLength(1);
    expect(startedBatch[0].direction).toBe('inbound');
  });

  it('never reports the same declined push call twice', async () => {
    voicePnBridge.getPendingCallAction.mockResolvedValue({
      action: 'reject',
      callId: CALL_ID,
      timestamp: START,
    });
    const voipClient = createVoipClient();
    render(voipClient);
    await jest.advanceTimersByTimeAsync(200);

    const telemetry = voipClient.callReportV2;
    await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: 'inst-1',
    });
    await telemetry.replayPendingPushReceipts();
    // A second pass (the next app resume) no longer sees the consumed action.
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const ended = owner.reportCallEndedWithCause.mock.calls.filter(
      (call: any[]) => call[0].callHandle === 'mock-call-handle'
    );
    expect(ended).toHaveLength(1);
  });

  it('keeps the real records of a live call and never adds a declined record', async () => {
    voicePnBridge.getPendingCallAction.mockResolvedValue({
      action: 'reject',
      callId: CALL_ID,
      timestamp: START,
    });
    const liveCall = { callId: CALL_ID, currentState: 'active' };
    const voipClient = createVoipClient({ currentCalls: [liveCall] });
    render(voipClient);
    await jest.advanceTimersByTimeAsync(200);

    expect(voicePnBridge.clearPendingCallAction).toHaveBeenCalledTimes(1);
    const telemetry = voipClient.callReportV2;
    await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: 'inst-1',
    });
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.beginCall).not.toHaveBeenCalled();
    expect(owner.reportCallEndedWithCause).not.toHaveBeenCalled();
  });

  it('ignores a decline action stored longer than the push-flow window', async () => {
    voicePnBridge.getPendingCallAction.mockResolvedValue({
      action: 'reject',
      callId: CALL_ID,
      timestamp: START - 11 * 60 * 1000,
    });
    const voipClient = createVoipClient();
    render(voipClient);
    await jest.advanceTimersByTimeAsync(200);

    expect(voicePnBridge.clearPendingCallAction).toHaveBeenCalledTimes(1);
    const telemetry = voipClient.callReportV2;
    await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: 'inst-1',
    });
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.beginCall).not.toHaveBeenCalled();
    expect(owner.reportCallEndedWithCause).not.toHaveBeenCalled();
  });

  it('reports immediately when a reporting owner already exists', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: 'inst-1',
    });

    await telemetry.noteDeclinedPushCall(CALL_ID);

    const owner = lastOwner();
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledWith({
      callHandle: 'mock-call-handle',
      reason: 'rejected',
      lastState: 'ringing',
      answered: false,
      durationMs: 0,
      cause: 'USER_BUSY',
      causeCode: 17,
    });
  });
});
