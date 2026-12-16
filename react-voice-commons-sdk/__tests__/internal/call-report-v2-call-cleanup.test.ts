import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { CallReportV2Telemetry } from '../../src/internal/call-report-v2';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const removalObservations = (owner: Record<string, any>): any[] =>
  owner.reportCallNotification.mock.calls
    .map((call: any[]) => call[0])
    .filter((observation: any) => observation.stage === 'removal_requested');

const cleanup = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  push_id: 'push-cleanup-1',
  call_id: 'call-1',
  message_kind: 'missed_call',
  removed_at_ms: 1733600100000,
  ...overrides,
});

const session = async (telemetry: CallReportV2Telemetry): Promise<void> => {
  await telemetry.session({
    signalingHost: 'wss://rtc.telnyx.com',
    loginType: 'token',
    sdkInstanceId: 'inst-1',
  });
};

describe('Missed / answered-elsewhere call cleanup replay', () => {
  let callReportV2Client: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    callReportV2Client = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('replays one removal and one call_ended remote_hangup for a missed call', async () => {
    const telemetry = new CallReportV2Telemetry();
    let takes = 0;
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => {
        takes += 1;
        return takes === 1 ? ([cleanup()] as any) : [];
      },
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const removal = removalObservations(owner);
    expect(removal).toHaveLength(1);
    expect(removal[0]).toMatchObject({
      stage: 'removal_requested',
      observationSource: 'notification_api',
      surface: 'ios_callkit',
      uiOwner: 'system_callkit',
      reason: 'call_missed',
    });
    expect(removal[0].push).toMatchObject({
      pushId: 'push-cleanup-1',
      messageKind: 'missed_call',
      provider: 'fcm',
    });
    expect(removal[0].timestamp).toBe(new Date(1733600100000).toISOString());

    const ended = owner.reportCallEndedWithCause.mock.calls.map((call: any[]) => call[0]);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      reason: 'remote_hangup',
      lastState: 'ringing',
      answered: false,
      durationMs: 0,
      cause: 'ORIGINATOR_CANCEL',
      causeCode: 487,
      sipCode: 487,
      sipReason: 'Request Terminated',
    });
    expect(owner.beginCall).toHaveBeenCalledWith('call-1');
  });

  it('carries the incoming push id in the removal extra when it is known', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
      incomingPushIdResolver: async (callId: string) =>
        callId === 'call-1' ? 'push-incoming-1' : null,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const removal = owner.reportCallNotification.mock.calls
      .map((call: any[]) => call[0])
      .filter((observation: any) => observation.stage === 'removal_requested');
    expect(removal[0].extra).toEqual({ incoming_push_id: 'push-incoming-1' });
  });

  it('classifies an answered-elsewhere cleanup with its own cause fields', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () =>
        [cleanup({ message_kind: 'answered_elsewhere', push_id: 'push-cleanup-2' })] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const removal = owner.reportCallNotification.mock.calls
      .map((call: any[]) => call[0])
      .filter((observation: any) => observation.stage === 'removal_requested');
    expect(removal[0].reason).toBe('answered_elsewhere');

    const ended = owner.reportCallEndedWithCause.mock.calls.map((call: any[]) => call[0]);
    expect(ended[0]).toMatchObject({
      reason: 'remote_hangup',
      cause: 'CALL_ANSWERED_ELSEWHERE',
      causeCode: 487,
      sipCode: 487,
      sipReason: 'Answered Elsewhere',
    });
  });

  it('replays the cleanup exactly once across two starts', async () => {
    const telemetry = new CallReportV2Telemetry();
    let takes = 0;
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => {
        takes += 1;
        return takes === 1 ? ([cleanup()] as any) : [];
      },
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
    expect(removalObservations(owner)).toHaveLength(1);
  });

  it('correlates the cleanup with its delivery when both the receipt and the cleanup persist', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: async () =>
        [
          {
            push_id: 'push-cleanup-1',
            call_id: 'call-1',
            message_kind: 'missed_call',
            channel: 'fcm_data',
            provider: 'fcm',
            received_at_ms: 1733600090000,
          },
        ] as any,
      cleanupsTaker: async () => [cleanup()] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.filter(
      (call: any[]) => call[0].push?.pushId === 'push-cleanup-1'
    );
    expect(received).toHaveLength(1);
    const removal = owner.reportCallNotification.mock.calls
      .map((call: any[]) => call[0])
      .filter((observation: any) => observation.stage === 'removal_requested');
    expect(removal[0].push.pushId).toBe('push-cleanup-1');
  });

  it('reports a cleanup without a push id without inventing a correlation', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup({ push_id: undefined })] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const removal = owner.reportCallNotification.mock.calls
      .map((call: any[]) => call[0])
      .filter((observation: any) => observation.stage === 'removal_requested');
    expect(removal[0].push).toBeUndefined();
    expect(removal[0].extra).toBeUndefined();

    const ended = owner.reportCallEndedWithCause.mock.calls.map((call: any[]) => call[0]);
    expect(ended).toHaveLength(1);
    expect(ended[0].reason).toBe('remote_hangup');
  });

  it('skips cleanup records without a call id or a known message kind', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () =>
        [cleanup({ call_id: undefined }), cleanup({ message_kind: 'incoming_call' })] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(removalObservations(owner)).toHaveLength(0);
    expect(owner.reportCallEndedWithCause).not.toHaveBeenCalled();
    expect(owner.beginCall).not.toHaveBeenCalled();
  });
});

