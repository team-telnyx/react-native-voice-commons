import type { V2Fact } from '../lib/call-report-v2';
import { redactPushDeviceToken } from '../lib/redact';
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

const TOKEN = 'eNqz:APA91bVeryLongFcmToken';
const tokenOf = (key: string, value: unknown) =>
  JSON.parse(redactPushDeviceToken(JSON.stringify({ params: { userVariables: { [key]: value } } })))
    .params.userVariables[key];

describe('gap #7: push_device_token is redacted in the telemetry copy only', () => {
  test('key variants redact; empty and null values pass through', () => {
    expect(tokenOf('push_device_token', TOKEN)).toBe('[REDACTED]');
    expect(tokenOf('pushDeviceToken', TOKEN)).toBe('[REDACTED]');
    expect(tokenOf('PUSH-DEVICE-TOKEN', TOKEN)).toBe('[REDACTED]');
    expect(tokenOf('push-device-token', 'x')).toBe('[REDACTED]');
    expect(tokenOf('push_device_token', '')).toBe('');
    expect(tokenOf('push_device_token', null)).toBeNull();
  });

  test('nested objects and arrays are reached; other values and frames stay intact', () => {
    const frame = JSON.stringify({
      params: {
        userVariables: {
          push_device_token: TOKEN,
          nested: [{ keep: 1 }, { pushDeviceToken: 'd' }],
        },
        outer: { push_device_token: { a: 1 } },
        push_notification_provider: 'android',
      },
    });
    const out = JSON.parse(redactPushDeviceToken(frame));
    expect(out.params.userVariables.push_device_token).toBe('[REDACTED]');
    expect(out.params.userVariables.nested).toEqual([
      { keep: 1 },
      { pushDeviceToken: '[REDACTED]' },
    ]);
    expect(out.params.outer.push_device_token).toBe('[REDACTED]');
    expect(out.params.push_notification_provider).toBe('android');
    const plain = '{"method":"telnyx_rtc.ping","id":1.50}';
    expect(redactPushDeviceToken(plain)).toBe(plain);
  });

  test('a frame that does not parse still has its quoted token redacted', () => {
    const truncated = `{"params":{"userVariables":{"push_device_token":"${TOKEN}","x":`;
    expect(redactPushDeviceToken(truncated)).toBe(
      '{"params":{"userVariables":{"push_device_token":"[REDACTED]","x":'
    );
    expect(redactPushDeviceToken('not json')).toBe('not json');
  });

  test('the login frame on the socket keeps the token; the signaling fact does not', () => {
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
    connection.send({
      method: 'login',
      params: { login_token: 't', userVariables: { push_device_token: TOKEN, other: 'kept' } },
    });
    mockCallbacks.message(JSON.stringify({ method: 'x', params: { pushDeviceToken: TOKEN } }));

    const wire = mockSocket.send.mock.calls[0][0];
    expect(JSON.parse(wire).params.userVariables.push_device_token).toBe(TOKEN);
    const frames = facts.filter((f) => f.kind === 'signalingFrame') as any[];
    expect(frames).toHaveLength(2);
    expect(frames.some((f) => f.text.includes(TOKEN))).toBe(false);
    const sent = JSON.parse(frames[0].text);
    expect(sent.params.userVariables).toEqual({ push_device_token: '[REDACTED]', other: 'kept' });
    expect(sent.params.sdk_instance_id).toBe('instance');
    expect(JSON.parse(frames[1].text).params.pushDeviceToken).toBe('[REDACTED]');
    connection.close();
  });
});
