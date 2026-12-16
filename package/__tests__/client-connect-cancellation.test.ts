import AsyncStorage from '@react-native-async-storage/async-storage';
import { TelnyxRTC } from '../lib/client';
import { Connection } from '../lib/connection';

let mockResolvePushState: ((value: string | null) => void) | undefined;
let mockLoginImplementation:
  | ((options: unknown, onSessionId?: (sessionId: string) => void) => Promise<string | null>)
  | undefined;

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest.fn(() => Promise.resolve({ isInternetReachable: true, type: 'wifi' })),
    addEventListener: jest.fn(() => jest.fn()),
  },
  addEventListener: jest.fn(() => jest.fn()),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(
      () =>
        new Promise<string | null>((resolve) => {
          mockResolvePushState = resolve;
        })
    ),
    setItem: jest.fn(() => Promise.resolve()),
    removeItem: jest.fn(() => Promise.resolve()),
  },
}));

jest.mock('../lib/connection', () => ({
  Connection: jest.fn(() => ({
    _client: null,
    isConnected: true,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    close: jest.fn(),
    setCallReportV2Context: jest.fn(),
  })),
}));

jest.mock('../lib/login-handler', () => ({
  LoginHandler: jest.fn(() => ({
    login: jest.fn((options, onSessionId) =>
      mockLoginImplementation
        ? mockLoginImplementation(options, onSessionId)
        : Promise.resolve('sessid')
    ),
    setAttachCall: jest.fn(),
    setFromPush: jest.fn(),
    setReconnecting: jest.fn(),
    cancelPendingLogin: jest.fn(),
  })),
}));

jest.mock('../lib/keep-alive-handler', () => ({
  KeepAliveHandler: jest.fn(() => ({
    start: jest.fn(),
    stop: jest.fn(),
  })),
}));

describe('TelnyxRTC connect cancellation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolvePushState = undefined;
    mockLoginImplementation = undefined;
  });

  it('installs the login response session ID before the remaining login flow completes', async () => {
    let finishLogin: ((sessionId: string) => void) | undefined;
    mockLoginImplementation = (_options, onSessionId) => {
      onSessionId?.('early-sessid');
      return new Promise<string>((resolve) => {
        finishLogin = resolve;
      });
    };

    const owner = {
      configureSip: jest.fn().mockResolvedValue(undefined),
      resumeTelemetry: jest.fn().mockResolvedValue(undefined),
      submit: jest.fn().mockResolvedValue(undefined),
    };
    const client = new TelnyxRTC({
      login: 'sip-user',
      password: 'sip-password',
      callReportV2: owner as any,
    });
    const connectResult = client.connect();

    await Promise.resolve();
    mockResolvePushState?.(null);
    for (let index = 0; index < 5; index += 1) {
      await Promise.resolve();
    }

    expect(client.sessionId).toBe('early-sessid');
    const connection = (Connection as jest.Mock).mock.results[0].value;
    expect(connection.setCallReportV2Context).toHaveBeenCalledWith(
      1,
      'early-sessid',
      'sip_credentials'
    );

    finishLogin?.('early-sessid');
    await connectResult;
  });

  it('does not create a WebSocket when disconnect cancels a pre-socket connect', async () => {
    const client = new TelnyxRTC({ login: 'sip-user', password: 'sip-password' });
    const connectResult = client.connect().then(
      () => undefined,
      (error: Error) => error
    );

    await Promise.resolve();

    expect(AsyncStorage.getItem).toHaveBeenCalledWith('@telnyx_push_state');
    expect(Connection).not.toHaveBeenCalled();

    client.disconnect();
    mockResolvePushState?.(null);

    const connectError = await connectResult;
    expect(connectError).toBeInstanceOf(Error);
    expect(connectError?.message).toBe('TelnyxRTC connection has been canceled');
    expect(Connection).not.toHaveBeenCalled();
  });
});

test('explicit disconnect suspends telemetry and cancels late authentication resume', async () => {
  let finishAuth!: () => void;
  const owner = {
    configureSip: jest.fn().mockResolvedValue(undefined),
    submit: jest.fn().mockResolvedValue(undefined),
    suspendTelemetry: jest.fn().mockResolvedValue(undefined),
    resumeTelemetry: jest.fn().mockResolvedValue(undefined),
  };
  const client = new TelnyxRTC({ login: 'user', password: 'password', callReportV2: owner as any });
  expect(owner.configureSip).not.toHaveBeenCalled(); // Construction isn't a signaling login attempt.
  owner.configureSip.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishAuth = resolve;
      })
  );
  const connecting = client.connect().catch(() => {});
  client.disconnect();
  // The account is configured after the login context (nextLogin) is announced.
  for (let i = 0; i < 20 && !finishAuth; i++) await Promise.resolve();
  finishAuth();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(owner.suspendTelemetry).toHaveBeenCalledTimes(1);
  expect(owner.resumeTelemetry).not.toHaveBeenCalled();
  mockResolvePushState?.(null);
  await connecting;
});

test('Call Report V2 announces the login context before configuring the account; the login frame uses that RPC id', async () => {
  const owner = {
    nextLogin: jest.fn().mockResolvedValue(undefined),
    configureSip: jest.fn().mockResolvedValue(undefined),
    resumeTelemetry: jest.fn().mockResolvedValue(undefined),
    submit: jest.fn().mockResolvedValue(undefined),
  };
  const client = new TelnyxRTC({ login: 'user', password: 'password', callReportV2: owner as any });
  const connecting = client.connect().catch(() => {});
  for (let i = 0; i < 20 && !owner.configureSip.mock.calls.length; i++) await Promise.resolve();
  expect(owner.nextLogin).toHaveBeenCalledTimes(1);
  expect(owner.configureSip).toHaveBeenCalledTimes(1);
  expect(owner.nextLogin.mock.invocationCallOrder[0]).toBeLessThan(
    owner.configureSip.mock.invocationCallOrder[0]
  );
  const rpcId = owner.nextLogin.mock.calls[0][1];
  expect(rpcId).toEqual(expect.any(String));
  mockResolvePushState?.(null);
  await connecting;
  const { LoginHandler } = jest.requireMock('../lib/login-handler');
  const handler = (LoginHandler as jest.Mock).mock.results.at(-1)!.value;
  expect(handler.login.mock.calls[0][2]).toBe(rpcId);
});
