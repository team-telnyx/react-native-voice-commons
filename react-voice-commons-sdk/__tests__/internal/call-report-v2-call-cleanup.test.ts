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
