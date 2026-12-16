/**
 * JS parity (BaseSession auto-reconnect; native Android #903 c069b635): while NetInfo reports
 * the host offline the client keeps making real signaling connect attempts with the JS
 * backoff, each failed attempt ending as one socket_failed (will_retry while the chain
 * continues), and a connect started offline completes once the network returns.
 */
import { TelnyxRTC } from '../lib/client';
import { Connection } from '../lib/connection';
import {
  netInfoOnline,
  reconnectDelayMs,
  OFFLINE_RETRY_MAX_ATTEMPTS,
} from '../lib/reconnect-backoff';

type Listener = (...args: unknown[]) => void;

interface FakeConnection {
  _client: unknown;
  isConnected: boolean;
  v2Socket: { attempt?: number; willRetry?: () => boolean; online?: () => boolean | undefined };
  listeners: Map<string, Listener[]>;
  addListener: jest.Mock;
  removeListener: jest.Mock;
  close: jest.Mock;
  setCallReportV2Context: jest.Mock;
  emit: (event: string, ...args: unknown[]) => void;
}

const mockConnections: FakeConnection[] = [];
let mockNetInfoListener: ((state: unknown) => void) | undefined;

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest.fn(() => new Promise(() => undefined)),
    addEventListener: jest.fn((listener: (state: unknown) => void) => {
      mockNetInfoListener = listener;
      return jest.fn();
    }),
  },
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(() => Promise.resolve(null)),
    setItem: jest.fn(() => Promise.resolve()),
    removeItem: jest.fn(() => Promise.resolve()),
  },
}));

jest.mock('../lib/connection', () => ({
  Connection: jest.fn((_id: unknown, _env: unknown, _v2: unknown, v2Socket: unknown) => {
    const listeners = new Map<string, Listener[]>();
    const connection = {
      _client: null,
      isConnected: false,
      v2Socket: v2Socket as FakeConnection['v2Socket'],
      listeners,
      addListener: jest.fn((event: string, listener: Listener) => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      }),
      removeListener: jest.fn((event: string, listener: Listener) => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((candidate) => candidate !== listener)
        );
      }),
      close: jest.fn(),
      setCallReportV2Context: jest.fn(),
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
      },
    };
    mockConnections.push(connection);
    return connection;
  }),
}));

jest.mock('../lib/login-handler', () => {
  const LoginHandler: any = jest.fn(() => ({
    login: jest.fn(() => Promise.resolve('sessid')),
    setAttachCall: jest.fn(),
    setFromPush: jest.fn(),
    setReconnecting: jest.fn(),
    cancelPendingLogin: jest.fn(),
  }));
  LoginHandler.persistedSessionId = jest.fn(() => null);
  return { LoginHandler };
});

jest.mock('../lib/keep-alive-handler', () => ({
  KeepAliveHandler: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
}));

const OFFLINE = { type: 'wifi', isConnected: true, isInternetReachable: false, details: {} };
const ONLINE = { type: 'wifi', isConnected: true, isInternetReachable: true, details: {} };

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

/** Ends the latest socket attempt like a never-opened WebSocket: error, and its will_retry. */
function failLatestSocket(): boolean {
  const connection = mockConnections[mockConnections.length - 1];
  const willRetry = connection.v2Socket.willRetry?.() === true;
  connection.emit('telnyx.socket.error', { type: 'error' });
  return willRetry;
}

function openLatestSocket(): void {
  const connection = mockConnections[mockConnections.length - 1];
  connection.isConnected = true;
  connection.emit('telnyx.socket.open');
}

describe('reconnect-backoff', () => {
  it('follows the JS reconnectDelay schedule with a 30 s cap and ±25% jitter', () => {
    expect(reconnectDelayMs(1, () => 0.5)).toBe(1000);
    expect(reconnectDelayMs(2, () => 0.5)).toBe(2000);
    expect(reconnectDelayMs(5, () => 0.5)).toBe(16000);
    expect(reconnectDelayMs(9, () => 0.5)).toBe(30000);
    expect(reconnectDelayMs(1, () => 0)).toBe(750);
    expect(reconnectDelayMs(1, () => 1)).toBe(1250);
  });

  it('reads NetInfo reachability like the SDK network-loss condition', () => {
    expect(netInfoOnline(OFFLINE)).toBe(false);
    expect(netInfoOnline({ isConnected: false })).toBe(false);
    expect(netInfoOnline(ONLINE)).toBe(true);
    expect(netInfoOnline({ isConnected: true, isInternetReachable: null })).toBe(true);
    expect(netInfoOnline(undefined)).toBeNull();
  });
});

