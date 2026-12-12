import { Call } from '../lib/call';
import type { V2Fact } from '../lib/call-report-v2';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));
function buildCall(getStats: jest.Mock) {
  const facts: V2Fact[] = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    submit: jest.fn(async (batch) => {
      facts.push(...batch);
    }),
  };
  const connection: any = {
    addListener: jest.fn(),
    send: jest.fn(),
    sendAndWait: jest.fn(),
    isConnected: true,
    callReportV2: owner,
  };
  const call = new Call({
    connection,
    options: {
      destinationNumber: 'local-test',
      callerIdNumber: '+15550100',
      callerIdName: 'Alice',
      customHeaders: [
        { name: 'X-Trace', value: 'secret-value' },
        { name: '', value: 'x' },
      ],
    },
    sessionId: 'server-session',
    direction: 'outbound',
    callId: 'call-1',
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  const peer = { getPeerConnection: () => ({ getStats }), close: jest.fn() };
  (call as any).peer = peer;
  return { call, peer, owner, facts };
}
async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}
afterEach(() => {
  jest.useRealTimers();
});

test('actual Call captures original state then final stats before one peer close and one ended fact', async () => {
  let resolve: (value: Map<string, unknown>) => void;
  const getStats = jest.fn(
    () =>
      new Promise<Map<string, unknown>>((done) => {
        resolve = done;
      })
  );
  const { call, peer, facts } = buildCall(getStats);
  call.hangup();
  call.hangup();
  await flush();
  expect(peer.close).not.toHaveBeenCalled();
  resolve!(new Map([['in', { id: 'in', type: 'inbound-rtp', kind: 'audio', bytesReceived: 40 }]]));
  await flush();
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(facts.find((f) => f.kind === 'callState')).toMatchObject({
    kind: 'callState',
    state: 'new',
  });
  expect(facts[0]).toMatchObject({
    kind: 'callStarted',
    direction: 'outbound',
    audioEnabled: true,
    videoEnabled: false,
    callerNumber: '+15550100',
    callerName: 'Alice',
    destinationNumber: 'local-test',
    customHeaderNames: ['X-Trace'],
  });
  // Native #903 raw_call_options (header names only) and extra.ice_servers (no credentials).
  expect((facts[0] as any).payload_fields).toEqual({
    raw_call_options: {
      caller_name: 'Alice',
      caller_number: (facts[0] as any).callerNumber,
      custom_header_names: ['X-Trace'],
      destination_number: 'local-test',
    },
  });
  expect((facts[0] as any).payload_extra.ice_servers).toEqual(
    expect.arrayContaining([
      { url: 'stun:stun.l.google.com:19302', has_credential: false },
      expect.objectContaining({ url: expect.stringMatching(/^turns?:/), has_credential: true }),
    ])
  );
  expect(JSON.stringify(facts[0])).not.toContain('secret-value');
  expect(facts.filter((f) => f.kind === 'callEndedWithCause')).toHaveLength(1);
  expect((facts.find((f) => f.kind === 'callEndedWithCause') as any).payload_extra).toEqual({
    final_stats: true,
    stats_failures: 0,
    final_stats_source: 'before_peer_disposal',
  });
  const stats = facts.find((f) => f.kind === 'stats') as Extract<V2Fact, { kind: 'stats' }>;
  expect(stats.numbers['in.bytesReceived']).toBe(40);
  expect(facts.indexOf(stats)).toBeLessThan(
    facts.findIndex((f) => f.kind === 'callEndedWithCause')
  );
});

test('bounded missing final getStats does not strand call teardown', async () => {
  jest.useFakeTimers();
  const { call, peer, facts } = buildCall(jest.fn(() => new Promise(() => {})));
  call.hangup();
  await flush();
  jest.advanceTimersByTime(500);
  await flush();
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(facts.filter((f) => f.kind === 'callEndedWithCause')).toHaveLength(1);
  expect((facts.find((f) => f.kind === 'callEndedWithCause') as any).payload_extra).toEqual({
    final_stats: false,
    stats_failures: 1,
    final_stats_source: 'last_observed_snapshot_timeout',
  });
});

test('delayed old-peer callback cannot close replacement peer or contaminate its stats', async () => {
  let resolve: (value: Map<string, unknown>) => void;
  const { call, peer, facts } = buildCall(
    jest.fn(
      () =>
        new Promise<Map<string, unknown>>((done) => {
          resolve = done;
        })
    )
  );
  call.hangup();
  const replacement = { close: jest.fn() };
  (call as any).peer = replacement;
  resolve!(new Map([['in', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 999 }]]));
  await flush();
  expect(replacement.close).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(facts.filter((f) => f.kind === 'stats')).toHaveLength(0);
});

