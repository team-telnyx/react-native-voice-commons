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

const OFFLINE = { type: 'none', isConnected: false, isInternetReachable: false };
const WIFI = { type: 'wifi', isConnected: true, isInternetReachable: true };

function buildCall(owner: any, callId: string) {
  const connection: any = {
    addListener: jest.fn(),
    send: jest.fn(),
    sendAndWait: jest.fn(),
    isConnected: true,
    callReportV2: owner,
  };
  return new Call({
    connection,
    options: { destinationNumber: 'b2' },
    sessionId: 'server-session',
    direction: 'outbound',
    callId,
    callState: 'active',
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
}

function setup() {
  const facts: V2Fact[] = [];
  const owner: any = {
    beginCall: jest.fn(async (callId: string) => `handle-${callId}`),
    submit: jest.fn(async (batch: V2Fact[]) => {
      facts.push(...batch);
    }),
    reportNetworkChanged: jest.fn(async () => undefined),
    shutdown: jest.fn(async () => undefined),
  };
  owner.reportError = jest.fn(async (input: any) => {
    facts.push({ kind: 'error', call_handle: input.callHandle, ...input });
  });
  owner.reportNetworkChanged = jest.fn(async (input: any) => {
    facts.push({ kind: 'networkChanged', call_handle: input.callHandle, ...input });
  });
  const client = new TelnyxRTC({ logLevel: 'warn', callReportV2: owner } as any);
  const call = buildCall(owner, 'call-1');
  (client as any).calls.set('call-1', call);
  return { client, call, facts };
}

async function flush() {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

const errors = (facts: V2Fact[]) => facts.filter((fact) => fact.kind === 'error') as any[];

describe('B2: netloss session errors are coded and stamped with the call', () => {
  test('going offline records 48001 once per offline transition on the live call', async () => {
    const { client, facts } = setup();
    (client as any).observeV2NetworkState(WIFI, true);
    (client as any).observeV2NetworkState(OFFLINE, false);
    (client as any).observeV2NetworkState(OFFLINE, false);
    (client as any).observeV2NetworkState(WIFI, false);
    await flush();

    const offline = errors(facts).filter((error) => error.code === '48001');
    expect(offline).toHaveLength(1);
    expect(offline[0]).toEqual(
      expect.objectContaining({
        callHandle: 'handle-call-1',
        name: 'NETWORK_OFFLINE',
        message: 'Device is offline',
        isFatal: false,
      })
    );
  });

  test('the network-loss teardown of a connected socket records 45002', async () => {
    const { client, call, facts } = setup();
    (client as any).connection = { isConnected: true, close: jest.fn() };
    (client as any).onNetworkUnavailable();
    await flush();

    expect(call.state).toBe('dropped');
    const lost = errors(facts).filter((error) => error.code === '45002');
    expect(lost).toHaveLength(1);
    expect(lost[0]).toEqual(
      expect.objectContaining({
        callHandle: 'handle-call-1',
        name: 'WEBSOCKET_ERROR',
        message: 'Connection to server lost',
        isFatal: false,
      })
    );
    const lostAt = facts.findIndex((fact) => fact.kind === 'error');
    const recoveringAt = facts.findIndex(
      (fact) => fact.kind === 'callState' && (fact as any).state === 'recovering'
    );
    expect(recoveringAt).toBeGreaterThan(lostAt);
  });

  test('an established socket lost by error then close records 45002 once', async () => {
    const { client, facts } = setup();
    const connection = { isConnected: true };
    (client as any).sessionId = 'session';
    (client as any).observeV2SocketLost(connection);
    (client as any).observeV2SocketLost(connection);
    await flush();

    expect(errors(facts).filter((error) => error.code === '45002')).toHaveLength(1);
  });

  test('the recovery give-up records fatal 45003 before call_ended', async () => {
    const { call, facts } = setup();
    call.setDropped();
    call.endForReconnectionTimeout();
    call.endForReconnectionTimeout();
    await flush();

    const exhausted = errors(facts).filter((error) => error.code === '45003');
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toEqual(
      expect.objectContaining({ name: 'RECONNECTION_EXHAUSTED', isFatal: true })
    );
    const endedAt = facts.findIndex((fact) => fact.kind === 'callEndedWithCause');
    expect(endedAt).toBeGreaterThan(facts.indexOf(exhausted[0]));
  });

  test('without a live call no session error is reported', async () => {
    const { client, call, facts } = setup();
    call.hangup();
    await flush();
    const before = errors(facts).length;
    (client as any).observeV2NetworkState(OFFLINE, false);
    await flush();
    expect(errors(facts).length).toBe(before);
  });
});
