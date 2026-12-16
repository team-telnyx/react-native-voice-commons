import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import {
  CallReportV2Telemetry,
  isDevSignalingHost,
  loadOrCreateSdkInstanceId,
  newSdkInstanceId,
  newTelemetryId,
} from '../../src/internal/call-report-v2';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const ownerFromSession = async (): Promise<{
  telemetry: CallReportV2Telemetry;
  owner: Record<string, any>;
}> => {
  const telemetry = new CallReportV2Telemetry();
  await telemetry.session({
    signalingHost: 'wss://rtc.telnyx.com',
    loginType: 'token',
    sdkInstanceId: await loadOrCreateSdkInstanceId(),
  });
  return { telemetry, owner: lastOwner() };
};

describe('isDevSignalingHost', () => {
  it.each([
    ['rtcdev.telnyx.com'],
    ['wss://rtcdev.telnyx.com'],
    ['https://rtcdev.telnyx.com'],
    ['wss://rtcdev.telnyx.com/path/to/socket'],
    ['wss://rtcdev.telnyx.com?x=1'],
    ['wss://rtcdev.telnyx.com#frag'],
    ['wss://rtcdev.telnyx.com:8443'],
    ['rtcdev.telnyx.com:443'],
    ['user@rtcdev.telnyx.com'],
    ['user:pass@rtcdev.telnyx.com:5000/path'],
    ['WSS://RTCDEV.Telnyx.COM'],
    ['  rtcdev.telnyx.com  '],
    ['wss://rtcdev.telnyx.com/'],
    ['rtcdev.telnyx.com.'],
  ])('matches the DEV host for %p', (host) => {
    expect(isDevSignalingHost(host)).toBe(true);
  });

  it.each([
    [null],
    [undefined],
    [''],
    ['   '],
    ['rtc.telnyx.com'],
    ['wss://rtc.telnyx.com'],
    ['dev.rtc.telnyx.com'],
    ['rtcdev.telnyx.com.evil.com'],
    ['wss://rtcdev.telnyx.com.evil.com'],
    ['evil.com/rtcdev.telnyx.com'],
    ['rtcdev.telnyx.com.evil.com:8443'],
    ['telnyx.com'],
    ['wss://rtcdevexample.telnyx.com'],
  ])('does not match for %p', (host) => {
    expect(isDevSignalingHost(host)).toBe(false);
  });
});

