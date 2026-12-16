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

let netInfoListener: ((state: Record<string, unknown>) => void) | null = null;
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest
      .fn()
      .mockResolvedValue({ type: 'wifi', isConnected: true, isInternetReachable: true }),
    addEventListener: jest.fn((listener: (state: Record<string, unknown>) => void) => {
      netInfoListener = listener;
      return jest.fn();
    }),
  },
  fetch: jest
    .fn()
    .mockResolvedValue({ type: 'wifi', isConnected: true, isInternetReachable: true }),
  addEventListener: jest.fn((listener: (state: Record<string, unknown>) => void) => {
    netInfoListener = listener;
    return jest.fn();
  }),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../lib/connection', () => ({
  Connection: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    off: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    close: jest.fn(),
    isConnected: true,
  })),
}));

import log from 'loglevel';
import {
  CallReportV2Client,
  V2LogBudget,
  V2_LOG_CHATTY_BURST_LINES,
  v2ResetLogBudget,
} from '../lib/call-report-v2';
import { TelnyxRTC } from '../lib/client';

const options = {
  nativeClientKey: 'mirror-tests',
  sdkInstanceId: 'sdk-instance',
  loginType: 'sip_credentials' as const,
};

const netStates = () =>
  mockExecute.mock.calls
    .map(([text]) => JSON.parse(text))
    .filter((c) => c.operation === 'submit')
    .flatMap((c) => c.facts);

async function settleV2() {
  await new Promise((resolve) => setTimeout(resolve, 25));
  await new Promise((resolve) => setTimeout(resolve, 25));
  for (let i = 0; i < 400; i++) await Promise.resolve();
}

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

afterEach(() => {
  netInfoListener = null;
});

describe('SDK log mirror', () => {
  test('warn and error lines mirror into the V2 log family, bounded and redacted', async () => {
    const client = new CallReportV2Client(options);
    log.warn('[Test] something degraded', new Error('the cause'));
    log.error('[Test] hard failure', { hidden: 'never serialized' });
    await settleV2();
    const entries = netStates().filter((f) => f.kind === 'logEntry');
    expect(entries).toEqual([
      expect.objectContaining({
        kind: 'logEntry',
        level: 'warn',
        message: '[Test] something degraded the cause',
      }),
      expect.objectContaining({ kind: 'logEntry', level: 'error', message: '[Test] hard failure' }),
    ]);
    void client.shutdown();
  });

  test('oversized lines truncate instead of failing the submit batch', async () => {
    const client = new CallReportV2Client(options);
    log.warn('[Test] ' + 'x'.repeat(9000));
    await settleV2();
    const entry = netStates().find((f) => f.kind === 'logEntry');
    expect(entry.message.length).toBe(4096);
    void client.shutdown();
  });

  test('debug and info lines mirror too (JS forwardSdkLog levels)', async () => {
    v2ResetLogBudget();
    const previous = log.getLevel();
    log.setLevel('debug');
    const client = new CallReportV2Client(options);
    log.debug('[Peer] ICE gathering state changed');
    log.info('[Call] answer sent');
    await settleV2();
    const entries = netStates().filter((f) => f.kind === 'logEntry');
    expect(entries).toEqual([
      expect.objectContaining({ level: 'debug', message: '[Peer] ICE gathering state changed' }),
      expect.objectContaining({ level: 'info', message: '[Call] answer sent' }),
    ]);
    log.setLevel(previous);
    await client.shutdown();
  });

  test('a level the app disabled never reaches the mirror', async () => {
    v2ResetLogBudget();
    const previous = log.getLevel();
    log.setLevel('warn');
    const client = new CallReportV2Client(options);
    log.debug('[Test] hidden debug');
    log.info('[Test] hidden info');
    await settleV2();
    expect(netStates().filter((f) => f.kind === 'logEntry')).toEqual([]);
    log.setLevel(previous);
    await client.shutdown();
  });

  test('chatty levels are capped; warn and error always travel', async () => {
    v2ResetLogBudget(() => 1000); // frozen clock: no refill
    const previous = log.getLevel();
    log.setLevel('debug');
    const client = new CallReportV2Client(options);
    // Batches of 25 stay under the bridge's own in-flight data cap.
    for (let i = 0; i < V2_LOG_CHATTY_BURST_LINES + 50; i++) {
      log.debug(`[Test] line ${i}`);
      if (i % 25 === 24) await settleV2();
    }
    log.warn('[Test] still reported');
    await settleV2();
    const entries = netStates().filter((f) => f.kind === 'logEntry');
    expect(entries.filter((e) => e.level === 'debug')).toHaveLength(V2_LOG_CHATTY_BURST_LINES);
    expect(entries.filter((e) => e.level === 'warn')).toHaveLength(1);
    log.setLevel(previous);
    v2ResetLogBudget();
    await client.shutdown();
  });

  test('the budget refills with time and bounds bytes', () => {
    let now = 0;
    const budget = new V2LogBudget(() => now);
    expect(budget.take(200 * 1024)).toBe(false); // larger than the byte burst
    for (let i = 0; i < V2_LOG_CHATTY_BURST_LINES; i++) expect(budget.take(10)).toBe(true);
    expect(budget.take(10)).toBe(false);
    now += 1000; // 1 s -> 20 more lines
    for (let i = 0; i < 20; i++) expect(budget.take(10)).toBe(true);
    expect(budget.take(10)).toBe(false);
  });

  test('a shut-down owner stops mirroring', async () => {
    const client = new CallReportV2Client(options);
    await settleV2();
    await client.shutdown();
    const before = mockExecute.mock.calls.length;
    log.warn('[Test] after shutdown');
    await settleV2();
    expect(mockExecute.mock.calls.length).toBe(before);
  });
});