test('final snapshot is fresh after an already pending periodic snapshot', async () => {
  let completePeriodic!: (value: Map<string, unknown>) => void;
  const getStats = jest
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          completePeriodic = done;
        })
    )
    .mockResolvedValue(
      new Map([['in', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 80 }]])
    );
  const { call, peer, facts } = buildCall(getStats);
  void (call as any).sampleV2(peer);
  call.hangup();
  completePeriodic(new Map([['in', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 40 }]]));
  await flush();
  await flush();
  expect(getStats).toHaveBeenCalledTimes(2);
  expect(
    facts.filter((f) => f.kind === 'stats').map((f: any) => f.numbers['in.bytesReceived'])
  ).toEqual([40, 80]);
  expect(peer.close).toHaveBeenCalledTimes(1);
});

test('hung native observation cannot hold peer disposal indefinitely', async () => {
  jest.useFakeTimers();
  const { call, peer, owner } = buildCall(jest.fn().mockResolvedValue(new Map()));
  owner.submit.mockImplementation(() => new Promise(() => {}));
  call.hangup();
  await flush();
  jest.advanceTimersByTime(2000);
  await flush();
  expect(peer.close).toHaveBeenCalledTimes(1);
});

test('call terminal has a reserved slot when ordinary call observations are saturated', async () => {
  const { call, peer, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
  (call as any).v2Queued = 64;
  call.hangup();
  await flush();
  await flush();
  expect(facts.filter((f) => f.kind === 'callEndedWithCause')).toHaveLength(1);
  expect(peer.close).toHaveBeenCalledTimes(1);
});

test('synchronous native getStats failure cannot escape hangup or strand peer disposal', async () => {
  const { call, peer, facts } = buildCall(
    jest.fn(() => {
      throw new Error('native peer already closed');
    })
  );
  expect(() => call.hangup()).not.toThrow();
  await flush();
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(facts.filter((f) => f.kind === 'callEndedWithCause')).toHaveLength(1);
});

test('call_metrics inputs carry in/out/rin/rout/src/play/pair/tr prefixes with JS selection semantics', async () => {
  const stats = new Map<string, unknown>([
    [
      'in-1',
      {
        id: 'in-1',
        type: 'inbound-rtp',
        kind: 'audio',
        jitterBufferDelay: 2,
        jitterBufferEmittedCount: 10,
        packetsReceived: 4,
      },
    ],
    ['out-1', { id: 'out-1', type: 'outbound-rtp', kind: 'audio', packetsSent: 9 }],
    ['rin-1', { id: 'rin-1', type: 'remote-inbound-rtp', kind: 'audio', jitter: 5 }],
    ['rout-1', { id: 'rout-1', type: 'remote-outbound-rtp', kind: 'audio', roundTripTime: 7 }],
    [
      'src-1',
      {
        id: 'src-1',
        type: 'media-source',
        kind: 'audio',
        totalAudioEnergy: 0.09,
        totalSamplesDuration: 2,
      },
    ],
    [
      'play-1',
      {
        id: 'play-1',
        type: 'media-playout',
        totalSamplesCount: 9600,
        synthesizedSamplesDuration: 12.5,
      },
    ],
    ['pair-1', { id: 'pair-1', type: 'candidate-pair', bytesSent: 1, bytesReceived: 2 }],
    [
      'tr-1',
      {
        id: 'tr-1',
        type: 'transport',
        selectedCandidatePairId: 'pair-1',
        bytesSent: 3,
        bytesReceived: 4,
      },
    ],
    ['in-2', { id: 'in-2', type: 'inbound-rtp', kind: 'video', packetsReceived: 999 }],
  ]);
  const { call, facts } = buildCall(jest.fn().mockResolvedValue(stats));
  await (call as any).sampleV2((call as any).peer);
  await flush();
  const statsFact = facts.find((f) => f.kind === 'stats') as Extract<V2Fact, { kind: 'stats' }>;
  expect(statsFact.numbers['in.packetsReceived']).toBe(4);
  expect(statsFact.numbers['out.packetsSent']).toBe(9);
  expect(statsFact.numbers['rin.jitter']).toBe(5);
  expect(statsFact.numbers['rout.roundTripTime']).toBe(7);
  expect(statsFact.numbers['src.totalAudioEnergy']).toBe(0.09);
  expect(statsFact.numbers['play.totalSamplesCount']).toBe(9600);
  expect(statsFact.numbers['pair.bytesSent']).toBe(1);
  expect(statsFact.numbers['tr.bytesReceived']).toBe(4);
  expect(statsFact.candidatePairId).toBe('pair-1');
});

test('terminal facts classify app ends: rejected for inbound decline, cancelled for unanswered outbound', async () => {
  const { call, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
  call.hangup();
  await flush();
  await flush();
  expect(facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    reason: 'cancelled',
    answered: false,
    last_state: 'new',
  });

  const inbound = buildCall(jest.fn().mockResolvedValue(new Map()));
  (inbound.call as any).direction = 'inbound';
  inbound.call.hangup();
  await flush();
  await flush();
  expect(inbound.facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    reason: 'rejected',
  });

  const answered = buildCall(jest.fn().mockResolvedValue(new Map()));
  (answered.call as any).v2Answered = true;
  answered.call.hangup();
  await flush();
  await flush();
  expect(answered.facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    reason: 'local_hangup',
    answered: true,
  });
});

