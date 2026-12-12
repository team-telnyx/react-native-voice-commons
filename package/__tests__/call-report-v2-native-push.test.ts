const mockExecute = jest.fn();
jest.mock(
  'react-native-nitro-modules',
  () => ({
    NitroModules: {
      createHybridObject: () => ({ execute: mockExecute }),
    },
  }),
  { virtual: true }
);

import { CallReportV2Client, V2_OBSERVATION_SOURCE } from '../lib/call-report-v2';

const options = {
  nativeClientKey: 'native-push-tests',
  sdkInstanceId: 'sdk-instance',
  loginType: 'sip_credentials' as const,
};

/** Operations observed at the native boundary, in order. */
const operations = () => mockExecute.mock.calls.map(([text]) => JSON.parse(text));
const nativePushCalls = () =>
  operations().filter(
    (call) =>
      call.operation === 'submit' &&
      Array.isArray(call.facts) &&
      call.facts.some((fact: { kind?: string }) => fact.kind === 'nativePush')
  );
const lastNativePush = () => {
  const batch = nativePushCalls().at(-1);
  return batch.facts.find((fact: { kind?: string }) => fact.kind === 'nativePush');
};

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

describe('push_notification mapping', () => {
  test('received from an OS callback keeps the push correlation and app state', async () => {
    const client = new CallReportV2Client(options);
    await client.reportPushNotificationReceived({
      observationSource: V2_OBSERVATION_SOURCE.fcmCallback,
      push: {
        pushId: 'push-1',
        provider: 'fcm',
        channel: 'fcm_data',
        messageKind: 'incoming_call',
      },
      appState: 'background',
    });
    const record = lastNativePush();
    expect(record.family).toBe('push_notification');
    expect(record.payload).toEqual({
      stage: 'received',
      observation_source: 'fcm_callback',
      push: {
        push_id: 'push-1',
        provider: 'fcm',
        channel: 'fcm_data',
        message_kind: 'incoming_call',
      },
      app_state: 'background',
      observation_id: 'mocked-uuid-12345',
    });
    expect(record.timestamp).toEqual(expect.any(String));
  });

  test('processing_started and processing_result carry no outcome before the result', async () => {
    const client = new CallReportV2Client(options);
    await client.reportPushNotificationProcessingStarted({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-2' },
    });
    expect(lastNativePush().payload).toEqual({
      stage: 'processing_started',
      observation_source: 'sdk_entry',
      push: { push_id: 'push-2' },
      observation_id: 'mocked-uuid-12345',
    });
    await client.reportPushNotificationProcessingResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-2' },
      outcome: 'accepted',
    });
    const payload = lastNativePush().payload;
    expect(payload.stage).toBe('processing_result');
    expect(payload.outcome).toBe('accepted');
    expect(payload.duration_ms).toBeGreaterThanOrEqual(0);
  });

  test('received from a non-OS source is dropped without reaching the bridge', async () => {
    const client = new CallReportV2Client(options);
    await client.capturedFrames();
    const before = mockExecute.mock.calls.length;
    await client.reportPushNotificationReceived({
      observationSource: V2_OBSERVATION_SOURCE.hostUi,
      push: { pushId: 'push-3' },
    });
    expect(mockExecute.mock.calls.slice(before)).toHaveLength(0);
  });

  test('processing duration pairs on the same push id only, and explicit durations win', async () => {
    const performanceSpy = jest
      .spyOn((globalThis as any).performance, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1250);
    const client = new CallReportV2Client(options);
    await client.reportPushNotificationProcessingStarted({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-a' },
    });
    await client.reportPushNotificationProcessingResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-a' },
      outcome: 'accepted',
    });
    expect(lastNativePush().payload.duration_ms).toBe(250);

    await client.reportPushNotificationProcessingResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-b' },
      outcome: 'accepted',
    });
    expect(lastNativePush().payload.duration_ms).toBeUndefined();

    await client.reportPushNotificationProcessingStarted({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-a' },
    });
    await client.reportPushNotificationProcessingResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-a' },
      outcome: 'accepted',
      durationMs: 5,
    });
    expect(lastNativePush().payload.duration_ms).toBe(5);
    performanceSpy.mockRestore();
  });

  test('a negative duration is omitted, never faked to zero', async () => {
    const client = new CallReportV2Client(options);
    await client.reportPushNotificationProcessingResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-neg' },
      outcome: 'accepted',
      durationMs: -4,
    });
    expect(lastNativePush().payload.duration_ms).toBeUndefined();
    expect(lastNativePush().payload.outcome).toBe('accepted');
  });
});

