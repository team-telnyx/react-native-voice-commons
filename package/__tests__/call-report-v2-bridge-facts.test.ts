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

import { CallReportV2Client, V2EndReason, V2CallHandle } from '../lib/call-report-v2';

const options = {
  nativeClientKey: 'bridge-facts-tests',
  sdkInstanceId: 'sdk-instance',
  loginType: 'sip_credentials' as const,
};

/** The most recent submitted fact record at the native boundary. */
const lastFact = (): Record<string, unknown> => {
  const batch = mockExecute.mock.calls.map(([text]) => JSON.parse(text)).at(-1);
  return batch.facts.at(-1);
};

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

const client = () => new CallReportV2Client(options);

describe('callEndedWithCause', () => {
  test('carries cause fields with the Dart JSON names', async () => {
    await client().reportCallEndedWithCause({
      callHandle: 'handle-1' as V2CallHandle,
      reason: 'remote_hangup' as V2EndReason,
      lastState: 'active',
      answered: true,
      durationMs: 42000.5,
      cause: 'USER_BUSY',
      causeCode: 17,
      sipCode: 486,
      sipReason: 'Busy Here',
      initiator: 'remote:sip:cause',
    });
    expect(lastFact()).toEqual({
      kind: 'callEndedWithCause',
      call_handle: 'handle-1',
      reason: 'remote_hangup',
      last_state: 'active',
      answered: true,
      duration_ms: 42000.5,
      cause: 'USER_BUSY',
      cause_code: 17,
      sip_code: 486,
      sip_reason: 'Busy Here',
      initiator: 'remote:sip:cause',
      timestamp: expect.any(String),
    });
  });

  test('omits unset cause fields and empty initiator', async () => {
    await client().reportCallEndedWithCause({
      callHandle: 'handle-2' as V2CallHandle,
      reason: 'local_hangup' as V2EndReason,
      lastState: 'hangup',
      answered: false,
      durationMs: 0,
      initiator: '',
    });
    const record = lastFact();
    expect(record).toEqual({
      kind: 'callEndedWithCause',
      call_handle: 'handle-2',
      reason: 'local_hangup',
      last_state: 'hangup',
      answered: false,
      duration_ms: 0,
      timestamp: expect.any(String),
    });
  });

  test('rejects out-of-range codes, negative durations and oversized text', async () => {
    const instance = client();
    await instance.capturedFrames();
    const before = mockExecute.mock.calls.length;
    const base = {
      callHandle: 'h' as V2CallHandle,
      reason: 'failed' as V2EndReason,
      lastState: 'hangup',
      answered: false,
      durationMs: 0,
    };
    expect(() => instance.reportCallEndedWithCause({ ...base, causeCode: 70000 })).toThrow(
      'out of range'
    );
    expect(() => instance.reportCallEndedWithCause({ ...base, sipCode: 99999 })).toThrow(
      'out of range'
    );
    expect(() => instance.reportCallEndedWithCause({ ...base, durationMs: -1 })).toThrow(
      'nonnegative'
    );
    expect(() => instance.reportCallEndedWithCause({ ...base, cause: 'x'.repeat(1025) })).toThrow(
      '1024'
    );
    expect(() => instance.reportCallEndedWithCause({ ...base, durationMs: Number.NaN })).toThrow(
      'finite'
    );
    expect(mockExecute.mock.calls.slice(before)).toHaveLength(0);
  });
});

describe('callWarning', () => {
  test('carries code, metric, value and threshold', async () => {
    await client().reportCallWarning({
      callHandle: 'handle-3' as V2CallHandle,
      code: 31001,
      name: 'HIGH_RTT',
      metric: 'rtt_s',
      value: 0.53,
      threshold: 0.4,
      message: 'RTT above threshold',
    });
    expect(lastFact()).toEqual({
      kind: 'callWarning',
      call_handle: 'handle-3',
      code: 31001,
      name: 'HIGH_RTT',
      metric: 'rtt_s',
      value: 0.53,
      threshold: 0.4,
      message: 'RTT above threshold',
      timestamp: expect.any(String),
    });
  });

  test('omits unset metric fields and rejects bad input', async () => {
    await client().reportCallWarning({ callHandle: 'h' as V2CallHandle, code: 33008 });
    expect(lastFact()).toEqual({
      kind: 'callWarning',
      call_handle: 'h',
      code: 33008,
      timestamp: expect.any(String),
    });
    const instance = client();
    expect(() =>
      instance.reportCallWarning({
        callHandle: 'h' as V2CallHandle,
        code: 1,
        value: Number.POSITIVE_INFINITY,
      })
    ).toThrow('finite');
    expect(() =>
      instance.reportCallWarning({
        callHandle: 'h' as V2CallHandle,
        code: 1,
        metric: 'm'.repeat(257),
      })
    ).toThrow('256');
    expect(() =>
      instance.reportCallWarning({
        callHandle: 'h' as V2CallHandle,
        code: 1,
        message: 'x'.repeat(4097),
      })
    ).toThrow('4096');
  });
});

