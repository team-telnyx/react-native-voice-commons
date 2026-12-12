const mockExecute = jest.fn();
jest.mock(
  'react-native-nitro-modules',
  () => ({ NitroModules: { createHybridObject: () => ({ execute: mockExecute }) } }),
  { virtual: true }
);

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

import { Call } from '../lib/call';
import { CallReportV2Client } from '../lib/call-report-v2';
import type { V2Fact, V2MediaPermissionInput } from '../lib/call-report-v2';

const submitted = () =>
  mockExecute.mock.calls
    .map(([text]) => JSON.parse(text))
    .filter((c) => c.operation === 'submit')
    .flatMap((c) => c.facts);

async function flush() {
  for (let round = 0; round < 3; round++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (let i = 0; i < 100; i++) await Promise.resolve();
  }
}

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

describe('B3: the media_permission bridge fact', () => {
  const client = () =>
    new CallReportV2Client({
      nativeClientKey: 'b3-tests',
      sdkInstanceId: 'sdk-instance',
      loginType: 'token',
    });

  test('a granted answer carries no error, a refusal carries the coded error', async () => {
    const owner = client();
    await owner.reportMediaPermission({
      kind: 'microphone',
      granted: true,
      error: { name: 'ignored', message: 'ignored', code: '42001' },
    });
    await owner.reportMediaPermission({
      callHandle: 'handle-1' as any,
      kind: 'microphone',
      granted: false,
      error: { name: 'NotAllowedError', message: 'Permission denied', code: '42001' },
    });

    const facts = submitted().filter((f) => f.kind === 'mediaPermission');
    expect(facts[0]).toEqual({
      kind: 'mediaPermission',
      media_kind: 'microphone',
      granted: true,
      after_recovery: false,
      timestamp: expect.any(String),
    });
    expect(facts[1]).toEqual({
      kind: 'mediaPermission',
      call_handle: 'handle-1',
      media_kind: 'microphone',
      granted: false,
      after_recovery: false,
      error_name: 'NotAllowedError',
      error_message: 'Permission denied',
      error_code: '42001',
      timestamp: expect.any(String),
    });
    await owner.shutdown().catch(() => undefined);
  });

  test('an unknown kind is rejected before the bridge', async () => {
    const owner = client();
    expect(() => owner.reportMediaPermission({ kind: 'speaker' as any, granted: true })).toThrow(
      'media_permission.kind'
    );
    await owner.shutdown().catch(() => undefined);
    expect(submitted().filter((f) => f.kind === 'mediaPermission')).toEqual([]);
  });
});

function buildCall() {
  const facts: V2Fact[] = [];
  const permissions: V2MediaPermissionInput[] = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    submit: jest.fn(async (batch: V2Fact[]) => {
      facts.push(...batch);
    }),
    reportError: jest.fn(async (input: any) => {
      facts.push({ kind: 'error', call_handle: input.callHandle, ...input });
    }),
    reportMediaPermission: jest.fn(async (input: V2MediaPermissionInput) => {
      permissions.push(input);
      facts.push({ ...input, kind: 'mediaPermission' } as any);
    }),
  };
  const connection: any = { addListener: jest.fn(), send: jest.fn(), callReportV2: owner };
  const peer: any = {
    getPeerConnection: () => null,
    close: jest.fn(),
    attachLocalStream: jest.fn(),
    createAnswer: jest.fn().mockRejectedValue(new Error('stop after media')),
    takeV2MediaGranted: jest.fn().mockReturnValue(true),
  };
  const call = new Call({
    connection,
    options: { destinationNumber: 'b3' },
    sessionId: 'server-session',
    direction: 'inbound',
    callId: 'call-1',
    callState: 'ringing',
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  (call as any).peer = peer;
  return { call, facts, permissions, peer };
}

describe('B3: a call reports its own getUserMedia answer', () => {
  test('a denial reports media_permission granted:false with 42001 before the error', async () => {
    const { call, facts, permissions, peer } = buildCall();
    const denial = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    peer.attachLocalStream.mockRejectedValue(denial);

    await expect(call.answer()).rejects.toThrow('Permission denied');
    await flush();

    expect(permissions).toEqual([
      expect.objectContaining({
        callHandle: 'opaque-call',
        kind: 'microphone',
        granted: false,
        error: { name: 'NotAllowedError', message: 'Permission denied', code: '42001' },
      }),
    ]);
    const permissionAt = facts.findIndex((fact) => fact.kind === 'mediaPermission');
    const errorAt = facts.findIndex((fact) => fact.kind === 'error');
    expect(permissionAt).toBeGreaterThanOrEqual(0);
    expect(errorAt).toBeGreaterThan(permissionAt);
  });

  test('a granted getUserMedia reports media_permission granted:true once', async () => {
    const { call, permissions, peer } = buildCall();
    peer.attachLocalStream.mockResolvedValue(peer);

    await expect(call.answer()).rejects.toThrow('stop after media');
    await flush();

    expect(permissions).toEqual([
      expect.objectContaining({ callHandle: 'opaque-call', kind: 'microphone', granted: true }),
    ]);
    expect(permissions[0].error).toBeUndefined();
  });

  test('a stream the peer did not request itself reports nothing', async () => {
    const { call, permissions, peer } = buildCall();
    peer.attachLocalStream.mockResolvedValue(peer);
    peer.takeV2MediaGranted.mockReturnValue(false);

    await expect(call.answer()).rejects.toThrow('stop after media');
    await flush();

    expect(permissions).toEqual([]);
  });
});