describe('network_changed observations', () => {
  test('NetInfo state changes map to network_type, online and none when offline', async () => {
    const client = new TelnyxRTC({
      login_token: 'token',
      callReportV2: new CallReportV2Client(options),
    });
    await settleV2();
    // A type change while reachable schedules a 1.5 s reconnect timer; keep it from
    // outliving the test (it would log after Jest tears the file down). Plain
    // assignment, not a spy: restored spies would be live again when the timer fires.
    (client as any).onNetworkAvailable = () => {};

    const observe = (state: Record<string, unknown>) => (client as any).onNetInfoStateChange(state);
    observe({ type: 'cellular', isConnected: true, isInternetReachable: true });
    observe({ type: 'none', isConnected: false, isInternetReachable: false });
    observe({ type: 'bluetooth', isConnected: true, isInternetReachable: null });
    observe({ type: 'vpn', isConnected: true, isInternetReachable: true });
    await settleV2();

    const facts = netStates().filter((f) => f.kind === 'networkChanged');
    expect(facts).toEqual([
      expect.objectContaining({
        kind: 'networkChanged',
        network_type: 'wifi',
        online: true,
        initial: true,
      }),
      expect.objectContaining({
        kind: 'networkChanged',
        network_type: 'cellular',
        online: true,
        connection_type: 'cellular',
        trigger: 'netinfo',
      }),
      expect.objectContaining({
        kind: 'networkChanged',
        network_type: 'none',
        online: false,
        initial: false,
      }),
      expect.objectContaining({
        kind: 'networkChanged',
        network_type: 'unknown',
        online: true,
        connection_type: 'bluetooth',
      }),
      expect.objectContaining({
        kind: 'networkChanged',
        network_type: 'vpn',
        online: true,
        connection_type: 'vpn',
      }),
    ]);
    void client.disconnect();
  });

  test('the first fetched state is marked initial', async () => {
    const client = new TelnyxRTC({
      login_token: 'token',
      callReportV2: new CallReportV2Client(options),
    });
    await settleV2();
    const initial = netStates().filter((f) => f.kind === 'networkChanged');
    expect(initial).toEqual([
      expect.objectContaining({
        kind: 'networkChanged',
        network_type: 'wifi',
        online: true,
        initial: true,
      }),
    ]);
    void client.disconnect();
  });
});