describe('iceCandidate', () => {
  test('carries the candidate line and local-only fields', async () => {
    await client().reportIceCandidate({
      callHandle: 'handle-4' as V2CallHandle,
      candidateLine:
        'candidate:842163049 1 udp 1677729535 192.0.2.1 43434 typ srflx raddr 0.0.0.0 rport 0',
      side: 'local',
      url: 'stun:stun.telnyx.com:3478',
      relayProtocol: 'udp',
      signaled: true,
      sinceGatheringStartedMs: 1234.5,
      sdpMid: '0',
      sdpMLineIndex: 0,
      iceGatheringState: 'gathering',
    });
    expect(lastFact()).toEqual({
      kind: 'iceCandidate',
      call_handle: 'handle-4',
      candidate_line:
        'candidate:842163049 1 udp 1677729535 192.0.2.1 43434 typ srflx raddr 0.0.0.0 rport 0',
      side: 'local',
      relay_protocol: 'udp',
      url: 'stun:stun.telnyx.com:3478',
      signaled: true,
      since_gathering_started_ms: 1234.5,
      sdp_mid: '0',
      sdp_m_line_index: 0,
      ice_gathering_state: 'gathering',
      timestamp: expect.any(String),
    });
  });

  test('omits a negative sdp_m_line_index and rejects malformed input', async () => {
    await client().reportIceCandidate({
      callHandle: 'handle-5' as V2CallHandle,
      candidateLine: 'candidate:1 1 udp 2130706431 192.0.2.2 5000 typ host',
      side: 'remote',
      sdpMLineIndex: -1,
    });
    const record = lastFact();
    expect(record.sdp_m_line_index).toBeUndefined();
    expect(record.signaled).toBeUndefined();
    const instance = client();
    expect(() =>
      instance.reportIceCandidate({
        callHandle: 'h' as V2CallHandle,
        candidateLine: '',
        side: 'local',
      })
    ).toThrow('empty');
    expect(() =>
      instance.reportIceCandidate({
        callHandle: 'h' as V2CallHandle,
        candidateLine: 'c',
        side: 'sideways' as never,
      })
    ).toThrow('local or remote');
    expect(() =>
      instance.reportIceCandidate({
        callHandle: 'h' as V2CallHandle,
        candidateLine: 'c',
        side: 'local',
        sinceGatheringStartedMs: Number.NaN,
      })
    ).toThrow('finite');
    expect(() =>
      instance.reportIceCandidate({
        callHandle: 'h' as V2CallHandle,
        candidateLine: 'c',
        side: 'local',
        url: '',
      })
    ).toThrow('empty');
  });
});

describe('mediaSnapshot', () => {
  test('encodes the payload as contract JSON', async () => {
    await client().reportMediaSnapshot({
      callHandle: 'handle-6' as V2CallHandle,
      payload: { changed: ['outgoing_audio'], extra: { note: '\u0000' } },
    });
    const record = lastFact();
    expect(record.kind).toBe('mediaSnapshot');
    expect(record.call_handle).toBe('handle-6');
    expect(JSON.parse(record.payload as string)).toEqual({
      changed: ['outgoing_audio'],
      extra: { note: '\u0000' },
    });
    expect(typeof record.payload).toBe('string');
    expect(record.timestamp).toEqual(expect.any(String));
  });

  test.each(['configuration', 'peer_state'])(
    'encodes the %s peer group without a typed change marker',
    async (marker) => {
      const payload = {
        changed: [],
        extra: { changed: [marker], peer_configuration: { bundle_policy: 'max-compat' } },
      };
      await client().reportMediaSnapshot({ callHandle: 'h' as V2CallHandle, payload });
      expect(JSON.parse(lastFact().payload as string)).toEqual(payload);
    }
  );

  test('rejects empty changed lists and oversized payloads', () => {
    const instance = client();
    expect(() =>
      instance.reportMediaSnapshot({ callHandle: 'h' as V2CallHandle, payload: {} })
    ).toThrow('empty');
    expect(() =>
      instance.reportMediaSnapshot({ callHandle: 'h' as V2CallHandle, payload: { changed: [] } })
    ).toThrow('non-empty list');
    expect(() =>
      instance.reportMediaSnapshot({
        callHandle: 'h' as V2CallHandle,
        payload: { changed: ['x'], big: 'p'.repeat(17 * 1024) },
      })
    ).toThrow('16 KiB');
  });
});

