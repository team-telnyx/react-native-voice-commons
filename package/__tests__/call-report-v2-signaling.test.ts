import type { V2Fact } from '../lib/call-report-v2';
const mockCallbacks: Record<string, (...args: any[]) => void> = {};
const mockSocket = {
  onOpen: (fn: () => void) => {
    mockCallbacks.open = fn;
  },
  onClose: (fn: () => void) => {
    mockCallbacks.close = fn;
  },
  onError: (fn: (error: string) => void) => {
    mockCallbacks.error = fn;
  },
  onMessage: (fn: (text: string) => void) => {
    mockCallbacks.message = fn;
  },
  connect: jest.fn().mockResolvedValue(undefined),
  send: jest.fn(),
  close: jest.fn(() => mockCallbacks.close()),
  removeOnOpenListener: jest.fn(),
  removeOnCloseListener: jest.fn(),
  removeOnErrorListener: jest.fn(),
  removeOnMessageListener: jest.fn(),
};
jest.mock('../lib/signaling-socket', () => ({ createSignalingSocket: () => mockSocket }));
jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));
// Include extension to bypass the repository's ordinary Connection test double.
const { Connection } = jest.requireActual('../lib/connection.ts');
beforeEach(() => jest.clearAllMocks());

test('real Connection reports starting/open, transmitted instance ID, inbound and explicit close exactly once', async () => {
  const facts: V2Fact[] = [];
  const owner = {
    sdkInstanceId: 'actual-instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
    updateSignalingContext: jest.fn().mockResolvedValue(undefined),
  };
  const connection = new Connection(undefined, 'production', owner);
  expect(facts.map((f) => f.kind)).toEqual(['socketStarting']);
  mockCallbacks.open();
  connection.send({ method: 'login', params: { login: 'user', passwd: 'secret' } });
  const actual = JSON.parse(mockSocket.send.mock.calls[0][0]);
  expect(actual.params.sdk_instance_id).toBe('actual-instance');
  expect(facts.find((f) => f.kind === 'signalingFrame')).toMatchObject({
    outbound: true,
    text: mockSocket.send.mock.calls[0][0],
  });
  connection.setCallReportV2Context(1, 'confirmed-session', 'sip_credentials');
  mockCallbacks.message(
    JSON.stringify({ voice_sdk_id: 'per-connection-voice', method: 'telnyx_rtc.clientReady' })
  );
  expect(owner.updateSignalingContext).toHaveBeenLastCalledWith(
    1,
    'per-connection-voice',
    'confirmed-session',
    'sip_credentials'
  );
  connection.close();
  connection.close();
  expect(facts.filter((f) => f.kind === 'socketClosed')).toHaveLength(1);
  expect(facts.find((f) => f.kind === 'socketClosed')).toMatchObject({
    byClient: true,
    code: 1000,
    reason: 'client_disconnect',
    failed: false,
  });
  expect(facts.filter((f) => f.kind === 'signalingFrame')).toHaveLength(2);
});

test('every real login method is stamped with sdk_instance_id; other frames are untouched', () => {
  const facts: V2Fact[] = [];
  const owner = {
    sdkInstanceId: 'instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
    updateSignalingContext: jest.fn().mockResolvedValue(undefined),
  };
  const connection = new Connection(undefined, 'production', owner);
  mockCallbacks.open();
  connection.send({ method: 'anonymous_login', params: { login_token: 'token' } });
  expect(JSON.parse(mockSocket.send.mock.calls[0][0]).params.sdk_instance_id).toBe('instance');
  connection.send({ method: 'telnyx_rtc.invite', params: { callID: 'c' } });
  expect(JSON.parse(mockSocket.send.mock.calls[1][0]).params.sdk_instance_id).toBeUndefined();
  connection.send({ method: 'login' });
  expect(JSON.parse(mockSocket.send.mock.calls[2][0])).toEqual({ method: 'login' });
  connection.send('raw frame text');
  expect(mockSocket.send.mock.calls[3][0]).toBe('"raw frame text"');
  connection.close();
});

test('failed writes do not claim a sent frame; malformed inbound remains native-sanitized data', () => {
  const facts: V2Fact[] = [];
  const owner = {
    sdkInstanceId: 'instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
  };
  const connection = new Connection(undefined, 'production', owner);
  mockCallbacks.open();
  mockSocket.send.mockImplementationOnce(() => {
    throw new Error('transport down');
  });
  connection.send({ method: 'telnyx_rtc.ping' });
  expect(facts.filter((f) => f.kind === 'signalingFrame')).toHaveLength(0);
  mockCallbacks.message('not json');
  expect(facts.find((f) => f.kind === 'signalingFrame')).toMatchObject({
    text: 'not json',
    outbound: false,
  });
  connection.close();
});

