import AsyncStorage from '@react-native-async-storage/async-storage';
import { TelnyxRTC } from '../lib/client';
import { Connection } from '../lib/connection';

// The package's jest config maps `../lib/login-handler` to a mock module. This
// suite exercises the real handler so the reconnect login can be asserted.
jest.mock('../lib/login-handler', () => jest.requireActual('../lib/login-handler.ts'));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn(() => jest.fn()),
  fetch: jest.fn(() =>
    Promise.resolve({
      type: 'wifi',
      isConnected: true,
      isInternetReachable: true,
      details: {},
    })
  ),
}));

jest.mock('../lib/connection', () => {
  class MockConnection {
    listeners: Record<string, Array<(...args: any[]) => void>> = {};
    sent: any[] = [];
    isConnected = true;
    closed = false;
    resolveLogin: ((response: any) => void) | null = null;
    rejectLogin: ((error: Error) => void) | null = null;

    constructor(
      public voiceSdkId?: string,
      public environment?: string
    ) {}

    addListener(event: string, listener: (...args: any[]) => void) {
      (this.listeners[event] ||= []).push(listener);
    }

    removeListener(event: string, listener: (...args: any[]) => void) {
      const listeners = this.listeners[event];
      if (!listeners) {
        return;
      }
      this.listeners[event] = listeners.filter((entry) => entry !== listener);
    }

    emit(event: string, ...args: any[]) {
      for (const listener of [...(this.listeners[event] || [])]) {
        listener(...args);
      }
    }

    close() {
      this.closed = true;
      this.isConnected = false;
      if (this.rejectLogin) {
        const reject = this.rejectLogin;
        this.rejectLogin = null;
        this.resolveLogin = null;
        reject(new Error('Connection closed'));
      }
    }

    send(message: any) {
      this.sent.push(message);
    }

    sendAndWait(message: any) {
      this.sent.push(message);
      if (message.method === 'login') {
        return new Promise((resolve, reject) => {
          this.resolveLogin = resolve;
          this.rejectLogin = reject;
        });
      }
      return Promise.resolve({
        id: message.id,
        result: { params: { state: 'REGED' }, sessid: 'server-session-id' },
        voice_sdk_id: 'voice-sdk-id',
      });
    }
  }

  return {
    Connection: jest.fn((...args: any[]) => new MockConnection(...args)),
  };
});

const SERVER_SESSION_ID = 'server-session-id';

