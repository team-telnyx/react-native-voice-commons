import { Call } from '../lib/call';
import type { V2Fact } from '../lib/call-report-v2';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

const buildCall = (isReattach: boolean | undefined) => {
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
    direction: 'inbound',
    callId: 'call-1',
    callState: 'ringing',
    ...(isReattach === undefined ? {} : { isReattach }),
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  const peer = { getPeerConnection: () => null, close: jest.fn() };
  (call as any).peer = peer;
  return { call, peer, owner, facts };
};

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('callStarted reattach flag', () => {
  test('a reattached call opens its V2 session with isReattach: true', async () => {
    const { facts } = buildCall(true);
    await flush();

    const started = facts.find((fact) => fact.kind === 'callStarted') as any;
    expect(started).toBeTruthy();
    expect(started.direction).toBe('inbound');
    expect(started.isReattach).toBe(true);
  });

  test('an ordinary inbound call reports isReattach: false', async () => {
    const { facts } = buildCall(false);
    await flush();

    const started = facts.find((fact) => fact.kind === 'callStarted') as any;
    expect(started).toBeTruthy();
    expect(started.isReattach).toBe(false);
  });

  test('the flag is omitted from callStarted when no isReattach option is given', async () => {
    const { facts } = buildCall(undefined);
    await flush();

    const started = facts.find((fact) => fact.kind === 'callStarted') as any;
    expect(started).toBeTruthy();
    expect(started.isReattach).toBe(false);
  });
});
