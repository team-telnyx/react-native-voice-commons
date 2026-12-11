import { Call, V2_SDK_ERROR_CODES } from '../lib/call';
import type { V2ErrorInput, V2Fact } from '../lib/call-report-v2';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

function buildCall(callState: Call['state']) {
  const facts: V2Fact[] = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    submit: jest.fn(async (batch: V2Fact[]) => {
      facts.push(...batch);
    }),
    reportError: jest.fn(async (input: V2ErrorInput) => {
      facts.push({
        kind: 'error',
        call_handle: input.callHandle,
        ...(input.name ? { name: input.name } : {}),
        message: input.message,
        ...(input.code ? { code: input.code } : {}),
        is_fatal: input.isFatal ?? false,
      } as unknown as V2Fact);
    }),
  };
  const connection: any = {
    addListener: jest.fn(),
    send: jest.fn(),
    sendAndWait: jest.fn(),
    isConnected: true,
    callReportV2: owner,
  };
  const peer: any = {
    getPeerConnection: () => null,
    close: jest.fn(),
    attachLocalStream: jest.fn(),
    createAnswer: jest.fn(),
    setRemoteDescription: jest.fn(),
  };
  const call = new Call({
    connection,
    options: { destinationNumber: 'local-test' },
    sessionId: 'server-session',
    direction: 'inbound',
    callId: 'call-1',
    callState,
    telnyxLegId: 'leg-1',
    telnyxSessionId: 'session-1',
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  (call as any).peer = peer;
  return { call, owner, facts, peer };
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('E5: a microphone permission denial is coded and ends the call cleanly', () => {
  test('an answer getUserMedia denial records 42001 and ends the call failed', async () => {
    const { call, facts, peer } = buildCall('ringing');
    peer.attachLocalStream.mockRejectedValue(
      Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
    );

    await expect(call.answer()).rejects.toThrow('Permission denied');
    await flush();
    await flush();

    expect(call.state).toBe('ended');
    const errors = facts.filter((fact) => fact.kind === 'error') as any[];
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(V2_SDK_ERROR_CODES.MEDIA_MICROPHONE_PERMISSION_DENIED);
    expect(errors[0].name).toBe('MEDIA_MICROPHONE_PERMISSION_DENIED');
    expect(errors[0].is_fatal).toBe(true);

    const ended = facts.find((fact) => fact.kind === 'callEndedWithCause') as any;
    expect(ended).toMatchObject({
      reason: 'failed',
      answered: false,
      cause: 'USER_BUSY',
      cause_code: 17,
      initiator: 'sdk:media-error',
    });
    const states = facts.filter((fact) => fact.kind === 'callState').map((fact: any) => fact.state);
    // JS inbound lifecycle: new -> ringing -> answering (answer()) -> hangup -> destroy.
    expect(states).toEqual(['new', 'ringing', 'answering', 'hangup', 'destroy']);
  });

  test('react-native-webrtc denial (MediaStreamError, not an Error) records 42001 and ends the call', async () => {
    // react-native-webrtc's getUserMedia rejects with this plain class on a denied
    // RECORD_AUDIO prompt (src/getUserMedia.ts, name 'SecurityError').
    class MediaStreamError {
      name = 'SecurityError';
      message = 'Permission denied.';
      constraintName = undefined;
    }
    const { call, facts, peer, owner } = buildCall('ringing');
    const reportMediaPermission = jest.fn().mockResolvedValue(undefined);
    (owner as any).reportMediaPermission = reportMediaPermission;
    peer.attachLocalStream.mockRejectedValue(new MediaStreamError());

    await expect(call.answer()).rejects.toBeInstanceOf(MediaStreamError);
    await flush();
    await flush();

    expect(call.state).toBe('ended');
    expect(reportMediaPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'microphone',
        granted: false,
        error: {
          name: 'SecurityError',
          message: 'Permission denied.',
          code: V2_SDK_ERROR_CODES.MEDIA_MICROPHONE_PERMISSION_DENIED,
        },
      })
    );
    const errors = facts.filter((fact) => fact.kind === 'error') as any[];
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: V2_SDK_ERROR_CODES.MEDIA_MICROPHONE_PERMISSION_DENIED,
      message: 'Permission denied.',
      is_fatal: true,
    });
    expect(facts.find((fact) => fact.kind === 'callEndedWithCause')).toMatchObject({
      reason: 'failed',
      initiator: 'sdk:media-error',
    });
  });

  test('a missing device records 42002, an unknown getUserMedia failure keeps 42003', async () => {
    const { call, facts, peer } = buildCall('ringing');
    peer.attachLocalStream.mockRejectedValue(
      Object.assign(new Error('device missing'), { name: 'NotFoundError' })
    );
    await expect(call.answer()).rejects.toThrow('device missing');
    await flush();
    await flush();
    expect(facts.find((fact) => fact.kind === 'error')?.['code']).toBe(
      V2_SDK_ERROR_CODES.MEDIA_DEVICE_NOT_FOUND
    );

    const second = buildCall('ringing');
    second.peer.attachLocalStream.mockRejectedValue(
      Object.assign(new Error('hardware busy'), { name: 'NotReadableError' })
    );
    await expect(second.call.answer()).rejects.toThrow('hardware busy');
    await flush();
    await flush();
    expect(second.facts.find((fact) => fact.kind === 'error')?.['code']).toBe(
      V2_SDK_ERROR_CODES.MEDIA_GET_USER_MEDIA_FAILED
    );
  });

  test('the call is removed from tracking after the media-failure end', async () => {
    const { call, peer } = buildCall('ringing');
    peer.attachLocalStream.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'NotAllowedError' })
    );
    const endedStates: string[] = [];
    call.on('telnyx.call.state', (_call: Call, state: string) => endedStates.push(state));

    await expect(call.answer()).rejects.toThrow('denied');
    expect(endedStates).toEqual(['connecting', 'ended']);
    await flush();
  });
});
