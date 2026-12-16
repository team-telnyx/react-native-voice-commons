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
const mockPlatform = { OS: 'android' };
jest.mock('react-native', () => ({ Platform: mockPlatform }));

import { CallReportV2Client, V2CallHandle } from '../lib/call-report-v2';
import {
  V2SessionTimeline,
  V2TimingMarks,
  v2CallTimingsPayload,
  v2ClientOptionsForReport,
  v2GatewayState,
  v2RawClientOptions,
  v2SdkOptions,
} from '../lib/v2-host-events';

const facts = (): Record<string, unknown>[] =>
  mockExecute.mock.calls
    .map(([text]) => JSON.parse(text))
    .filter((batch) => batch.operation === 'submit' || Array.isArray(batch.facts))
    .flatMap((batch) => batch.facts ?? []);

beforeEach(() => {
  mockPlatform.OS = 'android';
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

const client = () =>
  new CallReportV2Client({
    nativeClientKey: 'host-events-tests',
    sdkInstanceId: 'sdk',
    loginType: 'sip_credentials',
  });

describe('reportHostEvent', () => {
  test('submits the JS event name and payload as one hostEvent fact', async () => {
    await client().reportHostEvent(
      'call_timings',
      { complete: true, call_active_ms: 12 },
      'h1' as V2CallHandle,
      't'
    );
    expect(facts().at(-1)).toEqual({
      kind: 'hostEvent',
      event: 'call_timings',
      call_handle: 'h1',
      payload: { complete: true, call_active_ms: 12 },
      timestamp: 't',
    });
  });

  test('session events carry no call handle', async () => {
    await client().reportHostEvent('session_timings', { is_reconnect: false }, undefined, 't');
    expect(facts().at(-1)).not.toHaveProperty('call_handle');
  });

  test('is a no-op on iOS (no host-event entry point there)', async () => {
    mockPlatform.OS = 'ios';
    await client().reportHostEvent('session_timings', { is_reconnect: false });
    expect(facts().filter((fact) => fact.kind === 'hostEvent')).toHaveLength(0);
  });
});

describe('sdk_creation_started', () => {
  const options = {
    login: 'alice',
    password: 'hunter2',
    login_token: 'tok',
    pushNotificationDeviceToken: 'device-token',
    debug: false,
    logLevel: 'warn',
    nested: { 'Login-Token': 'x', url: 'wss://user:pw@rtc.telnyx.com' },
    callReportV2: { secret: 1 },
    onThing: () => undefined,
  };

  test('raw_client_options redacts every secret and the push token', () => {
    const raw = v2RawClientOptions(v2ClientOptionsForReport(options));
    expect(raw).toMatchObject({
      login: 'alice',
      password: '[REDACTED]',
      login_token: '[REDACTED]',
      pushNotificationDeviceToken: '[REDACTED]',
      nested: { 'Login-Token': '[REDACTED]', url: 'wss://rtc.telnyx.com' },
      callReportV2: '[CallReportV2Client]',
      onThing: '[function]',
    });
    expect(JSON.stringify(raw)).not.toMatch(/hunter2|device-token|"tok"|user:pw/);
  });

  test('options follow the contract SdkOptions shape', () => {
    const sdk = v2SdkOptions(options, [{ urls: ['stun:a', 'turn:b'], credential: 'c' }]);
    expect(sdk).toMatchObject({
      login: 'alice',
      login_type: 'sip_credentials',
      log_level: 'warn',
      custom_ice_servers: false,
      push_provider: 'fcm',
      ice_servers: [
        { url: 'stun:a', has_credential: true },
        { url: 'turn:b', has_credential: true },
      ],
    });
    expect(v2SdkOptions({ login_token: 't' }, []).login_type).toBe('token');
    expect(v2SdkOptions({ login_token: 't' }, []).login).toBeNull();
  });
});

describe('V2SessionTimeline', () => {
  test('one session_timings per connect chain, reconnect flagged', () => {
    const events: [string, Record<string, unknown>][] = [];
    const timeline = new V2SessionTimeline((event, payload) => events.push([event, payload]));
    timeline.created();
    timeline.connectCalled();
    timeline.socketStarting();
    timeline.socketOpened();
    timeline.loginStarted();
    timeline.loginSucceeded();
    timeline.clientReady();
    timeline.clientReady(); // no open chain: nothing
    timeline.socketStarting();
    timeline.socketOpened();
    timeline.loginStarted();
    timeline.loginSucceeded();
    timeline.clientReady();
    const timings = events
      .filter(([event]) => event === 'session_timings')
      .map(([, payload]) => payload);
    expect(timings).toHaveLength(2);
    expect(timings[0]).toMatchObject({
      is_reconnect: false,
      socket_attempts: 1,
      login_attempts: 1,
    });
    expect(timings[0]).toHaveProperty('app_wait_ms');
    expect(timings[0]).toHaveProperty('socket_connect_ms');
    expect(timings[0]).toHaveProperty('login_ms');
    expect(timings[1]).toMatchObject({ is_reconnect: true });
    expect(timings[1]).not.toHaveProperty('app_wait_ms');
  });

  test('gateway checks are numbered per login and matched by request id', () => {
    const events: [string, Record<string, unknown>][] = [];
    const timeline = new V2SessionTimeline((event, payload) => events.push([event, payload]));
    timeline.loginSucceeded();
    timeline.gatewayCheckStarted('rpc-1');
    timeline.gatewayCheckSucceeded('rpc-1', { state: 'reged' });
    timeline.gatewayCheckSucceeded('rpc-1', { state: 'REGED' }); // already settled
    timeline.gatewayCheckStarted('rpc-2');
    timeline.gatewayCheckFailed('rpc-2', { name: 'Error', message: 'timeout' });
    expect(events.map(([event]) => event)).toEqual([
      'gateway_check_started',
      'gateway_check_succeeded',
      'gateway_check_started',
      'gateway_check_failed',
    ]);
    expect(events[1][1]).toMatchObject({ check_number: 1, state: 'REGED', raw_state: 'reged' });
    expect(events[3][1]).toMatchObject({
      check_number: 2,
      will_retry: false,
      error: { name: 'Error', message: 'timeout' },
    });
    expect(v2GatewayState('weird')).toBe('UNKNOWN');
  });
});

describe('call_timings', () => {
  test('maps JS marks to contract fields; JS-only marks go to extra', () => {
    const marks = new V2TimingMarks();
    marks.marks['new-peer'] = 110;
    marks.marks['create-offer'] = 130;
    marks.marks['call-active'] = 400;
    marks.marks['cr2-ice-checking'] = 200;
    marks.mark('new-peer'); // first time wins
    const payload = v2CallTimingsPayload(100, marks, true);
    expect(payload).toEqual({
      complete: true,
      peer_created_ms: 10,
      sdp_local_created_ms: 30,
      call_active_ms: 300,
      extra: { ice_checking_ms: 100 },
    });
  });
});
