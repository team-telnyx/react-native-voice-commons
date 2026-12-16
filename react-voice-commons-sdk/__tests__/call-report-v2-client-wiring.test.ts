import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { DeviceEventEmitter } from 'react-native';
import { TelnyxVoipClient } from '../src/telnyx-voip-client';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const tokenConfig = (overrides: Record<string, unknown> = {}) =>
  ({ type: 'token', token: 'token-value', ...overrides }) as any;

const relayHandlers = (event: string): jest.Mock[] =>
  (DeviceEventEmitter.addListener as jest.Mock).mock.calls
    .filter(([name]) => name === event)
    .map(([, handler]) => handler);

const owners = (): Record<string, any>[] =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results
    .map((result: any) => (result.type === 'return' ? result.value : undefined))
    .filter(Boolean);

describe('TelnyxVoipClient Call Report V2 wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('relays native FCM deliveries into the push delivery observations', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig());
    const owner = lastOwner();

    expect(relayHandlers('TelnyxPushDelivered')).toHaveLength(1);
    await relayHandlers('TelnyxPushDelivered')[0]({
      metadata: { call_id: 'call-relay' },
      channel: 'fcm_data',
      callbackAtMs: 1733600000000,
      pushId: 'push-relay',
      messageKind: 'incoming_call',
    });

    const received = owner.reportPushNotificationReceived.mock.calls.at(-1)![0];
    expect(received.push.pushId).toBe('push-relay');
    expect(received.push.channel).toBe('fcm_data');
    expect(received.observationSource).toBe('fcm_callback');
    expect(client.callReportV2.deliveryForCallId('call-relay')?.pushId).toBe('push-relay');
  });

  it('derives the call id for a relay event without metadata', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig());

    await relayHandlers('TelnyxPushDelivered')[0]({
      callId: 'call-from-callid',
      callbackAtMs: 1733600000000,
    });

    const delivery = client.callReportV2.deliveryForCallId('call-from-callid');
    expect(delivery?.pushId).toBeTruthy();
    expect(lastOwner().reportPushNotificationReceived.mock.calls.at(-1)![0].push.pushId).toBe(
      delivery?.pushId
    );
  });

  it('relays only fcm_messages_deleted diagnostics', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig());
    const owner = lastOwner();

    expect(relayHandlers('TelnyxPushDiagnostic')).toHaveLength(1);
    await relayHandlers('TelnyxPushDiagnostic')[0]({ kind: 'fcm_messages_deleted' });
    expect(owner.reportPushDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnosticKind: 'fcm_messages_deleted',
        observationSource: 'fcm_callback',
      })
    );

    owner.reportPushDiagnostic.mockClear();
    await relayHandlers('TelnyxPushDiagnostic')[0]({ kind: 'unrelated' });
    await relayHandlers('TelnyxPushDiagnostic')[0]({});
    expect(owner.reportPushDiagnostic).not.toHaveBeenCalled();
  });

  it('reports a token observation only when a reporting owner exists', async () => {
    const client = new TelnyxVoipClient();

    await client.notePushToken('fcm');
    expect(owners().every((owner) => !owner.reportPushRegistration.mock.calls.length)).toBe(true);

    await (client as any)._ensureCallReportV2(tokenConfig());
    await client.notePushToken('apns');

    const registration = lastOwner().reportPushRegistration.mock.calls.at(-1)![0];
    expect(registration).toMatchObject({
      state: 'token_available',
      observationSource: 'sdk_entry',
      provider: 'apns',
    });
  });

  it('reports push registration configured when the config carries a device token', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig({ pushNotificationDeviceToken: 'dev' }));

    const registrations = lastOwner().reportPushRegistration.mock.calls.map(
      (call: any[]) => call[0]
    );
    expect(registrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: 'configured', provider: expect.any(String) }),
      ])
    );
  });

  it('removes the native relay listeners and shuts the owner down on dispose', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig());
    const owner = lastOwner();
    const sessionDispose = jest.fn().mockResolvedValue(undefined);
    (client as any)._sessionManager.dispose = sessionDispose;
    (client as any)._callStateController.dispose = jest.fn();

    expect((DeviceEventEmitter.addListener as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(
      2
    );
    const removes = (DeviceEventEmitter.addListener as jest.Mock).mock.results
      .filter((result: any) => result.type === 'return')
      .map((result: any) => result.value.remove);

    await client.dispose();

    expect(sessionDispose).toHaveBeenCalledTimes(1);
    expect(removes.length).toBeGreaterThanOrEqual(2);
    for (const remove of removes) {
      expect(remove).toHaveBeenCalled();
    }
    expect(owner.shutdown).toHaveBeenCalled();
  });
});
