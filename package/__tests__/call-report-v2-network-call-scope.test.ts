const mockExecute = jest.fn();
jest.mock(
  'react-native-nitro-modules',
  () => ({ NitroModules: { createHybridObject: () => ({ execute: mockExecute }) } }),
  { virtual: true }
);

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest.fn().mockResolvedValue({ type: 'wifi', isConnected: true }),
    addEventListener: jest.fn(() => jest.fn()),
  },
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
    addListener: jest.fn(),
    removeListener: jest.fn(),
    close: jest.fn(),
    isConnected: true,
  })),
}));

import { Call } from '../lib/call';
import { CallReportV2Client } from '../lib/call-report-v2';
import { TelnyxRTC } from '../lib/client';

const HANDLE = 'call-handle-1';
const OFFLINE = { type: 'none', isConnected: false, isInternetReachable: false };
const WIFI = { type: 'wifi', isConnected: true, isInternetReachable: true };
const CELLULAR = { type: 'cellular', isConnected: true, isInternetReachable: true };

const submitted = () =>
  mockExecute.mock.calls
    .map(([text]) => JSON.parse(text))
    .filter((c) => c.operation === 'submit')
    .flatMap((c) => c.facts);

const network = (client: TelnyxRTC, state: object) =>
  (client as any).observeV2NetworkState(state, false);

async function settleV2() {
  for (let round = 0; round < 3; round++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (let i = 0; i < 200; i++) await Promise.resolve();
  }
}

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) => {
    const operation = JSON.parse(text).operation;
    if (operation === 'configure') return JSON.stringify('session-handle');
    if (operation === 'beginCall') return JSON.stringify(HANDLE);
    return JSON.stringify(null);
  });
});

function clientWithCall() {
  const owner = new CallReportV2Client({
    nativeClientKey: 'b1-tests',
    sdkInstanceId: 'sdk-instance',
    loginType: 'sip_credentials',
  });
  const client = new TelnyxRTC({ login_token: 'token', callReportV2: owner });
  const connection: any = { addListener: jest.fn(), send: jest.fn(), callReportV2: owner };
  const call = new Call({
    connection,
    options: { destinationNumber: 'b1' },
    sessionId: 'server-session',
    direction: 'outbound',
    callId: 'call-1',
    callState: 'active',
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  (client as any).calls.set('call-1', call);
  return { client, call };
}

describe('B1: network_changed is call-scoped while a call is up', () => {
  test('offline and online during a call carry the live call handle', async () => {
    const { client } = clientWithCall();
    await settleV2();
    network(client, OFFLINE);
    network(client, WIFI);
    await settleV2();

    const changes = submitted().filter((f) => f.kind === 'networkChanged' && !f.initial);
    expect(changes).toEqual([
      expect.objectContaining({ call_handle: HANDLE, network_type: 'none', online: false }),
      expect.objectContaining({ call_handle: HANDLE, network_type: 'wifi', online: true }),
    ]);
    void client.disconnect();
  });

  test('the NetInfo offline path stamps the change while the call stays active', async () => {
    const { client } = clientWithCall();
    await settleV2();
    (client as any).onNetInfoStateChange(OFFLINE);
    await settleV2();

    const facts = submitted().filter((f) => f.call_handle === HANDLE || f.callHandle === HANDLE);
    const offline = facts.findIndex((f) => f.kind === 'networkChanged' && f.online === false);
    expect(offline).toBeGreaterThanOrEqual(0);
    // Gap #3: JS moves the leg to recovering only at the reattach, never on the drop.
    expect(facts.some((f) => f.kind === 'callState' && f.state === 'recovering')).toBe(false);
    void client.disconnect();
  });

  test('without an open call report the change stays SDK-wide', async () => {
    const { client, call } = clientWithCall();
    await settleV2();
    call.hangup();
    await settleV2();
    network(client, CELLULAR);
    await settleV2();

    const changes = submitted().filter((f) => f.kind === 'networkChanged');
    const cellular = changes.filter((f) => f.network_type === 'cellular');
    expect(cellular).toHaveLength(1);
    expect(cellular[0].call_handle).toBeUndefined();
    void client.disconnect();
  });
});