describe('Inbound direction for push-only calls', () => {
  const missedReceipt = (): Record<string, unknown> => ({
    push_id: 'push-cleanup-1',
    call_id: 'call-1',
    message_kind: 'missed_call',
    channel: 'fcm_data',
    provider: 'fcm',
    received_at_ms: 1733600090000,
  });

  const startSubmissions = (owner: Record<string, any>): any[][] =>
    owner.submit.mock.calls
      .map((call: any[]) => call[0])
      .filter((facts: any[]) => facts.some((fact: any) => fact.kind === 'callStarted'));

  const startFacts = (owner: Record<string, any>): any[] | undefined => startSubmissions(owner)[0];

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('emits the inbound call_started and call_state new before the removal and end records', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: async () => [missedReceipt()] as any,
      cleanupsTaker: async () => [cleanup()] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const submissions = startSubmissions(owner);
    expect(submissions).toHaveLength(1);
    const [started, state] = submissions[0];
    expect(started).toMatchObject({
      kind: 'callStarted',
      callHandle: 'mock-call-handle',
      direction: 'inbound',
      trickleIce: false,
      forceRelay: false,
      isReattach: false,
      audioEnabled: true,
      videoEnabled: false,
      iceServersCount: 0,
      customIceServers: false,
      timestamp: new Date(1733600090000).toISOString(),
    });
    expect(state).toMatchObject({
      kind: 'callState',
      callHandle: 'mock-call-handle',
      state: 'new',
      timestamp: new Date(1733600090000).toISOString(),
    });

    const removalIndex = owner.reportCallNotification.mock.calls.findIndex(
      (call: any[]) => call[0].stage === 'removal_requested'
    );
    expect(removalIndex).toBeGreaterThan(-1);
    expect(owner.submit.mock.invocationCallOrder[0]).toBeLessThan(
      owner.reportCallNotification.mock.invocationCallOrder[removalIndex]
    );
    expect(owner.reportCallNotification.mock.invocationCallOrder[removalIndex]).toBeLessThan(
      owner.reportCallEndedWithCause.mock.invocationCallOrder[0]
    );

    const ended = owner.reportCallEndedWithCause.mock.calls.map((call: any[]) => call[0]);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      reason: 'remote_hangup',
      lastState: 'ringing',
      answered: false,
      durationMs: 0,
      cause: 'ORIGINATOR_CANCEL',
      causeCode: 487,
      sipCode: 487,
      sipReason: 'Request Terminated',
    });
  });

  it('emits the same inbound start records for an answered-elsewhere call', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: async () =>
        [{ ...missedReceipt(), message_kind: 'answered_elsewhere' }] as any,
      cleanupsTaker: async () => [cleanup({ message_kind: 'answered_elsewhere' })] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const submissions = startSubmissions(owner);
    expect(submissions).toHaveLength(1);
    const [started, state] = submissions[0];
    expect(started).toMatchObject({
      kind: 'callStarted',
      direction: 'inbound',
      timestamp: new Date(1733600090000).toISOString(),
    });
    expect(state).toMatchObject({ kind: 'callState', state: 'new' });

    const ended = owner.reportCallEndedWithCause.mock.calls.map((call: any[]) => call[0]);
    expect(ended[0]).toMatchObject({ cause: 'CALL_ANSWERED_ELSEWHERE' });
  });

  it('emits the start records without an invented timestamp when no receipt arrival is known', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup({ push_id: undefined })] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const facts = startFacts(owner);
    expect(facts).toHaveLength(2);
    expect(facts![0]).toMatchObject({ kind: 'callStarted', direction: 'inbound' });
    expect(facts![0].timestamp).toBeUndefined();
    expect(facts![1]).toMatchObject({ kind: 'callState', state: 'new' });
    expect(facts![1].timestamp).toBeUndefined();
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });

  it('skips the call_started when the durable store already marked the call started', async () => {
    const telemetry = new CallReportV2Telemetry();
    const checker = jest.fn().mockResolvedValue(true);
    const marker = jest.fn().mockResolvedValue(true);
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
      callStartedChecker: checker,
      callStartedMarker: marker,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(checker).toHaveBeenCalledWith('call-1');
    expect(startSubmissions(owner)).toHaveLength(0);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
    expect(removalObservations(owner)).toHaveLength(1);
    expect(marker).not.toHaveBeenCalled();
  });

  it('skips the call_started when a real call already began in this launch', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
    });
    await session(telemetry);
    await telemetry.noteCallStarted('call-1');

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(startSubmissions(owner)).toHaveLength(0);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });

  it('never duplicates call_started across two replays of the same records', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(startSubmissions(owner)).toHaveLength(1);
  });

  it('marks the durable store once the start records are submitted', async () => {
    const telemetry = new CallReportV2Telemetry();
    const marker = jest.fn().mockResolvedValue(true);
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
      callStartedMarker: marker,
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(startSubmissions(owner)).toHaveLength(1);
    expect(marker).toHaveBeenCalledWith('call-1');
  });

  it('treats a failed checker as unknown and still emits the start records', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
      callStartedChecker: jest.fn().mockRejectedValue(new Error('bridge down')),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(startSubmissions(owner)).toHaveLength(1);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });

  it('notes a real call start through the durable marker', async () => {
    const telemetry = new CallReportV2Telemetry();
    const marker = jest.fn().mockResolvedValue(true);
    telemetry.setPushCorrelationSources({
      callStartedMarker: marker,
    });

    await telemetry.noteCallStarted('call-1');

    expect(marker).toHaveBeenCalledWith('call-1');
    // A later cleanup replay for the same call skips its own call_started.
    telemetry.setPushCorrelationSources({
      cleanupsTaker: async () => [cleanup()] as any,
    });
    await session(telemetry);
    await telemetry.replayPendingPushReceipts();
    const owner = lastOwner();
    expect(startSubmissions(owner)).toHaveLength(0);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });
});