describe('TelnyxRTC offline socket retry', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    mockConnections.length = 0;
    mockNetInfoListener = undefined;
    (Connection as unknown as jest.Mock).mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('a connect started offline retries with the JS backoff and completes once the network returns', async () => {
    const client = new TelnyxRTC({ login: 'sip-user', password: 'sip-password' });
    const ready = jest.fn();
    client.on('telnyx.client.ready', ready);
    const clientErrors = jest.fn();
    client.on('telnyx.client.error', clientErrors);

    const connected = client.connect().then(
      () => 'done',
      (error: Error) => error
    );
    // The host goes offline while the connect loads its push state: the connect is not
    // canceled (the RNP-2 hang: "TelnyxRTC connection has been canceled").
    mockNetInfoListener?.(OFFLINE);
    await flush();
    expect(mockConnections).toHaveLength(1);

    // Attempt 1 fails offline: will_retry, then the JS reconnectDelay(1) = 1 s.
    expect(failLatestSocket()).toBe(true);
    await flush();
    expect(mockConnections[0].close).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(999);
    expect(mockConnections).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockConnections).toHaveLength(2);
    expect(mockConnections[1].v2Socket.attempt).toBe(2);

    // Attempt 2 fails: next try after reconnectDelay(2) = 2 s.
    expect(failLatestSocket()).toBe(true);
    await jest.advanceTimersByTimeAsync(1999);
    expect(mockConnections).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockConnections).toHaveLength(3);

    // Attempt 3 fails; the network returns during the 4 s backoff: the next attempt runs now.
    expect(failLatestSocket()).toBe(true);
    await flush();
    mockNetInfoListener?.(ONLINE);
    await flush();
    expect(mockConnections).toHaveLength(4);
    expect(mockConnections[3].v2Socket.attempt).toBe(4);

    openLatestSocket();
    await flush();
    await expect(connected).resolves.toBe('done');
    expect(clientErrors).not.toHaveBeenCalled();
  });

  it('bounds the offline chain at the JS attempt limit; the last attempt does not retry', async () => {
    const client = new TelnyxRTC({ login: 'sip-user', password: 'sip-password' });
    const connected = client.connect().then(
      () => 'done',
      (error: Error) => error
    );
    mockNetInfoListener?.(OFFLINE);
    await flush();

    const willRetry: boolean[] = [];
    for (let attempt = 1; attempt <= OFFLINE_RETRY_MAX_ATTEMPTS; attempt += 1) {
      expect(mockConnections).toHaveLength(attempt);
      willRetry.push(failLatestSocket());
      await flush();
      if (attempt < OFFLINE_RETRY_MAX_ATTEMPTS) {
        await jest.advanceTimersByTimeAsync(reconnectDelayMs(attempt));
      }
    }

    expect(willRetry).toEqual([...Array(OFFLINE_RETRY_MAX_ATTEMPTS - 1).fill(true), false]);
    const error = await connected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('WebSocket connection failed: error');
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockConnections).toHaveLength(OFFLINE_RETRY_MAX_ATTEMPTS);
  });

  it('an online socket failure still rejects at once without retrying (happy path unchanged)', async () => {
    const client = new TelnyxRTC({ login: 'sip-user', password: 'sip-password' });
    const connected = client.connect().then(
      () => 'done',
      (error: Error) => error
    );
    mockNetInfoListener?.(ONLINE);
    await flush();

    expect(failLatestSocket()).toBe(false);
    const error = await connected;
    expect((error as Error).message).toBe('WebSocket connection failed: error');
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockConnections).toHaveLength(1);
  });

  it('disconnect during the offline backoff cancels the connect without another attempt', async () => {
    const client = new TelnyxRTC({ login: 'sip-user', password: 'sip-password' });
    const connected = client.connect().then(
      () => 'done',
      (error: Error) => error
    );
    mockNetInfoListener?.(OFFLINE);
    await flush();
    failLatestSocket();
    await flush();

    client.disconnect();
    const error = await connected;
    expect((error as Error).message).toBe('TelnyxRTC connection has been canceled');
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockConnections).toHaveLength(1);
  });

  it('after a network loss on a live session it keeps attempting while offline, then recovers', async () => {
    const client = new TelnyxRTC({ login: 'sip-user', password: 'sip-password' });
    mockNetInfoListener?.(ONLINE);
    const connected = client.connect();
    await flush();
    openLatestSocket();
    await connected;
    expect(mockConnections).toHaveLength(1);

    // Network lost: the live socket is torn down, then offline attempts run with the backoff.
    mockNetInfoListener?.(OFFLINE);
    await flush();
    expect(mockConnections[0].close).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(reconnectDelayMs(1));
    expect(mockConnections).toHaveLength(2);
    expect(mockConnections[1].v2Socket.attempt).toBe(1);
    expect(failLatestSocket()).toBe(true);
    await flush();
    await jest.advanceTimersByTimeAsync(reconnectDelayMs(2));
    expect(mockConnections).toHaveLength(3);
    expect(mockConnections[2].v2Socket.attempt).toBe(2);
    expect(failLatestSocket()).toBe(true);
    await flush();

    // Network back: the pending attempt runs at once and the session is restored.
    mockNetInfoListener?.(ONLINE);
    await flush();
    expect(mockConnections).toHaveLength(4);
    openLatestSocket();
    await flush();
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockConnections).toHaveLength(4);
    client.disconnect();
  });
});
