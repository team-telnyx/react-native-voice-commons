import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import {
  CallReportV2Telemetry,
  loadOrCreateSdkInstanceId,
} from '../../src/internal/call-report-v2';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const owners = (): Record<string, any>[] =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results
    .map((result: any) => (result.type === 'return' ? result.value : undefined))
    .filter(Boolean);

const newSession = async (): Promise<CallReportV2Telemetry> => {
  const telemetry = new CallReportV2Telemetry();
  await telemetry.session({
    signalingHost: 'wss://rtc.telnyx.com',
    loginType: 'token',
    sdkInstanceId: await loadOrCreateSdkInstanceId(),
  });
  return telemetry;
};

const payloadOf = (callId: string): Record<string, any> => ({ call_id: callId });

describe('push attachment observations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const delivered = async (telemetry: CallReportV2Telemetry, callId: string, pushId: string) => {
    await telemetry.noteDelivered({
      metadata: payloadOf(callId),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId,
      messageKind: 'incoming_call',
    });
  };

  it('stays silent without a reporting owner', async () => {
    const telemetry = new CallReportV2Telemetry();

    await expect(telemetry.noteAttachmentStarted(payloadOf('call-a'))).resolves.toBeUndefined();
    await expect(
      telemetry.noteAttachmentResult(payloadOf('call-a'), 'succeeded')
    ).resolves.toBeUndefined();
    await expect(telemetry.noteAttachmentResolved('call-a', 'succeeded')).resolves.toBeUndefined();
    await expect(telemetry.noteAttachmentFailed('boom')).resolves.toBeUndefined();

    expect(TelnyxSDK.CallReportV2Client).not.toHaveBeenCalled();
  });

  it('supersedes an older attach attempt when a newer push takes over', async () => {
    const telemetry = await newSession();
    const owner = lastOwner();
    await delivered(telemetry, 'call-a', 'push-a');
    await delivered(telemetry, 'call-b', 'push-b');

    const firstAttempt = await telemetry.noteAttachmentStarted(payloadOf('call-a'));
    const secondAttempt = await telemetry.noteAttachmentStarted(payloadOf('call-b'));

    expect(firstAttempt).toBeTruthy();
    expect(secondAttempt).toBeTruthy();
    expect(firstAttempt).not.toBe(secondAttempt);

    const superseded = owner.reportPushAttachmentResult.mock.calls.at(-1)![0];
    expect(superseded.outcome).toBe('superseded');
    expect(superseded.reason).toBe('superseded_by_newer_push');
    expect(superseded.attemptId).toBe(firstAttempt);

    const result = await telemetry.noteAttachmentResult(payloadOf('call-b'), 'succeeded');
    void result;
    expect(owner.reportPushAttachmentResult).toHaveBeenCalledTimes(2);
    const secondResult = owner.reportPushAttachmentResult.mock.calls.at(-1)![0];
    expect(secondResult.outcome).toBe('succeeded');
    expect(secondResult.attemptId).toBe(secondAttempt);

    // The superseded attempt stays resolvable by an explicit result for its
    // payload; only the pending-attach slot was cleared by the supersede.
    await telemetry.noteAttachmentResult(payloadOf('call-a'), 'failed');
    expect(owner.reportPushAttachmentResult).toHaveBeenCalledTimes(3);
    expect(owner.reportPushAttachmentResult.mock.calls.at(-1)![0].outcome).toBe('failed');
  });

  it('ignores results and resolutions for payloads it never saw', async () => {
    const telemetry = await newSession();
    const owner = lastOwner();

    await telemetry.noteAttachmentResult(payloadOf('call-unknown'), 'failed', 'no delivery');
    await telemetry.noteAttachmentResolved('call-unknown', 'failed');
    await telemetry.noteAttachmentFailed('nothing pending');

    expect(owner.reportPushAttachmentResult).not.toHaveBeenCalled();
  });

  it('reports one failure for the pending attempt, then stops', async () => {
    const telemetry = await newSession();
    const owner = lastOwner();
    await delivered(telemetry, 'call-a', 'push-a');

    const attempt = await telemetry.noteAttachmentStarted(payloadOf('call-a'));
    await telemetry.noteAttachmentFailed('connect failed', 'ECONN');
    // The pending-attach slot was consumed by the failure: a second failure
    // attempt has nothing pending and is a no-op.
    await telemetry.noteAttachmentFailed('connect failed again');

    expect(owner.reportPushAttachmentResult).toHaveBeenCalledTimes(1);
    const failure = owner.reportPushAttachmentResult.mock.calls.at(-1)![0];
    expect(failure).toMatchObject({
      attemptId: attempt,
      outcome: 'failed',
      reason: 'connect failed',
      errorCode: 'ECONN',
    });
  });

  it('resolves the pending attempt by the call that actually arrived', async () => {
    const telemetry = await newSession();
    const owner = lastOwner();
    await delivered(telemetry, 'call-a', 'push-a');

    const attempt = await telemetry.noteAttachmentStarted(payloadOf('call-a'));
    await telemetry.noteAttachmentResolved('call-a', 'succeeded');

    expect(owner.reportPushAttachmentResult).toHaveBeenCalledTimes(1);
    expect(owner.reportPushAttachmentResult.mock.calls.at(-1)![0]).toMatchObject({
      attemptId: attempt,
      outcome: 'succeeded',
    });
  });

  it('returns the existing attempt id when the same push starts attaching twice', async () => {
    const telemetry = await newSession();
    const owner = lastOwner();
    await delivered(telemetry, 'call-a', 'push-a');

    const first = await telemetry.noteAttachmentStarted(payloadOf('call-a'));
    const again = await telemetry.noteAttachmentStarted(payloadOf('call-a'));

    expect(again).toBe(first);
    expect(owner.reportPushAttachmentStarted).toHaveBeenCalledTimes(1);
  });
});

