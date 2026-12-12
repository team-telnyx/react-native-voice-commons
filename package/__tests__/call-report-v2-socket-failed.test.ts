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

function connect(context: Record<string, unknown> = {}) {
  const facts: V2Fact[] = [];
  const owner = {
    sdkInstanceId: 'instance',
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
    updateSignalingContext: jest.fn().mockResolvedValue(undefined),
  };
  const connection = new Connection(undefined, 'production', owner, context);
  return { connection, facts };
}

const kinds = (facts: V2Fact[]) => facts.map((fact) => fact.kind);

describe('gap #2: a socket that never opened is socket_failed, never socket_closed', () => {
  test('a failed attempt while offline carries the JS socket_failed fields', () => {
    const { connection, facts } = connect({
      attempt: 3,
      willRetry: () => true,
      online: () => false,
    });
    mockCallbacks.error('connection refused');
    mockCallbacks.close();
    connection.close();

    expect(kinds(facts)).toEqual(['socketStarting', 'socketFailed']);
    expect(facts[1]).toEqual({
      kind: 'socketFailed',
      attempt: 3,
      will_retry: true,
      close_code: 1006,
      error_name: 'SocketError',
      error_message: 'WebSocket closed before the connection was established',
      error_code: '45001',
      was_clean: false,
      elapsed_ms: expect.any(Number),
      online: false,
      timestamp: expect.any(String),
    });
  });

  test('a client-aborted attempt is socket_failed, not a client close', () => {
    const { connection, facts } = connect();
    connection.close();

    expect(kinds(facts)).toEqual(['socketStarting', 'socketFailed']);
    expect(facts[1]).toMatchObject({ attempt: 1, will_retry: false, close_code: 1006 });
    expect((facts[1] as any).online).toBeUndefined();
  });

  test('an attempt the transport closes before opening is socket_failed', () => {
    const { facts } = connect({ attempt: 2 });
    mockCallbacks.close();

    expect(kinds(facts)).toEqual(['socketStarting', 'socketFailed']);
    expect(facts[1]).toMatchObject({ attempt: 2 });
  });

  test('an opened socket that fails keeps its single socket_closed record', () => {
    const { connection, facts } = connect({ attempt: 1 });
    mockCallbacks.open();
    mockCallbacks.error('reset');
    mockCallbacks.close();
    connection.close();

    expect(kinds(facts)).toEqual(['socketStarting', 'socketOpened', 'socketClosed']);
    expect(facts[2]).toMatchObject({ failed: true, byClient: false });
  });
});