test('a NetInfo-forced teardown reports socket_closed as network, not client', () => {
  const facts: V2Fact[] = [];
  const owner = {
    sdkInstanceId: 'instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
    updateSignalingContext: jest.fn().mockResolvedValue(undefined),
  };
  const connection = new Connection(undefined, 'production', owner);
  mockCallbacks.open();
  connection.close({ closedByNetwork: true });
  connection.close({ closedByNetwork: true });
  const closed = facts.filter((f) => f.kind === 'socketClosed');
  expect(closed).toHaveLength(1);
  expect(closed[0]).toMatchObject({ byClient: false, failed: true, code: null, reason: null });
});

test('onNetworkUnavailable closes the signaling connection as network-driven; explicit disconnect stays client', () => {
  const { TelnyxRTC } = jest.requireActual('../lib/client.ts');
  const client = new TelnyxRTC({ login_token: 'token' });
  const close = jest.fn();
  (client as any).connection = { close, removeAllListeners: jest.fn() };
  (client as any).onNetworkUnavailable();
  expect(close).toHaveBeenCalledWith({ closedByNetwork: true });
  expect((client as any).networkLossTeardown).toBe(false);
  (client as any).cancelReconnectionTimer();

  const close2 = jest.fn();
  (client as any).connection = { close: close2, removeAllListeners: jest.fn() };
  client.disconnect();
  expect(close2).toHaveBeenCalledWith({ closedByNetwork: false });
});

describe('socket_closed extra.was_clean (RN Android WebSocket close vs error)', () => {
  const ownerWith = (facts: V2Fact[]) => ({
    sdkInstanceId: 'actual-instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
    updateSignalingContext: jest.fn().mockResolvedValue(undefined),
  });

  test('a server close without an error is a clean close', () => {
    const facts: V2Fact[] = [];
    new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.open();
    mockCallbacks.close();
    expect(facts.find((f) => f.kind === 'socketClosed')).toMatchObject({
      payload_extra: { was_clean: true },
    });
  });

  test('an error-ended open socket is not clean', () => {
    const facts: V2Fact[] = [];
    new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.open();
    mockCallbacks.error('reset');
    expect(facts.find((f) => f.kind === 'socketClosed')).toMatchObject({
      payload_extra: { was_clean: false },
    });
  });

  test('a client close carries no was_clean (the handshake has not finished)', () => {
    const facts: V2Fact[] = [];
    const connection = new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.open();
    connection.close();
    expect(facts.find((f) => f.kind === 'socketClosed')!.payload_extra).toBeUndefined();
  });
});

describe('socket_closed close_code and reason (JS socketEnded CloseEvent, native #903)', () => {
  const ownerWith = (facts: V2Fact[]) => ({
    sdkInstanceId: 'actual-instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
    updateSignalingContext: jest.fn().mockResolvedValue(undefined),
  });

  test('a server close frame reports its code and reason (native e9bb9141)', () => {
    const facts: V2Fact[] = [];
    new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.open();
    mockCallbacks.close({ code: 4014, reason: 'gateway_down' });
    const closed = facts.filter((f) => f.kind === 'socketClosed');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      code: 4014,
      reason: 'gateway_down',
      byClient: false,
      failed: false,
      payload_extra: { was_clean: true },
    });
  });

  test('an empty close reason is absent; a close event without a code has none', () => {
    const facts: V2Fact[] = [];
    new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.open();
    mockCallbacks.close({ reason: '' });
    expect(facts.find((f) => f.kind === 'socketClosed')).toMatchObject({
      code: null,
      reason: null,
    });
  });

  test("a client close reports the client's own close: 1000 client_disconnect", () => {
    const facts: V2Fact[] = [];
    const connection = new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.open();
    connection.close();
    expect(facts.find((f) => f.kind === 'socketClosed')).toMatchObject({
      code: 1000,
      reason: 'client_disconnect',
      byClient: true,
      failed: false,
    });
  });

  test('a socket that never opened stays socket_failed (1006), never socket_closed', () => {
    const facts: V2Fact[] = [];
    new Connection(undefined, 'production', ownerWith(facts));
    mockCallbacks.close({ code: 1006, reason: 'refused' });
    expect(facts.filter((f) => f.kind === 'socketClosed')).toHaveLength(0);
    expect(facts.find((f) => f.kind === 'socketFailed')).toMatchObject({ close_code: 1006 });
  });
});