describe('call_notification mapping', () => {
  test('action on the CallKit surface carries the surface, owner and action id', async () => {
    const client = new CallReportV2Client(options);
    await client.reportCallNotification({
      stage: 'action',
      observationSource: V2_OBSERVATION_SOURCE.callkitApi,
      surface: 'ios_callkit',
      uiOwner: 'system_callkit',
      action: 'answer',
      actionId: 'answer_incoming',
      push: { pushId: 'push-1' },
    });
    const record = lastNativePush();
    expect(record.family).toBe('call_notification');
    expect(record.payload).toEqual({
      stage: 'action',
      observation_source: 'callkit_api',
      surface: 'ios_callkit',
      ui_owner: 'system_callkit',
      action: 'answer',
      action_id: 'answer_incoming',
      push: { push_id: 'push-1' },
      observation_id: 'mocked-uuid-12345',
    });
  });

  test('presentation_result keeps the measured duration, configured keeps instrumentation', async () => {
    const client = new CallReportV2Client(options);
    await client.reportCallNotification({
      stage: 'presentation_result',
      observationSource: V2_OBSERVATION_SOURCE.callkitApi,
      surface: 'ios_callkit',
      uiOwner: 'system_callkit',
      outcome: 'succeeded',
      durationMs: 12,
    });
    expect(lastNativePush().payload).toEqual({
      stage: 'presentation_result',
      observation_source: 'callkit_api',
      surface: 'ios_callkit',
      ui_owner: 'system_callkit',
      outcome: 'succeeded',
      duration_ms: 12,
      observation_id: 'mocked-uuid-12345',
    });

    await client.reportCallNotification({
      stage: 'configured',
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      surface: 'ios_callkit',
      uiOwner: 'telnyx_common',
      customUi: false,
      instrumentation: { receipt: 'instrumented', dismissal: 'unavailable' },
    });
    expect(lastNativePush().payload).toEqual({
      stage: 'configured',
      observation_source: 'sdk_entry',
      surface: 'ios_callkit',
      ui_owner: 'telnyx_common',
      custom_ui: false,
      instrumentation: { receipt: 'instrumented', dismissal: 'unavailable' },
      observation_id: 'mocked-uuid-12345',
    });
  });

  test('dismissed on ios_callkit is not observable and is dropped', async () => {
    const client = new CallReportV2Client(options);
    await client.capturedFrames();
    await client.reportCallNotification({
      stage: 'dismissed',
      observationSource: V2_OBSERVATION_SOURCE.osCallback,
      surface: 'ios_callkit',
      uiOwner: 'system_callkit',
    });
    expect(nativePushCalls()).toHaveLength(0);
  });
});

describe('push_attachment mapping', () => {
  test('started and result pair through the attempt id', async () => {
    const performanceSpy = jest
      .spyOn((globalThis as any).performance, 'now')
      .mockReturnValueOnce(2000)
      .mockReturnValueOnce(2600);
    const client = new CallReportV2Client(options);
    const attemptId = await client.reportPushAttachmentStarted({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-1' },
    });
    expect(attemptId).toBe('mocked-uuid-12345');
    await client.reportPushAttachmentResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-1' },
      attemptId,
      outcome: 'succeeded',
    });
    const payload = lastNativePush().payload;
    expect(payload).toMatchObject({
      stage: 'result',
      observation_source: 'sdk_entry',
      attempt_id: attemptId,
      outcome: 'succeeded',
    });
    expect(payload.duration_ms).toBe(600);
    performanceSpy.mockRestore();
  });

  test('a result without a started boundary has no invented duration', async () => {
    const client = new CallReportV2Client(options);
    await client.reportPushAttachmentResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push: { pushId: 'push-late' },
      attemptId: 'attempt-late',
      outcome: 'failed',
      reason: 'login_failed',
    });
    const payload = lastNativePush().payload;
    expect(payload.outcome).toBe('failed');
    expect(payload.duration_ms).toBeUndefined();
    expect(payload.error_code).toBeUndefined();
  });
});

