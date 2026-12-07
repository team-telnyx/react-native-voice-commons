import { Call } from '../lib/call';
import type { V2Fact, V2MediaTracker } from '../lib/call-report-v2';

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
    reportIceCandidate: jest.fn((input) => facts.push({ kind: 'iceCandidate', ...input })),
    reportMediaSnapshot: jest.fn((input) => facts.push({ kind: 'mediaSnapshot', ...input })),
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
    options: { destinationNumber: 'local-test' },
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
  const peer: any = { getPeerConnection: () => ({ getStats }), close: jest.fn() };
  (call as any).peer = peer;
  return { call, peer, owner, facts };
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

const audioStats = () =>
  new Map<string, unknown>([
    [
      'in-1',
      { id: 'in-1', type: 'inbound-rtp', kind: 'audio', codecId: 'codec-1', packetsReceived: 4 },
    ],
    [
      'out-1',
      { id: 'out-1', type: 'outbound-rtp', kind: 'audio', codecId: 'codec-2', packetsSent: 9 },
    ],
    [
      'codec-1',
      {
        id: 'codec-1',
        type: 'codec',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
        payloadType: 111,
        sdpFmtpLine: 'minptime=10',
      },
    ],
    [
      'codec-2',
      {
        id: 'codec-2',
        type: 'codec',
        mimeType: 'audio/pcmu',
        clockRate: 8000,
        channels: 1,
        payloadType: 0,
      },
    ],
    [
      'tr-1',
      { id: 'tr-1', type: 'transport', selectedCandidatePairId: 'pair-1', dtlsState: 'connected' },
    ],
    [
      'pair-1',
      {
        id: 'pair-1',
        type: 'candidate-pair',
        localCandidateId: 'local-1',
        remoteCandidateId: 'remote-1',
      },
    ],
    [
      'local-1',
      {
        id: 'local-1',
        type: 'local-candidate',
        candidateType: 'host',
        protocol: 'udp',
        ip: '192.0.2.10',
        port: 50000,
        priority: 100,
        foundation: 'f1',
        networkType: 'wifi',
      },
    ],
    [
      'remote-1',
      {
        id: 'remote-1',
        type: 'remote-candidate',
        candidateType: 'srflx',
        protocol: 'udp',
        ip: '198.51.100.5',
        port: 44444,
        priority: 200,
        foundation: 'f2',
      },
    ],
  ]);

describe('V2MediaTracker', () => {
  test('the first snapshot waits for sending and carries initial', () => {
    const tracker: V2MediaTracker = new (require('../lib/call-report-v2').V2MediaTracker)();
    expect(tracker.next({ dtlsState: 'connected' })).toBeNull();
    const initial = tracker.next({ sending: true });
    expect(initial).toEqual({ changed: ['initial'], sending: true });
  });

  test('later snapshots carry only the groups that changed', () => {
    const tracker: V2MediaTracker = new (require('../lib/call-report-v2').V2MediaTracker)();
    tracker.next({ sending: true });
    expect(tracker.next({ sending: true })).toBeNull();
    const sending = tracker.next({ sending: false });
    expect(sending).toEqual({ changed: ['sending'], sending: false });
    const both = tracker.next({
      sending: false,
      dtlsState: 'failed',
      codecIn: { mime_type: 'audio/opus', clock_rate: 48000, channels: 2, payload_type: 111 },
      localCandidate: { candidate_type: 'host', protocol: 'udp' },
      remoteCandidate: { candidate_type: 'srflx', protocol: 'udp' },
    });
    expect(both).not.toBeNull();
    const changed = (both as Record<string, unknown>)['changed'];
    expect(changed).toEqual(expect.arrayContaining(['dtls_state', 'codec', 'candidate_pair']));
    expect(changed).not.toContain('sending');
    expect((both as Record<string, unknown>)['dtls_state']).toBe('failed');
    expect((both as Record<string, unknown>)['codec_in']).toBeDefined();
    expect((both as Record<string, unknown>)['local_candidate']).toBeDefined();
    expect((both as Record<string, unknown>)['remote_candidate']).toBeDefined();
    expect(both as Record<string, unknown>).not.toHaveProperty('sending');
  });

  test('an unchanged interval never produces an empty changed record', () => {
    const tracker: V2MediaTracker = new (require('../lib/call-report-v2').V2MediaTracker)();
    tracker.next({ sending: true, dtlsState: 'connected' });
    expect(tracker.next({ sending: true, dtlsState: 'connected' })).toBeNull();
    expect(tracker.next({ sending: true, dtlsState: 'connected', codecIn: null })).toBeNull();
  });

  test('freshly decoded but content-equal objects do not count as changes', () => {
    const tracker: V2MediaTracker = new (require('../lib/call-report-v2').V2MediaTracker)();
    tracker.next({
      sending: true,
      codecIn: { mime_type: 'audio/opus', clock_rate: 48000, channels: 2, payload_type: 111 },
    });
    expect(
      tracker.next({
        sending: true,
        codecIn: { mime_type: 'audio/opus', clock_rate: 48000, channels: 2, payload_type: 111 },
      })
    ).toBeNull();
    expect(
      tracker.next({
        sending: true,
        codecIn: { clock_rate: 48000, mime_type: 'audio/opus', channels: 2, payload_type: 111 },
      })
    ).toBeNull();
    const codec = tracker.next({
      sending: true,
      codecIn: { mime_type: 'audio/pcmu', clock_rate: 8000, channels: 1, payload_type: 0 },
    });
    expect(codec).toEqual({
      changed: ['codec'],
      codec_in: { mime_type: 'audio/pcmu', clock_rate: 8000, channels: 1, payload_type: 0 },
    });
  });

  test('the candidate-pair group needs both sides', () => {
    const tracker: V2MediaTracker = new (require('../lib/call-report-v2').V2MediaTracker)();
    tracker.next({ sending: true });
    expect(
      tracker.next({ sending: true, localCandidate: { candidate_type: 'host', protocol: 'udp' } })
    ).toBeNull();
  });

  test('reset starts a fresh first snapshot for a new peer', () => {
    const tracker: V2MediaTracker = new (require('../lib/call-report-v2').V2MediaTracker)();
    tracker.next({ sending: true, dtlsState: 'connected' });
    tracker.reset();
    const initial = tracker.next({ sending: true });
    expect(initial).toMatchObject({ changed: ['initial'], sending: true });
    const next = tracker.next({ sending: false });
    expect(next).toMatchObject({ changed: ['sending'], sending: false });
  });
});

