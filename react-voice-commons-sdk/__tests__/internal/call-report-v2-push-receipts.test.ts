import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { CallReportV2Telemetry } from '../../src/internal/call-report-v2';
import { VoicePnBridge } from '../../src/internal/voice-pn-bridge';
import { TelnyxVoipClient } from '../../src/telnyx-voip-client';

const loadOwnerId = async (): Promise<string> => {
  const { loadOrCreateSdkInstanceId } = await import('../../src/internal/call-report-v2');
  return loadOrCreateSdkInstanceId();
};

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const receipt = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  push_id: 'push-1',
  call_id: 'call-1',
  message_kind: 'incoming_call',
  channel: 'fcm_data',
  provider: 'fcm',
  received_at_ms: 1733600000000,
  ...overrides,
});

describe('Durable pending push receipt replay', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('replays each persisted receipt once with its original callback time', async () => {
    const telemetry = new CallReportV2Telemetry();
    const taken: Record<string, unknown>[] = [
      receipt(),
      receipt({
        push_id: 'push-missed-1',
        call_id: 'call-1',
        message_kind: 'missed_call',
        channel: 'fcm_data',
        received_at_ms: 1733600050000,
      }),
    ];
    let takes = 0;
    telemetry.setPushCorrelationSources({
      receiptsTaker: async () => {
        takes += 1;
        return takes === 1 ? (taken as any) : [];
      },
    });
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOwnerId(),
    });

    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(2);
    const [first, cleanup] = owner.reportPushNotificationReceived.mock.calls.map(
      (call: any[]) => call[0]
    );
    expect(first.push.pushId).toBe('push-1');
    expect(first.push.messageKind).toBe('incoming_call');
    expect(first.appState).toBe('background');
    expect(first.timestamp).toBe(new Date(1733600000000).toISOString());
    expect(cleanup.push.pushId).toBe('push-missed-1');
    expect(cleanup.push.messageKind).toBe('missed_call');
    expect(cleanup.timestamp).toBe(new Date(1733600050000).toISOString());
  });

  it('reports each delivery exactly once when the live relay also arrived', async () => {
    const telemetry = new CallReportV2Telemetry();
    telemetry.setPushCorrelationSources({
      receiptsTaker: async () => [receipt()] as any,
    });
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await loadOwnerId(),
    });

    // The live FCM relay fired for the same delivery while JS was running.
    await telemetry.noteDelivered({
      metadata: { call_id: 'call-1' },
      source: 'fcm_callback',
      provider: 'fcm',
      channel: 'fcm_data',
      callbackEpochMs: 1733600000000,
      pushId: 'push-1',
      messageKind: 'incoming_call',
    });
    await telemetry.replayPendingPushReceipts();

    const owner = lastOwner();
    expect(owner.reportPushNotificationReceived).toHaveBeenCalledTimes(1);
  });

  it('takes receipts through the native bridge and reports them once across a login and a push', async () => {
    const takePendingPushReceipts = jest
      .spyOn(VoicePnBridge, 'takePendingPushReceipts')
      .mockResolvedValue([receipt({ push_id: 'push-9', call_id: 'call-9' })] as any);
    const client = new TelnyxVoipClient();

    await (client as any)._ensureCallReportV2({ type: 'token', token: 'token-value' });
    await client.handlePushNotification({ metadata: { call_id: 'call-9' } });

    expect(takePendingPushReceipts).toHaveBeenCalledTimes(2);
    const owner = lastOwner();
    const received = owner.reportPushNotificationReceived.mock.calls.filter(
      (call: any[]) => call[0].push?.pushId === 'push-9'
    );
    expect(received).toHaveLength(1);
    expect(received[0][0].push.callId ?? received[0][0].push.pushId).toBe('push-9');
  });
});