describe('call_action, push_registration and push_diagnostic mapping', () => {
  test('call_action keeps the interaction source and push correlation', async () => {
    const client = new CallReportV2Client(options);
    await client.reportCallAction({
      action: 'answer',
      observationSource: V2_OBSERVATION_SOURCE.callkitApi,
      interactionSource: 'callkit_bridge',
      push: { pushId: 'push-1' },
    });
    const record = lastNativePush();
    expect(record.family).toBe('call_action');
    expect(record.payload).toEqual({
      action: 'answer',
      observation_source: 'callkit_api',
      interaction_source: 'callkit_bridge',
      push: { push_id: 'push-1' },
      observation_id: 'mocked-uuid-12345',
    });
  });

  test('push_registration states map verbatim with their provider', async () => {
    const client = new CallReportV2Client(options);
    await client.reportPushRegistration({
      state: 'token_available',
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      provider: 'apns',
    });
    expect(lastNativePush()).toMatchObject({
      family: 'push_registration',
      payload: {
        state: 'token_available',
        observation_source: 'sdk_entry',
        provider: 'apns',
        observation_id: 'mocked-uuid-12345',
      },
    });
  });

  test('push_diagnostic omits the push context when none is genuinely linked', async () => {
    const client = new CallReportV2Client(options);
    await client.reportPushDiagnostic({
      diagnosticKind: 'fcm_messages_deleted',
      observationSource: V2_OBSERVATION_SOURCE.fcmCallback,
    });
    const record = lastNativePush();
    expect(record.family).toBe('push_diagnostic');
    expect(record.payload.kind).toBe('fcm_messages_deleted');
    expect(record.payload.push).toBeUndefined();
  });
});

describe('push_id correlation across one delivery', () => {
  test('every observation of one delivery carries the same push id', async () => {
    const client = new CallReportV2Client(options);
    const push = { pushId: 'delivery-1', provider: 'apns' as const, channel: 'apns_voip' as const };
    await client.reportPushNotificationReceived({
      observationSource: V2_OBSERVATION_SOURCE.osCallback,
      push,
      appState: 'background',
    });
    await client.reportPushNotificationProcessingStarted({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push,
    });
    await client.reportPushNotificationProcessingResult({
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      push,
      outcome: 'accepted',
    });
    await client.reportCallAction({
      action: 'answer',
      observationSource: V2_OBSERVATION_SOURCE.callkitApi,
      interactionSource: 'callkit_bridge',
      push,
    });
    const families = nativePushCalls().flatMap(
      (call: { facts: { family?: string; payload?: { push?: { push_id?: string } } }[] }) =>
        call.facts
          .filter((fact: { kind?: string }) => fact.kind === 'nativePush')
          .map((fact: { payload?: { push?: { push_id?: string } } }) => fact.payload?.push?.push_id)
    );
    expect(families).toEqual(['delivery-1', 'delivery-1', 'delivery-1', 'delivery-1']);
  });

  test('unlinked observations carry no fabricated correlation', async () => {
    const client = new CallReportV2Client(options);
    await client.reportCallAction({
      action: 'end',
      observationSource: V2_OBSERVATION_SOURCE.hostUi,
      interactionSource: 'host_ui',
    });
    expect(lastNativePush().payload.push).toBeUndefined();
  });
});

describe('wire format default', () => {
  test('submits nativePush records as JSON envelopes with a configured environment', async () => {
    const client = new CallReportV2Client({ ...options, environment: 'development' });
    await client.reportCallAction({
      action: 'decline',
      observationSource: V2_OBSERVATION_SOURCE.sdkEntry,
      interactionSource: 'sdk_api',
      push: { pushId: 'p' },
      extra: { surface: 'test' },
    });
    const configure = operations()[0];
    expect(configure.operation).toBe('configure');
    expect(configure.configuration.environment).toBe('development');
    const call = mockExecute.mock.calls.at(-1)![0];
    expect(() => JSON.parse(call)).not.toThrow();
    const envelope = JSON.parse(call);
    expect(envelope.operation).toBe('submit');
    expect(envelope.facts[0].payload.extra).toEqual({ surface: 'test' });
  });

  test('configure defaults the telemetry environment to production', async () => {
    const client = new CallReportV2Client(options);
    await client.capturedFrames();
    const configure = operations().find((op) => op.operation === 'configure');
    expect(configure?.configuration.environment).toBe('production');
  });

  test('non-object extra is omitted, not faked', async () => {
    const client = new CallReportV2Client(options);
    await client.reportCallNotification({
      stage: 'removal_requested',
      observationSource: V2_OBSERVATION_SOURCE.notificationApi,
      surface: 'ios_callkit',
      uiOwner: 'telnyx_common',
      reason: 'call_ended_locally',
      extra: ['not', 'an', 'object'] as unknown as Record<string, unknown>,
    });
    expect(lastNativePush().payload.extra).toBeUndefined();
    expect(lastNativePush().payload.reason).toBe('call_ended_locally');
  });

  test('core facts still cross the bridge untouched', async () => {
    const client = new CallReportV2Client(options);
    await client.submit([{ kind: 'clientReady', timestamp: '2026-11-04T00:00:00.000Z' }]);
    const call = operations().at(-1);
    expect(call.facts).toEqual([{ kind: 'clientReady', timestamp: '2026-11-04T00:00:00.000Z' }]);
  });
});