const sendingStream = (enabled: boolean) => ({
  getTracks: () => [{ kind: 'audio', enabled }],
});

describe('call media and ICE observations', () => {
  test('per-sample snapshots decode codec and candidate pairs from the stats rows', async () => {
    const { call, facts } = buildCall(jest.fn().mockResolvedValue(audioStats()));
    (call as any).options.localStream = sendingStream(true);
    (call as any).noteV2PeerCreated();
    (call as any).emitV2InitialMediaSnapshot();
    await flush();
    const initial = facts.find((f) => f.kind === 'mediaSnapshot') as Record<string, any>;
    expect(initial['payload']).toEqual({ changed: ['initial'], sending: true });

    await (call as any).sampleV2((call as any).peer);
    await flush();
    const samples = facts.filter((f) => f.kind === 'mediaSnapshot') as Array<Record<string, any>>;
    expect(samples).toHaveLength(2);
    expect(samples[1]['payload']['changed']).toEqual(['codec', 'candidate_pair', 'dtls_state']);
    const codecIn = samples[1]['payload']['codec_in'] as Record<string, unknown>;
    expect(codecIn['mime_type']).toBe('audio/opus');
    expect(codecIn['sdp_fmtp_line']).toBe('minptime=10');
    const local = samples[1]['payload']['local_candidate'] as Record<string, unknown>;
    expect(local).toMatchObject({ candidate_type: 'host', protocol: 'udp', network_type: 'wifi' });

    const remote = facts.filter((f) => f.kind === 'iceCandidate') as Array<Record<string, any>>;
    expect(remote).toHaveLength(1);
    expect(remote[0]['side']).toBe('remote');
    expect(remote[0]['candidateLine']).toContain('typ srflx');
    expect(remote[0]['signaled']).toBeUndefined();
  });

  test('unchanged intervals emit only the stats fact', async () => {
    const { call, facts } = buildCall(jest.fn().mockResolvedValue(audioStats()));
    (call as any).options.localStream = sendingStream(true);
    (call as any).noteV2PeerCreated();
    (call as any).emitV2InitialMediaSnapshot();
    await flush();
    await (call as any).sampleV2((call as any).peer);
    await flush();
    const count = facts.filter((f) => f.kind === 'mediaSnapshot').length;
    expect(count).toBe(2);
    await (call as any).sampleV2((call as any).peer);
    await flush();
    expect(facts.filter((f) => f.kind === 'mediaSnapshot')).toHaveLength(count);
    expect(facts.filter((f) => f.kind === 'stats').length).toBeGreaterThanOrEqual(2);
  });

  test('gathered local candidates report the iceCandidate fact on both ICE modes', async () => {
    const { call, peer, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
    (call as any).noteV2PeerCreated();
    expect(typeof peer.onV2LocalCandidate).toBe('function');
    peer.onV2LocalCandidate({
      candidate: 'candidate:1 1 udp 100 192.0.2.5 5000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    peer.onV2LocalCandidate({
      candidate: 'candidate:2 1 udp 101 192.0.2.9 5002 typ srflx',
      sdpMLineIndex: -1,
    });
    await flush();
    const ice = facts.filter((f) => f.kind === 'iceCandidate') as Array<Record<string, any>>;
    expect(ice).toHaveLength(2);
    expect(ice[0]).toMatchObject({ side: 'local', signaled: true, sdpMid: '0', sdpMLineIndex: 0 });
    expect(ice[1]['sdpMLineIndex']).toBeUndefined();
    expect(ice[1]['candidateLine']).toContain('typ srflx');
  });
});
