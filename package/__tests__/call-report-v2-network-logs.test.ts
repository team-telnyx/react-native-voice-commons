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
import { CallReportV2Client } from '../lib/call-report-v2';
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