describe('error', () => {
  test('carries name, message, code and details JSON', async () => {
    await client().reportError({
      callHandle: 'handle-7' as V2CallHandle,
      name: 'NotAllowedError',
      message: 'permission denied',
      code: '42000',
      isFatal: true,
      details: { constraint: 'audio' },
    });
    const record = lastFact();
    expect(record).toEqual({
      kind: 'error',
      call_handle: 'handle-7',
      name: 'NotAllowedError',
      message: 'permission denied',
      code: '42000',
      is_fatal: true,
      details: '{"constraint":"audio"}',
      timestamp: expect.any(String),
    });
  });

  test('is_fatal defaults to false and empty names are omitted', async () => {
    await client().reportError({ callHandle: 'h' as V2CallHandle, message: 'boom', name: '' });
    const record = lastFact();
    expect(record.is_fatal).toBe(false);
    expect(record.name).toBeUndefined();
  });

  test('rejects empty codes, oversized messages and non-object details', () => {
    const instance = client();
    expect(() =>
      instance.reportError({ callHandle: 'h' as V2CallHandle, message: 'x', code: '' })
    ).toThrow('empty');
    expect(() =>
      instance.reportError({ callHandle: 'h' as V2CallHandle, message: 'x'.repeat(16 * 1024 + 1) })
    ).toThrow('16384');
    expect(() =>
      instance.reportError({ callHandle: 'h' as V2CallHandle, message: 'x', code: 'c'.repeat(65) })
    ).toThrow('64');
    expect(() =>
      instance.reportError({
        callHandle: 'h' as V2CallHandle,
        message: 'x',
        details: 'oops' as never,
      })
    ).toThrow('object');
  });
});

describe('logEntry', () => {
  test('carries the wire level and message', async () => {
    await client().reportLogEntry({ level: 'warn', message: 'reconnecting\u0000' });
    expect(lastFact()).toEqual({
      kind: 'logEntry',
      level: 'warn',
      message: 'reconnecting\u0000',
      timestamp: expect.any(String),
    });
  });

  test('rejects oversized messages', () => {
    expect(() =>
      client().reportLogEntry({ level: 'info', message: 'x'.repeat(16 * 1024 + 1) })
    ).toThrow('16384');
  });
});

describe('networkChanged', () => {
  test('carries the online snapshot and effective type', async () => {
    await client().reportNetworkChanged({
      networkType: 'wifi',
      online: true,
      initial: true,
      effectiveType: '4g',
      downlinkMbps: 9.6,
      trigger: 'netinfo',
      connectionType: 'wifi',
    });
    expect(lastFact()).toEqual({
      kind: 'networkChanged',
      network_type: 'wifi',
      online: true,
      initial: true,
      effective_type: '4g',
      downlink_mbps: 9.6,
      trigger: 'netinfo',
      connection_type: 'wifi',
      timestamp: expect.any(String),
    });
  });

  test('offline hosts keep network_type and empty optionals collapse', async () => {
    await client().reportNetworkChanged({
      networkType: 'cellular',
      online: false,
      effectiveType: '',
    });
    const record = lastFact();
    expect(record).toEqual({
      kind: 'networkChanged',
      network_type: 'cellular',
      online: false,
      initial: false,
      timestamp: expect.any(String),
    });
    const instance = client();
    expect(() => instance.reportNetworkChanged({ networkType: '', online: true })).toThrow('empty');
    expect(() =>
      instance.reportNetworkChanged({ networkType: 'wifi', online: true, effectiveType: '6g' })
    ).toThrow('known value');
    expect(() =>
      instance.reportNetworkChanged({ networkType: 'wifi', online: true, downlinkMbps: Number.NaN })
    ).toThrow('finite');
  });
});

test('a submitted callEndedWithCause retires only the matching active handle', async () => {
  let birth = 0;
  mockExecute.mockImplementation(async (text) => {
    const c = JSON.parse(text);
    return JSON.stringify(
      c.operation === 'configure'
        ? 'session'
        : c.operation === 'beginCall'
          ? `call-${++birth}`
          : null
    );
  });
  const instance = client();
  const old = await instance.beginCall('same-id'),
    current = await instance.beginCall('same-id');
  await instance.submit([
    {
      kind: 'callEndedWithCause',
      call_handle: old,
      reason: 'failed',
      last_state: 'active',
      answered: true,
      duration_ms: 1,
    } as never,
  ]);
  expect((instance as unknown as { callBirths: Map<string, unknown> }).callBirths.size).toBe(1);
  await instance.submit([
    {
      kind: 'callEndedWithCause',
      call_handle: current,
      reason: 'failed',
      last_state: 'active',
      answered: true,
      duration_ms: 1,
    } as never,
  ]);
  expect((instance as unknown as { callBirths: Map<string, unknown> }).callBirths.size).toBe(0);
});
