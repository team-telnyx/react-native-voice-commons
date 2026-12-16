import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { CallReportV2Telemetry } from '../../src/internal/call-report-v2';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const removalObservations = (owner: Record<string, any>): any[] =>
  owner.reportCallNotification.mock.calls
    .map((call: any[]) => call[0])
    .filter((observation: any) => observation.stage === 'removal_requested');

const session = async (telemetry: CallReportV2Telemetry): Promise<void> => {
  await telemetry.session({
    signalingHost: 'wss://rtc.telnyx.com',
    loginType: 'token',
    sdkInstanceId: 'inst-1',
  });
};

const receipt = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  push_id: 'push-1',
  call_id: 'call-1',
  message_kind: 'incoming_call',
  channel: 'fcm_data',
  provider: 'fcm',
  received_at_ms: 1733600000000,
  ...overrides,
});

describe('pending push receipt replay edge cases', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('never takes receipts before a reporting owner exists', async () => {
    const telemetry = new CallReportV2Telemetry();
    const receiptsTaker = jest.fn().mockResolvedValue([receipt()] as any);
    telemetry.setPushCorrelationSources({ receiptsTaker });

    await telemetry.replayPendingPushReceipts();

    expect(receiptsTaker).not.toHaveBeenCalled();
    expect(TelnyxSDK.CallReportV2Client).not.toHaveBeenCalled();
  });

  it('survives a receipts taker that rejects and still replays call cleanups', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: jest.fn().mockRejectedValue(new Error('store locked')),
      cleanupsTaker: jest.fn().mockResolvedValue([
        {
          push_id: 'push-cleanup-1',
          call_id: 'call-cleanup-1',
          message_kind: 'missed_call',
          removed_at_ms: 1733600100000,
        },
      ] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.reportPushNotificationReceived).not.toHaveBeenCalled();
    expect(removalObservations(owner)).toHaveLength(1);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });

  it('skips receipts without a usable push id and tolerates a non-string call id', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: jest
        .fn()
        .mockResolvedValue([
          receipt({ push_id: undefined }),
          receipt({ push_id: 42 as unknown as string }),
          receipt({ call_id: 99 as unknown as string, push_id: 'push-3' }),
        ] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.map((call: any[]) => call[0]);
    expect(received).toHaveLength(1);
    expect(received[0].push.pushId).toBe('push-3');
    expect(received[0].push.callId).toBeUndefined();
  });

  it('normalizes unknown message kinds, providers and channels of receipts', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: jest
        .fn()
        .mockResolvedValue([
          receipt({ message_kind: 'who_knows', provider: 'carrier_pigeon', channel: '' }),
        ] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.push.messageKind).toBe('incoming_call');
    expect(received.push.provider).toBe('fcm');
    expect(received.observationSource).toBe('fcm_callback');
    expect(received.push.channel).toBe('fcm_data');
    expect(owner.reportCallNotification).toHaveBeenCalled();
  });

  it('maps apns receipts to the os callback source and the apns channel default', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: jest
        .fn()
        .mockResolvedValue([
          receipt({ provider: 'apns', channel: '', message_kind: 'missed_call' }),
        ] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.observationSource).toBe('os_callback');
    expect(received.push.channel).toBe('apns_voip');
    expect(received.push.provider).toBe('apns');
  });

  it('omits the timestamp when a receipt has no numeric callback time', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: jest.fn().mockResolvedValue([receipt({ received_at_ms: undefined })] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.timestamp).toBeUndefined();
  });
});

describe('pending call cleanup replay edge cases', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const cleanup = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    push_id: 'push-cleanup-1',
    call_id: 'call-1',
    message_kind: 'missed_call',
    removed_at_ms: 1733600100000,
    ...overrides,
  });

  it('reports nothing when the cleanups taker rejects', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: jest.fn().mockRejectedValue(new Error('store locked')),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(removalObservations(owner)).toHaveLength(0);
    expect(owner.reportCallEndedWithCause).not.toHaveBeenCalled();
    expect(owner.beginCall).not.toHaveBeenCalled();
  });

  it('omits the removal timestamp when a cleanup has no removal time', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: jest.fn().mockResolvedValue([cleanup({ removed_at_ms: undefined })] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const removal = removalObservations(owner);
    expect(removal).toHaveLength(1);
    expect(removal[0].timestamp).toBeUndefined();
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });

  it('reports a cleanup whose push id is not a string without a push correlation', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: jest
        .fn()
        .mockResolvedValue([cleanup({ push_id: 7 as unknown as string })] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    const removal = removalObservations(owner);
    expect(removal).toHaveLength(1);
    expect(removal[0].push).toBeUndefined();
    expect(removal[0].extra).toBeUndefined();
  });

  it('replays cleanups without a receipts taker', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      cleanupsTaker: jest.fn().mockResolvedValue([cleanup()] as any),
    });
    await session(telemetry);

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.reportPushNotificationReceived).not.toHaveBeenCalled();
    expect(removalObservations(owner)).toHaveLength(1);
    expect(owner.reportCallEndedWithCause).toHaveBeenCalledTimes(1);
  });
});