describe('telemetry id helpers', () => {
  it('mints a unique compact correlation id', () => {
    const first = newTelemetryId();
    const second = newTelemetryId();
    expect(first).toMatch(/^t[0-9a-z]+-[0-9a-z]+$/);
    expect(first).not.toBe(second);
  });

  it('mints a RFC 4122 v4 sdk instance id', () => {
    expect(newSdkInstanceId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });

  it('falls back to Math.random when crypto.getRandomValues is unavailable', () => {
    const originalCrypto = (globalThis as any).crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const id = newSdkInstanceId();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe('push delivery registry lookups', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const delivered = async (
    telemetry: CallReportV2Telemetry,
    metadata: Record<string, any> | null,
    pushId?: string
  ): Promise<void> => {
    await telemetry.noteDelivered({
      metadata,
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId,
    });
  };

  it('answers unknown push ids and call ids with undefined', async () => {
    const { telemetry } = await ownerFromSession();

    expect(telemetry.deliveryFor(undefined)).toBeUndefined();
    expect(telemetry.deliveryFor('push-unknown')).toBeUndefined();
    expect(telemetry.deliveryForCallId('call-unknown')).toBeUndefined();
    expect(telemetry.deliveryForCallId(null)).toBeUndefined();
    expect(telemetry.contextForCallId(undefined)).toBeUndefined();
    expect(telemetry.contextForCallId('call-unknown')).toBeUndefined();
    expect(telemetry.deliveryForPayload(null)).toBeUndefined();
    expect(telemetry.deliveryForPayload(undefined)).toBeUndefined();
    expect(telemetry.deliveryForPayload({ call_id: 'call-unknown' })).toBeUndefined();
  });

  it('delivers with missing or malformed metadata without a call correlation', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, null);
    await delivered(telemetry, {} as Record<string, any>);
    await delivered(telemetry, { call_id: 12345 } as unknown as Record<string, any>);
    await delivered(telemetry, { call_id: '' } as unknown as Record<string, any>);

    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(4);
    for (const call of owner.reportPushNotificationReceived.mock.calls as any[][]) {
      expect(call[0].push.callId).toBeUndefined();
    }
    expect(owner.beginCall).not.toHaveBeenCalled();
    expect(telemetry.deliveryForCallId('12345')).toBeUndefined();
  });

  it('mints a fresh id for a metadata push id that is only whitespace', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, {
      call_id: 'call-ws',
      telnyx_push_id: '   ',
    } as unknown as Record<string, any>);

    const minted = owner.reportPushNotificationReceived.mock.calls.at(-1)![0].push.pushId;
    expect(minted).toMatch(/^t[0-9a-z]+-[0-9a-z]+$/);
  });

  it('trims a supplied payload push id and honors an explicit pushId over it', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, {
      call_id: 'call-trim',
      telnyx_telemetry_push_id: '  payload-id  ',
    } as unknown as Record<string, any>);
    expect(owner.reportPushNotificationReceived.mock.calls.at(-1)![0].push.pushId).toBe(
      'payload-id'
    );

    await telemetry.noteDelivered({
      metadata: { call_id: 'call-explicit', telnyx_telemetry_push_id: 'payload-ignored' },
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      pushId: 'explicit-id',
    });
    expect(owner.reportPushNotificationReceived.mock.calls.at(-1)![0].push.pushId).toBe(
      'explicit-id'
    );
  });

  it('derives no message kind when the payload carries no call id', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, null);
    expect(
      owner.reportPushNotificationReceived.mock.calls.at(-1)![0].push.messageKind
    ).toBeUndefined();
  });

  it('enriches an already-known delivery with the call id a repeated cleanup carries', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, null, 'push-enrich');
    expect(telemetry.deliveryFor('push-enrich')?.callId).toBeUndefined();
    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(1);

    const cleanups = jest.fn().mockResolvedValue([
      {
        push_id: 'push-enrich',
        call_id: 'call-enriched',
        message_kind: 'missed_call',
        removed_at_ms: 1733600100000,
      },
    ] as any);
    telemetry.setPushCorrelationSources({ cleanupsTaker: cleanups });
    await telemetry.replayPendingPushReceipts();

    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(1);
    expect(telemetry.deliveryFor('push-enrich')?.callId).toBe('call-enriched');
    expect(telemetry.deliveryForCallId('call-enriched')?.pushId).toBe('push-enrich');
    expect(owner.beginCall).toHaveBeenCalledWith('call-enriched');
  });

  it('keeps resolving a processed delivery by call id but drops the sole-pending fallback', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, { call_id: 'call-done' }, 'push-done');
    expect(telemetry.deliveryForPayload(null)?.pushId).toBe('push-done');

    await telemetry.noteProcessingStarted({ call_id: 'call-done' });
    expect(
      (owner.reportPushNotificationProcessingStarted.mock.calls.at(-1)![0] as any).push.pushId
    ).toBe('push-done');

    await telemetry.noteProcessingResult({ call_id: 'call-done' }, 'accepted', undefined);
    expect(
      (owner.reportPushNotificationProcessingResult.mock.calls.at(-1)![0] as any).outcome
    ).toBe('accepted');

    expect(telemetry.deliveryForPayload({ call_id: 'call-done' })?.pushId).toBe('push-done');
    expect(telemetry.deliveryForPayload(null)).toBeUndefined();
  });

  it('does not report processing started twice for one delivery', async () => {
    const { telemetry, owner } = await ownerFromSession();

    await delivered(telemetry, { call_id: 'call-once' }, 'push-once');
    await telemetry.noteProcessingStarted({ call_id: 'call-once' });
    await telemetry.noteProcessingStarted({ call_id: 'call-once' });

    expect(owner.reportPushNotificationProcessingStarted).toHaveBeenCalledTimes(1);
  });
});