test('terminals carry the JS-vocabulary initiator and the raw cause evidence', async () => {
  const { call, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
  call.hangup();
  await flush();
  await flush();
  expect(facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    initiator: 'app:call.hangup',
    cause: 'USER_BUSY',
    cause_code: 17,
  });

  const remote = buildCall(jest.fn().mockResolvedValue(new Map()));
  (remote.call as any).handleHangupEvent({
    method: 'telnyx_rtc.bye',
    params: {
      callID: 'call-1',
      cause: 'NORMAL_CLEARING',
      causeCode: 16,
      sipCode: 200,
      sipReason: 'OK',
    },
  });
  await flush();
  await flush();
  expect(remote.facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    initiator: 'remote:telnyx_rtc.bye',
    cause: 'NORMAL_CLEARING',
    cause_code: 16,
    sip_code: 200,
    sip_reason: 'OK',
  });
});

test('terminal fact carries remote BYE evidence and classifies busy versus normal remote clears', async () => {
  const bye = (overrides: Record<string, unknown>) => ({
    method: 'telnyx_rtc.bye',
    params: {
      callID: 'call-1',
      cause: 'NORMAL_CLEARING',
      causeCode: 16,
      sipCode: 200,
      sipReason: 'OK',
      sip_call_id: 'sip-1',
      ...overrides,
    },
  });
  const { call, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
  (call as any).handleHangupEvent(
    bye({ cause: 'USER_BUSY', causeCode: 17, sipCode: 486, sipReason: 'Busy Here' })
  );
  await flush();
  await flush();
  expect(facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    reason: 'busy',
    answered: false,
    cause: 'USER_BUSY',
    cause_code: 17,
    sip_code: 486,
    sip_reason: 'Busy Here',
    initiator: 'remote:telnyx_rtc.bye',
  });

  const normal = buildCall(jest.fn().mockResolvedValue(new Map()));
  (normal.call as any).v2Answered = true;
  (normal.call as any).handleHangupEvent(bye({}));
  await flush();
  await flush();
  expect(normal.facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    reason: 'remote_hangup',
    answered: true,
  });

  const noAnswer = buildCall(jest.fn().mockResolvedValue(new Map()));
  (noAnswer.call as any).handleHangupEvent(
    bye({ cause: 'NO_ANSWER', causeCode: 19, sipCode: 480, sipReason: 'Request Timeout' })
  );
  await flush();
  await flush();
  expect(noAnswer.facts.find((f) => f.kind === 'callEndedWithCause')).toMatchObject({
    reason: 'no_answer',
  });
});

test('call_state and call_ended carry peer states and provider ids (KMP C1/C2) read at state time', async () => {
  const { call, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
  const pc: any = {
    getStats: jest.fn().mockResolvedValue(new Map()),
    signalingState: 'have-local-offer',
    iceConnectionState: 'checking',
    iceGatheringState: 'gathering',
    connectionState: 'connecting',
  };
  (call as any).peer = { getPeerConnection: () => pc, close: jest.fn() };
  (call as any).handleRingingEvent({
    params: { telnyx_leg_id: 'leg-1', telnyx_session_id: 'sess-1' },
  });
  pc.signalingState = 'stable';
  await flush();
  const ringing = facts.findIndex((f) => f.kind === 'callState' && (f as any).state === 'ringing');
  expect(facts[ringing - 1]).toMatchObject({
    kind: 'peerStates',
    signaling_state: 'have-local-offer',
    ice_connection_state: 'checking',
    ice_gathering_state: 'gathering',
    connection_state: 'connecting',
  });
  expect(facts[ringing - 2]).toMatchObject({
    kind: 'callIdentifiers',
    telnyx_leg_id: 'leg-1',
    telnyx_session_id: 'sess-1',
  });
  (call as any).handleHangupEvent({
    params: { callID: 'call-1', cause: 'NORMAL_CLEARING', sip_call_id: 'sip-1' },
  });
  await flush();
  await flush();
  const ids = facts.filter((f) => f.kind === 'callIdentifiers');
  expect(ids).toHaveLength(2);
  expect(ids[1]).toMatchObject({ sip_call_id: 'sip-1', telnyx_leg_id: 'leg-1' });
  const ended = facts.findIndex((f) => f.kind === 'callEndedWithCause');
  expect(ended).toBeGreaterThan(-1);
  expect(
    facts
      .slice(0, ended)
      .reverse()
      .find((f) => f.kind === 'peerStates')
  ).toMatchObject({ signaling_state: 'stable' });
});