describe('session owner adoption', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('derives development from the DEV host even when production is explicit', async () => {
    const telemetry = new CallReportV2Telemetry();
    const first = await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      environment: 'production',
      loginType: 'token',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });
    expect(first).toBeTruthy();
    expect(
      (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.calls.at(-1)![0]
    ).not.toHaveProperty('environment');

    const again = await telemetry.session({
      signalingHost: 'wss://rtcdev.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });
    expect(again).toBe(first);
  });

  it('keeps the previous owner when a replacement fails to construct', async () => {
    const telemetry = new CallReportV2Telemetry();
    const first = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });

    const constructorMock = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    constructorMock.mockImplementationOnce(() => {
      throw new Error('Nitro module unavailable');
    });
    const replacement = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });

    expect(replacement).toBe(first);
    expect(telemetry.current()).toBe(first);
  });

  it('releases the owner on shutdown and adopts a fresh one afterwards', async () => {
    const telemetry = new CallReportV2Telemetry();
    const first = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });
    const owner = lastOwner();

    await telemetry.shutdown();

    expect(telemetry.current()).toBeNull();
    expect(owner.shutdown).toHaveBeenCalled();

    await telemetry.noteDelivered({
      metadata: payloadOf('call-x'),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
    });
    expect(owner.reportPushNotificationReceived).not.toHaveBeenCalled();

    const second = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOrCreateSdkInstanceId(),
    });
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });
});

describe('cleanup correlation resolver failures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const deliveredMissedCall = async (
    telemetry: CallReportV2Telemetry,
    callId: string
  ): Promise<void> => {
    await telemetry.noteDelivered({
      metadata: payloadOf(callId),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600100000,
      pushId: `push-cleanup-${callId}`,
      messageKind: 'missed_call',
    });
  };

  it('omits the incoming push id when the resolver rejects', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      incomingPushIdResolver: jest.fn().mockRejectedValue(new Error('bridge gone')),
    });
    await newSessionFor(telemetry);
    await deliveredMissedCall(telemetry, 'call-throw');

    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.extra).toBeUndefined();
    expect(received.push.pushId).toBe('push-cleanup-call-throw');
  });

  it('omits the incoming push id when it matches the cleanup delivery itself', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      incomingPushIdResolver: jest.fn().mockResolvedValue('push-cleanup-call-same'),
    });
    await newSessionFor(telemetry);
    await deliveredMissedCall(telemetry, 'call-same');

    const owner = lastOwner();
    expect(owner.reportPushNotificationReceived.mock.calls.at(-1)![0].extra).toBeUndefined();
  });

  it('skips the resolver entirely for deliveries that are not cleanups', async () => {
    const incomingPushIdResolver = jest.fn().mockResolvedValue('push-incoming');
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({ incomingPushIdResolver });
    await newSessionFor(telemetry);

    await telemetry.noteDelivered({
      metadata: payloadOf('call-incoming'),
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      pushId: 'push-incoming-call',
      messageKind: 'incoming_call',
    });

    const owner = lastOwner();
    expect(incomingPushIdResolver).not.toHaveBeenCalled();
    expect(owner.reportPushNotificationReceived.mock.calls.at(-1)![0].extra).toBeUndefined();
  });

  it('carries no push correlation for cleanup observations of unknown calls', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      incomingPushIdResolver: jest.fn().mockResolvedValue('push-incoming'),
    });
    await newSessionFor(telemetry);

    await telemetry.noteCallNotification({
      stage: 'action',
      observationSource: 'notification_api',
      action: 'answer',
      callId: 'call-never-seen',
    });
    await telemetry.noteCallAction({
      action: 'answer',
      observationSource: 'notification_api',
      callId: 'call-never-seen',
    });

    const owner = lastOwner();
    const notification = owner.reportCallNotification.mock.calls.at(-1)![0];
    expect(notification.push).toBeUndefined();
    expect(notification.extra).toBeUndefined();
    const action = owner.reportCallAction.mock.calls.at(-1)![0];
    expect(action.push).toBeUndefined();
    expect(action.extra).toBeUndefined();
  });
});

const newSessionFor = async (telemetry: CallReportV2Telemetry): Promise<void> => {
  await telemetry.session({
    signalingHost: 'wss://rtc.telnyx.com',
    loginType: 'token',
    sdkInstanceId: await loadOrCreateSdkInstanceId(),
  });
};
