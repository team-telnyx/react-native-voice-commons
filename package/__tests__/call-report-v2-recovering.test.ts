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
  default: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
}));
jest.mock('../lib/connection');
jest.mock('../lib/login-handler');
jest.mock('../lib/keep-alive-handler');

function buildCall(callState: Call['state'], isReattach = false, order: string[] = []) {
  const facts: V2Fact[] = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    submit: jest.fn(async (batch: V2Fact[]) => {
      facts.push(...batch);
      if (batch.some((fact) => fact.kind === 'callEndedWithCause')) order.push('ended');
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
    options: { destinationNumber: 'gap-3' },
    sessionId: 'server-session',
    direction: 'inbound',
    callId: 'call-1',
    callState,
    isReattach,
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  return { call, facts };
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

const states = (facts: V2Fact[]) =>
  facts.filter((fact) => fact.kind === 'callState').map((fact: any) => fact.state);
const ended = (facts: V2Fact[]) => facts.find((f) => f.kind === 'callEndedWithCause') as any;

describe('gap #3: JS recovering semantics', () => {
  test('the reattach leg goes recovering -> active, never requesting', async () => {
    const { call, facts } = buildCall('connecting', true);
    call.setConnecting();
    call.setActive();
    call.hangup();
    await flush();

    expect(states(facts)).toEqual(['recovering', 'active', 'hangup', 'destroy']);
    expect(ended(facts).last_state).toBe('active');
  });

  test('the replaced leg goes active -> recovering, then ends network_lost', async () => {
    const { call, facts } = buildCall('active');
    call.setDropped();
    await flush();
    expect(states(facts)).toEqual(['active']);

    await call.endV2ForAttachRecovery();
    await call.endV2ForAttachRecovery();

    expect(states(facts)).toEqual(['active', 'recovering']);
    expect(facts.filter((f) => f.kind === 'callEndedWithCause')).toHaveLength(1);
    expect(ended(facts)).toMatchObject({
      reason: 'network_lost',
      initiator: 'sdk:attach-recovery',
      last_state: 'active',
      answered: true,
    });
    // Telemetry only: the public state is untouched (no BYE, no `ended`).
    expect(call.state).toBe('dropped');
  });

  test('the client ends the replaced leg before the replacement leg is created', async () => {
    jest.useFakeTimers();
    const order: string[] = [];
    const client = new TelnyxRTC({ logLevel: 'warn' });
    const { call } = buildCall('active', false, order);
    client.calls.set('call-1', call);
    call.setDropped();
    const attached: any = {
      callId: 'call-1',
      state: 'connecting',
      on: jest.fn(),
      off: jest.fn(),
      answerAttach: jest.fn().mockResolvedValue(undefined),
      disposePeer: jest.fn(),
    };
    const create = jest.spyOn(Call, 'createInboundCall').mockImplementation(async () => {
      order.push('create');
      return attached;
    });
    (client as any).connection = {};
    (client as any).sessionId = 'session-id';

    await (client as any).handleCallAttach({
      params: { callID: 'call-1', sdp: 'remote-sdp', caller_id_number: '+1', dialogParams: {} },
    });

    expect(order).toEqual(['ended', 'create']);
    expect(client.calls.get('call-1')).toBe(attached);
    create.mockRestore();
    jest.useRealTimers();
  });
});