async function flushPromises() {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

function getConnection(index: number): any {
  const connection = (Connection as unknown as jest.Mock).mock.results[index]?.value;
  if (!connection) {
    throw new Error(`Connection ${index} was not created`);
  }
  return connection;
}

function resolveLogin(connection: any, response: any) {
  if (!connection.resolveLogin) {
    throw new Error('No login request is pending');
  }
  const resolve = connection.resolveLogin;
  connection.resolveLogin = null;
  connection.rejectLogin = null;
  resolve(response);
}

const successfulLoginResponse = (id: unknown) => ({
  id,
  result: { message: 'logged in', sessid: SERVER_SESSION_ID },
  voice_sdk_id: 'voice-sdk-id',
});

const buildInviteEvent = (callId: string, sdp: string) => ({
  id: 12345,
  jsonrpc: '2.0',
  method: 'telnyx_rtc.invite',
  params: {
    callID: callId,
    callee_id_name: 'Callee',
    callee_id_number: '+15550001111',
    caller_id_name: 'Test Caller',
    caller_id_number: '+15551234567',
    dialogParams: { custom_headers: [] },
    display_direction: 'inbound',
    sdp,
    telnyx_leg_id: `telnyx-leg-${callId}`,
    telnyx_session_id: 'telnyx-session-id',
  },
  voice_sdk_id: 'voice-sdk-id',
});

const buildByeEvent = (callId: string) => ({
  id: 54321,
  jsonrpc: '2.0',
  method: 'telnyx_rtc.bye',
  params: {
    callID: callId,
    cause: 'NORMAL_CLEARING',
    causeCode: 16,
    dialogParams: { custom_headers: [] },
    sipCode: 487,
    sipReason: 'Request Terminated',
    sip_call_id: `sip-${callId}`,
  },
  voice_sdk_id: 'voice-sdk-id',
});

function deliverMessage(connection: any, message: unknown) {
  connection.emit('telnyx.socket.message', message);
}

function sentAnswerOn(connection: any) {
  return connection.sent.some((message: any) => message.method === 'telnyx_rtc.answer');
}

async function connectClient(client: TelnyxRTC): Promise<void> {
  const connectPromise = client.connect().then(
    () => undefined,
    (error: Error) => error
  );
  await flushPromises();

  const connection = getConnection(0);
  const loginMessage = connection.sent.find((message: any) => message.method === 'login');
  resolveLogin(connection, successfulLoginResponse(loginMessage.id));
  await flushPromises();
  connection.emit('telnyx.socket.message', { method: 'telnyx_rtc.clientReady' });
  await flushPromises();

  await expect(connectPromise).resolves.toBeUndefined();
}

describe('pending incoming call survives a network change (VSDK-1423)', () => {
  beforeEach(async () => {
    await (TelnyxRTC as any).pushStateOperation;
    jest.clearAllMocks();
    (AsyncStorage.getItem as jest.Mock).mockImplementation(() => Promise.resolve(null));
    (AsyncStorage.setItem as jest.Mock).mockResolvedValue(undefined);
    (AsyncStorage.removeItem as jest.Mock).mockResolvedValue(undefined);
  });

  it('keeps the ringing incoming call answerable across a network change', async () => {
    const client = new TelnyxRTC({ login_token: 'token', logLevel: 'error' });
    await connectClient(client);

    const firstConnection = getConnection(0);
    deliverMessage(firstConnection, buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();

    const call = client.getCall('pending-call-1');
    expect(call?.state).toBe('ringing');

    // The network changes (Wi-Fi off / Wi-Fi to cellular) while still ringing.
    (client as any).onNetworkUnavailable();
    await flushPromises();

    // The pending call must stay ringing: the caller is still ringing and the
    // INVITE has not been answered yet.
    expect(call.state).toBe('ringing');
    // The ringing call keeps its peer connection so the original INVITE offer
    // can still be answered once the network recovers.
    expect((call as any).peer).not.toBeNull();

    // The network recovers and the client reconnects.
    (client as any).onNetworkAvailable();
    await flushPromises();

    const reconnectConnection = getConnection(1);
    expect(reconnectConnection).not.toBe(firstConnection);
    const reconnectLoginMessage = reconnectConnection.sent.find(
      (message: any) => message.method === 'login'
    );
    expect(reconnectLoginMessage.params.reconnection).toBe(true);

    resolveLogin(reconnectConnection, successfulLoginResponse(reconnectLoginMessage.id));
    await flushPromises();
    deliverMessage(reconnectConnection, { method: 'telnyx_rtc.clientReady' });
    await flushPromises();

    // The gateway re-delivers the pending INVITE with the same call id.
    deliverMessage(reconnectConnection, buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();

    // The re-delivered INVITE must not create a duplicate call: the original
    // call object keeps ringing on the fresh connection.
    expect(client.getCall('pending-call-1')).toBe(call);
    expect(call.state).toBe('ringing');

    // The recovered call is answerable again: the answer is sent on the
    // freshly reconnected connection.
    await call.answer();
    expect(call.state).toBe('active');
    expect(sentAnswerOn(reconnectConnection)).toBe(true);

    (client as any).cancelReconnectionTimer();
  });

  it('retries recovery when the first reconnect attempt fails', async () => {
    const client = new TelnyxRTC({ login_token: 'token', logLevel: 'error' });
    await connectClient(client);

    deliverMessage(getConnection(0), buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();
    const call = client.getCall('pending-call-1');
    expect(call?.state).toBe('ringing');

    (client as any).onNetworkUnavailable();
    await flushPromises();
    expect(call.state).toBe('ringing');

    // The first reconnect attempt fails before it can complete: the socket is
    // dead and the login request is rejected with the connection.
    (client as any).onNetworkAvailable();
    await flushPromises();
    const failedConnection = getConnection(1);
    failedConnection.isConnected = false;
    failedConnection.close();
    await flushPromises();

    // The next network-restored event retries recovery for the ringing call.
    (client as any).onNetInfoStateChange({
      type: 'wifi',
      isConnected: true,
      isInternetReachable: true,
      details: {},
    });
    await flushPromises();

    const retryConnection = getConnection(2);
    const retryLoginMessage = retryConnection.sent.find(
      (message: any) => message.method === 'login'
    );
    expect(retryLoginMessage.params.reconnection).toBe(true);
    resolveLogin(retryConnection, successfulLoginResponse(retryLoginMessage.id));
    await flushPromises();
    deliverMessage(retryConnection, { method: 'telnyx_rtc.clientReady' });
    await flushPromises();

    deliverMessage(retryConnection, buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();

    expect(client.getCall('pending-call-1')).toBe(call);
    expect(call.state).toBe('ringing');

    await call.answer();
    expect(call.state).toBe('active');
    expect(sentAnswerOn(retryConnection)).toBe(true);

    (client as any).cancelReconnectionTimer();
  });

  it('keeps the push-owned pending call ringing across a background network change', async () => {
    const client = new TelnyxRTC({ login_token: 'token', logLevel: 'error' });
    (client as any).processVoIPNotification({
      metadata: { call_id: 'callkit-uuid-1', voice_sdk_id: 'push-voice-sdk-id' },
    });
    await connectClient(client);

    // The VoIP push wakes the app and CallKit rings; the INVITE carries the
    // app-facing CallKit identity into the call object.
    deliverMessage(getConnection(0), buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();
    const call = client.getCall('pending-call-1');
    expect((call as any)._callKitUUID).toBe('callkit-uuid-1');

    // The network changes while the background call is still ringing.
    (client as any).onNetworkUnavailable();
    await flushPromises();
    expect(call.state).toBe('ringing');
    expect((call as any).peer).not.toBeNull();

    // Reconnecting re-registers the signaling session and keeps asking the
    // gateway to reattach the session's pending call.
    (client as any).onNetworkAvailable();
    await flushPromises();
    const reconnectConnection = getConnection(1);
    const reconnectLoginMessage = reconnectConnection.sent.find(
      (message: any) => message.method === 'login'
    );
    expect(reconnectLoginMessage.params.reconnection).toBe(true);
    expect(reconnectLoginMessage.params.loginParams).toEqual({ attach_call: 'true' });
    resolveLogin(reconnectConnection, successfulLoginResponse(reconnectLoginMessage.id));
    await flushPromises();
    deliverMessage(reconnectConnection, { method: 'telnyx_rtc.clientReady' });
    await flushPromises();

    // The gateway re-delivers the pending INVITE for the same call id.
    deliverMessage(reconnectConnection, buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();

    expect(client.getCall('pending-call-1')).toBe(call);
    expect(call.state).toBe('ringing');

    await call.answer();
    expect(call.state).toBe('active');
    expect(sentAnswerOn(reconnectConnection)).toBe(true);

    (client as any).cancelReconnectionTimer();
  });

  it('ends the pending incoming call when the caller gives up after recovery', async () => {
    const client = new TelnyxRTC({ login_token: 'token', logLevel: 'error' });
    await connectClient(client);

    deliverMessage(getConnection(0), buildInviteEvent('pending-call-1', 'invite-sdp'));
    await flushPromises();
    const call = client.getCall('pending-call-1');
    expect(call?.state).toBe('ringing');

    (client as any).onNetworkUnavailable();
    await flushPromises();
    expect(call.state).toBe('ringing');

    (client as any).onNetworkAvailable();
    await flushPromises();
    const reconnectConnection = getConnection(1);
    const reconnectLoginMessage = reconnectConnection.sent.find(
      (message: any) => message.method === 'login'
    );
    resolveLogin(reconnectConnection, successfulLoginResponse(reconnectLoginMessage.id));
    await flushPromises();
    deliverMessage(reconnectConnection, { method: 'telnyx_rtc.clientReady' });
    await flushPromises();

    // The caller hung up while the network was down; the gateway delivers the
    // cancellation once the socket is back.
    deliverMessage(reconnectConnection, buildByeEvent('pending-call-1'));
    await flushPromises();

    expect(call.state).toBe('ended');
    expect(client.getCall('pending-call-1')).toBeNull();

    (client as any).cancelReconnectionTimer();
  });

  it('keeps the foreground active-call recovery flow unchanged', async () => {
    const client = new TelnyxRTC({ login_token: 'token', logLevel: 'error' });
    await connectClient(client);

    // An answered call is active when the network changes.
    deliverMessage(getConnection(0), buildInviteEvent('active-call-1', 'invite-sdp'));
    await flushPromises();
    const call = client.getCall('active-call-1');
    await call.answer();
    expect(call.state).toBe('active');

    // Network loss still drops the answered call (reattach flow) ...
    (client as any).onNetworkUnavailable();
    await flushPromises();
    expect(call.state).toBe('dropped');

    // ... and the reconnection still re-registers the session.
    (client as any).onNetworkAvailable();
    await flushPromises();
    const reconnectConnection = getConnection(1);
    const reconnectLoginMessage = reconnectConnection.sent.find(
      (message: any) => message.method === 'login'
    );
    expect(reconnectLoginMessage.params.reconnection).toBe(true);
    resolveLogin(reconnectConnection, successfulLoginResponse(reconnectLoginMessage.id));
    await flushPromises();
    deliverMessage(reconnectConnection, { method: 'telnyx_rtc.clientReady' });
    await flushPromises();

    expect((client as any).reconnecting).toBe(false);

    (client as any).cancelReconnectionTimer();
  });
});
