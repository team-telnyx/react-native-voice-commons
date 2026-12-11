import { Call } from '../lib/call';
import { TelnyxRTC } from '../lib/client';
import type { V2Fact } from '../lib/call-report-v2';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn(() => jest.fn()),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

jest.mock('../lib/connection');
jest.mock('../lib/login-handler');
jest.mock('../lib/keep-alive-handler');

function buildCall(callState: Call['state']) {
  const facts: V2Fact[] = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    submit: jest.fn(async (batch: V2Fact[]) => {
      facts.push(...batch);
    }),
  };
  const connection: any = {
    addListener: jest.fn(),
    send: jest.fn(),
    sendAndWait: jest.fn(),
    isConnected: true,
    callReportV2: owner,
  };
  const call = new Call({
    connection,
    options: { destinationNumber: 'local-test' },
    sessionId: 'server-session',
    direction: 'outbound',
    callId: 'call-1',
    callState,
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  return { call, owner, facts };
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('B4: a recovering call is not terminal and the give-up ends network_lost', () => {
  test('setDropped keeps the call report active without a call_ended (gap #3)', async () => {
    const { call, facts } = buildCall('active');
    call.setDropped();
    await flush();

    expect(call.state).toBe('dropped');
    expect(
      facts.some((fact) => fact.kind === 'callEnded' || fact.kind === 'callEndedWithCause')
    ).toBe(false);
    const state = facts.filter((fact) => fact.kind === 'callState').pop() as any;
    expect(state.state).toBe('active');
  });

  test('the reconnection give-up ends network_lost 102 sdk:reconnection-timeout with no hangup state', async () => {
    const { call, facts } = buildCall('active');
    call.setDropped();
    call.endForReconnectionTimeout();
    await flush();

    expect(call.state).toBe('ended');
    const ended = facts.find((fact) => fact.kind === 'callEndedWithCause') as any;
    expect(ended).toBeTruthy();
    expect(ended.reason).toBe('network_lost');
    // JS never records `recovering` as last_state.
    expect(ended.last_state).toBe('active');
    expect(ended.cause).toBe('RECOVERY_ON_TIMER_EXPIRE');
    expect(ended.cause_code).toBe(102);
    expect(ended.initiator).toBe('sdk:reconnection-timeout');
    // JS recovery give-up: the call ends from `recovering` with no Hangup/Destroy state.
    const states = facts.filter((fact) => fact.kind === 'callState').map((f: any) => f.state);
    expect(states).toEqual(['active', 'recovering']);
    expect(facts.indexOf(ended)).toBeGreaterThan(
      facts.findIndex((fact: any) => fact.state === 'recovering')
    );
  });

  test('a normal end after a drop still emits hangup/destroy around call_ended', async () => {
    const { call, facts } = buildCall('active');
    call.setDropped();
    call.hangup();
    await flush();

    const states = facts.filter((fact) => fact.kind === 'callState').map((fact: any) => fact.state);
    expect(states).toEqual(['active', 'hangup', 'destroy']);
    const ended = facts.find((fact) => fact.kind === 'callEndedWithCause') as any;
    expect(ended.reason).toBe('local_hangup');
    expect(ended.initiator).toBe('app:call.hangup');
  });
});

describe('B4: the client gives recovery up at the reconnection timeout and the fallback expiry', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function createClient() {
    const client = new TelnyxRTC({ logLevel: 'warn' });
    return client;
  }

  function mockCall(client: TelnyxRTC, callId: string, state: string) {
    const call: any = {
      callId,
      state,
      on: jest.fn(),
      off: jest.fn(),
      hangup: jest.fn(),
      setDropped: jest.fn(function (this: any) {
        this.state = 'dropped';
      }),
      endForReconnectionTimeout: jest.fn(),
      disposePeer: jest.fn(),
      cancelRecovery: jest.fn(),
      checkSignalingHealth: jest.fn(),
    };
    client.calls.set(callId, call);
    return call;
  }

  test('the reconnection timeout ends dropped (recovering) calls and drops live ones', () => {
    const client = createClient();
    const droppedCall = mockCall(client, 'dropped-1', 'dropped');
    const liveCall = mockCall(client, 'live-1', 'active');
    (client as any).reconnecting = true;
    (client as any).startReconnectionTimer();

    jest.advanceTimersByTime(TelnyxRTC['RECONNECT_TIMEOUT'] + 1);

    expect(droppedCall.endForReconnectionTimeout).toHaveBeenCalledTimes(1);
    expect(liveCall.setDropped).toHaveBeenCalledTimes(1);
    expect((liveCall as any).state).toBe('dropped');
    expect(liveCall.endForReconnectionTimeout).not.toHaveBeenCalled();
  });

  test('the reattach fallback expiry ends the recovering call, it does not stay dropped', () => {
    const client = createClient();
    const call = mockCall(client, 'recovering-1', 'dropped');
    (client as any).failRecoveryReattach('recovering-1', call);

    expect(call.endForReconnectionTimeout).toHaveBeenCalledTimes(1);
    expect(call.setDropped).not.toHaveBeenCalled();
  });
});
