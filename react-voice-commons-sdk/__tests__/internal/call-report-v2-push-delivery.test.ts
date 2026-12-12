import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import {
  CallReportV2Telemetry,
  loadOrCreateSdkInstanceId,
} from '../../src/internal/call-report-v2';

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const lastOwner = (): {
  reportPushNotificationReceived: jest.Mock;
} & Record<string, any> => {
  return (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;
};

const ownerFromSession = async (): Promise<{
  telemetry: CallReportV2Telemetry;
  owner: { reportPushNotificationReceived: jest.Mock };
}> => {
  const telemetry = new CallReportV2Telemetry();
  await telemetry.session({
    signalingHost: 'wss://rtc.telnyx.com',
    loginType: 'token',
    sdkInstanceId: await loadOrCreateSdkInstanceId(),
  });
  return { telemetry, owner: lastOwner() };
};

const payloadOf = (callId?: string): Record<string, any> | null =>
  callId ? { call_id: callId } : null;

describe('Call Report V2 push delivery correlation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps one push id across every observation of one delivery', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await telemetry.noteDelivered({
      metadata: payloadOf('call-1'),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId: 'push-incoming-1',
    });
    await telemetry.noteProcessingStarted(payloadOf('call-1'));
    await telemetry.noteAttachmentStarted(payloadOf('call-1'));

    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.push.pushId).toBe('push-incoming-1');
    const processingStarted =
      lastOwner().reportPushNotificationProcessingStarted.mock.calls.at(-1)![0];
    const attachment = lastOwner().reportPushAttachmentStarted.mock.calls.at(-1)![0];
    expect(processingStarted.push.pushId).toBe('push-incoming-1');
    expect(attachment.push.pushId).toBe('push-incoming-1');
  });

  it('mints one id for a delivery the native side never correlated, then reuses it', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await telemetry.noteDelivered({
      metadata: payloadOf('call-2'),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
    });
    const minted = owner.reportPushNotificationReceived.mock.calls.at(-1)![0].push.pushId;
    expect(minted).toBeTruthy();

    await telemetry.noteProcessingStarted(payloadOf('call-2'));
    const processingStarted =
      lastOwner().reportPushNotificationProcessingStarted.mock.calls.at(-1)![0];
    expect(processingStarted.push.pushId).toBe(minted);
  });

  it('keeps the cleanup delivery own push id instead of adopting the incoming id', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await telemetry.noteDelivered({
      metadata: payloadOf('call-3'),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId: 'push-incoming-3',
      messageKind: 'incoming_call',
    });
    await telemetry.noteDelivered({
      metadata: payloadOf('call-3'),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600100000,
      pushId: 'push-cleanup-3',
      messageKind: 'missed_call',
    });

    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(2);
    const incoming = owner.reportPushNotificationReceived.mock.calls[0][0];
    const cleanup = owner.reportPushNotificationReceived.mock.calls[1][0];
    expect(incoming.push.pushId).toBe('push-incoming-3');
    expect(incoming.push.messageKind).toBe('incoming_call');
    expect(cleanup.push.pushId).toBe('push-cleanup-3');
    expect(cleanup.push.messageKind).toBe('missed_call');
  });

  it('reports the delivery once when the same delivery is observed twice', async () => {
    const { telemetry, owner } = await ownerFromSession();

    const input = {
      metadata: payloadOf('call-4'),
      source: 'fcm_callback' as const,
      provider: 'fcm' as const,
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId: 'push-incoming-4',
    };
    await telemetry.noteDelivered(input);
    await telemetry.noteDelivered(input);
    await flushMicrotasks();

    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(1);
  });
});

describe('Cleanup delivery extra correlation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const ownerWithResolver = async (
    incomingPushIdForCall: (callId: string) => Promise<string | null>
  ): Promise<{ telemetry: CallReportV2Telemetry; owner: Record<string, any> }> => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({ incomingPushIdResolver: incomingPushIdForCall });
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });
    return {
      telemetry,
      owner: (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value,
    };
  };

  it('carries extra.incoming_push_id on every observation of a missed_call delivery', async () => {
    const { telemetry, owner } = await ownerWithResolver(async () => 'push-incoming-1');

    await telemetry.noteDelivered({
      metadata: { call_id: 'call-1' },
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600100000,
      pushId: 'push-cleanup-1',
      messageKind: 'missed_call',
    });
    await telemetry.noteCallAction({
      action: 'end',
      observationSource: 'host_ui',
      callId: 'call-1',
    });

    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.push.pushId).toBe('push-cleanup-1');
    expect(received.extra).toEqual({ incoming_push_id: 'push-incoming-1' });
    const action = owner.reportCallAction.mock.calls.at(-1)![0];
    expect(action.push.pushId).toBe('push-cleanup-1');
    expect(action.extra).toEqual({ incoming_push_id: 'push-incoming-1' });
  });

  it('omits the key when no mapping is known and merges into an existing extra', async () => {
    const { telemetry, owner } = await ownerWithResolver(async () => null);

    await telemetry.noteDelivered({
      metadata: { call_id: 'call-x' },
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600100000,
      pushId: 'push-cleanup-x',
      messageKind: 'missed_call',
    });

    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.extra).toBeUndefined();
  });

  it('omits the key when the observation belongs to the incoming delivery itself', async () => {
    const { telemetry, owner } = await ownerWithResolver(async () => 'push-incoming-2');

    await telemetry.noteDelivered({
      metadata: { call_id: 'call-2' },
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId: 'push-incoming-2',
      messageKind: 'incoming_call',
    });

    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.push.pushId).toBe('push-incoming-2');
    expect(received.extra).toBeUndefined();
  });

  it('keeps existing extra keys when merging the incoming push id', async () => {
    const { telemetry, owner } = await ownerWithResolver(async () => 'push-incoming-3');

    await telemetry.noteDelivered({
      metadata: { call_id: 'call-3' },
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600100000,
      pushId: 'push-cleanup-3',
      messageKind: 'answered_elsewhere',
    });

    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.push.messageKind).toBe('answered_elsewhere');
    expect(received.extra).toEqual({ incoming_push_id: 'push-incoming-3' });
  });
});
