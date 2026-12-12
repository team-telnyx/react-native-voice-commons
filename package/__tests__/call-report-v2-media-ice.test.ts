import { v2PeerConfiguration } from '../lib/call-report-v2-media';
import { Call } from '../lib/call';
import { V2MediaTracker, type V2Fact } from '../lib/call-report-v2';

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
  const peer: any = {
    getPeerConnection: () => ({ getStats }),
    close: jest.fn(),
    v2Marks: { mark: jest.fn() },
  };
  (call as any).peer = peer;
  return { call, peer, owner, facts };
}

async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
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
  test('waits for sending, then emits separate snapshots in group order', () => {
    const tracker = new V2MediaTracker();
    const peerState = { dtls_state: 'connected' };
    const codec = { codec_in: { mime_type: 'audio/opus' }, extra: { mid: '0' } };
    expect(tracker.next({ peerState, codec })).toEqual([]);
    expect(tracker.next({ sending: true, peerState, codec })).toEqual([
      { changed: ['initial'], sending: true },
      { changed: ['codec'], ...codec },
      { changed: ['dtls_state'], ...peerState },
    ]);
    expect(
      tracker.next({
        sending: true,
        peerState: { ...peerState },
        codec: { extra: { mid: '0' }, codec_in: { mime_type: 'audio/opus' } },
      })
    ).toEqual([]);
    expect(tracker.next({ sending: false, peerState, codec })).toEqual([
      { changed: ['sending'], sending: false },
    ]);
    tracker.reset();
    expect(tracker.next({ sending: true })).toEqual([{ changed: ['initial'], sending: true }]);
  });

  test('a selected-pair switch carries the previous pair; a detail-only update does not (JS / native #903)', () => {
    const tracker = new V2MediaTracker();
    const srflx = {
      candidate_type: 'srflx',
      address: '198.51.100.1',
      port: 5000,
      url: 'stun:stun.example:3478',
    };
    const prflx = { candidate_type: 'prflx', address: '198.51.100.2', port: 6000 };
    const host = { candidate_type: 'host', address: '203.0.113.9', port: 7000 };
    const first = { local_candidate: srflx, remote_candidate: host, pair_changes: 1 };
    expect(tracker.next({ sending: true, candidatePair: first })).toEqual([
      { changed: ['initial'], sending: true },
      { changed: ['candidate_pair'], ...first },
    ]);
    const detail = { ...first, state: 'succeeded' };
    expect(tracker.next({ sending: true, candidatePair: detail })).toEqual([
      { changed: ['candidate_pair'], ...detail },
    ]);
    const switched = { local_candidate: prflx, remote_candidate: host, pair_changes: 2 };
    expect(tracker.next({ sending: true, candidatePair: switched })).toEqual([
      {
        changed: ['candidate_pair'],
        ...switched,
        previous_local_candidate: srflx,
        previous_remote_candidate: host,
      },
    ]);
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
    expect(samples.map((sample) => sample.payload.changed)).toEqual([
      ['initial'],
      ['codec'],
      ['candidate_pair'],
      ['dtls_state'],
    ]);
    const codecIn = samples[1]['payload']['codec_in'] as Record<string, unknown>;
    expect(codecIn['mime_type']).toBe('audio/opus');
    expect(codecIn['sdp_fmtp_line']).toBe('minptime=10');
    const local = samples[2]['payload']['local_candidate'] as Record<string, unknown>;
    expect(local).toMatchObject({ candidate_type: 'host', protocol: 'udp', network_type: 'wifi' });

    const remote = facts.filter((f) => f.kind === 'iceCandidate') as Array<Record<string, any>>;
    expect(remote).toHaveLength(1);
    expect(remote[0]['side']).toBe('remote');
    expect(remote[0]['candidateLine']).toContain('typ srflx');
    expect(remote[0]['signaled']).toBeUndefined();
  });

  test('codec snapshots carry RTP parameters and update when parameters change', async () => {
    const stats = audioStats();
    Object.assign(stats.get('in-1')!, { ssrc: 10 });
    Object.assign(stats.get('out-1')!, { ssrc: 20, targetBitrate: 48000 });
    const { call, peer, owner } = buildCall(jest.fn().mockResolvedValue(stats));
    const encoding = { active: true, priority: 'high', networkPriority: 'low', maxBitrate: 64000 };
    const getParameters = jest.fn(() => ({
      codecs: [
        {
          mimeType: 'audio/opus',
          clockRate: 48000,
          payloadType: 111,
          channels: 2,
          sdpFmtpLine: 'minptime=10',
        },
      ],
      encodings: [encoding],
      headerExtensions: [{ uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level' }],
      rtcp: { reducedSize: false },
    }));
    const receiver = { track: { kind: 'audio' }, getParameters: () => ({ encodings: [] }) };
    const pc = {
      ...peer.getPeerConnection(),
      getTransceivers: () => [{ mid: '0', sender: { getParameters }, receiver }],
    };
    peer.getPeerConnection = () => pc;
    (call as any).options.localStream = sendingStream(true);

    const sample = async () => {
      await (call as any).sampleV2(peer);
      await flush();
      return owner.reportMediaSnapshot.mock.calls.map(([fact]) => fact.payload);
    };
    expect((await sample())[1]).toMatchObject({
      changed: ['codec'],
      target_bitrate_bps: 48000,
      extra: {
        mid: '0',
        ssrc_in: 10,
        ssrc_out: 20,
        send_parameters: {
          codecs: [
            {
              mime_type: 'audio/opus',
              clock_rate: 48000,
              payload_type: 111,
              channels: 2,
              sdp_fmtp_line: 'minptime=10',
            },
          ],
          encodings: [
            { active: true, priority: 'high', network_priority: 'low', max_bitrate: 64000 },
          ],
          header_extensions: ['urn:ietf:params:rtp-hdrext:ssrc-audio-level'],
          rtcp_reduced_size: false,
        },
        receive_parameters: { encodings: [] },
      },
    });
    owner.reportMediaSnapshot.mockClear();
    expect(await sample()).toEqual([]);
    encoding.maxBitrate = 32000;
    expect(await sample()).toEqual([
      expect.objectContaining({
        changed: ['codec'],
        extra: expect.objectContaining({
          send_parameters: expect.objectContaining({
            encodings: [expect.objectContaining({ max_bitrate: 32000 })],
          }),
        }),
      }),
    ]);
    owner.reportMediaSnapshot.mockClear();
    getParameters.mockImplementationOnce(() => {
      throw new Error('closed');
    });
    expect((await sample())[0].extra).not.toHaveProperty('send_parameters');
  });

  test('candidate snapshots report the selected pair, its state, and call-wide selection count', async () => {
    const stats = audioStats();
    Object.assign(stats.get('local-1')!, {
      candidateType: 'relay',
      url: 'turns:turn.example.test:443',
      relayProtocol: 'tls',
    });
    Object.assign(stats.get('pair-1')!, { state: 'succeeded', nominated: false });
    const { call, peer, owner } = buildCall(jest.fn().mockResolvedValue(stats));
    (call as any).options.localStream = sendingStream(true);

    const sample = async () => {
      owner.reportMediaSnapshot.mockClear();
      await (call as any).sampleV2(peer);
      await flush();
      return owner.reportMediaSnapshot.mock.calls
        .map(([fact]) => fact.payload)
        .filter((payload) => payload.changed[0] === 'candidate_pair');
    };
    expect(await sample()).toEqual([
      expect.objectContaining({
        local_candidate: expect.objectContaining({
          url: 'turns:turn.example.test:443',
          relay_protocol: 'tls',
        }),
        remote_candidate: expect.not.objectContaining({ url: expect.anything() }),
        pair_changes: 1,
        extra: { pair_state: 'succeeded', pair_nominated: false },
      }),
    ]);
    expect(await sample()).toEqual([]);
    Object.assign(stats.get('pair-1')!, { nominated: true });
    expect(await sample()).toEqual([
      expect.objectContaining({
        pair_changes: 1,
        extra: { pair_state: 'succeeded', pair_nominated: true },
      }),
    ]);
    stats.set('pair-2', { ...(stats.get('pair-1') as object), id: 'pair-2' });
    Object.assign(stats.get('tr-1')!, { selectedCandidatePairId: 'pair-2' });
    expect(await sample()).toEqual([expect.objectContaining({ pair_changes: 2 })]);
    (call as any).noteV2PeerCreated();
    expect(await sample()).toEqual([expect.objectContaining({ pair_changes: 3 })]);
  });

  test('peer snapshots report transport and connection state, transitions, and configuration', async () => {
    const stats = audioStats();
    const transport = stats.get('tr-1') as Record<string, unknown>;
    Object.assign(transport, {
      iceState: 'checking',
      dtlsState: 'connecting',
      tlsVersion: 'FEFD',
      srtpCipher: 'AES_CM_128_HMAC_SHA1_80',
      dtlsCipher: 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256',
      dtlsRole: 'server',
      iceRole: 'controlling',
      localCertificateId: 'local-cert',
      remoteCertificateId: 'remote-cert',
    });
    stats.set('local-cert', {
      id: 'local-cert',
      type: 'certificate',
      fingerprintAlgorithm: 'sha-256',
    });
    stats.set('remote-cert', {
      id: 'remote-cert',
      type: 'certificate',
      fingerprintAlgorithm: 'sha-384',
    });
    const { call, peer, owner } = buildCall(jest.fn().mockResolvedValue(stats));
    const pc = {
      ...peer.getPeerConnection(),
      connectionState: 'connecting',
      iceConnectionState: 'new',
      signalingState: 'stable',
      iceGatheringState: 'gathering',
    };
    peer.getPeerConnection = () => pc;
    peer.v2MediaConfiguration = v2PeerConfiguration({
      bundlePolicy: 'max-compat',
      iceCandidatePoolSize: 0,
      iceTransportPolicy: 'all',
      rtcpMuxPolicy: 'require',
      sdpSemantics: 'unified-plan',
      iceServers: [
        { urls: 'stun:stun.example.test' },
        {
          urls: ['turn:embedded:secret@turn.example.test', 'turns:turn.example.test'],
          credential: 'secret',
        },
      ],
    });
    (call as any).options.localStream = sendingStream(true);

    const sample = async () => {
      owner.reportMediaSnapshot.mockClear();
      await (call as any).sampleV2(peer);
      await flush();
      return owner.reportMediaSnapshot.mock.calls.map(([fact]) => fact.payload);
    };
    const configuration = {
      changed: [],
      extra: {
        changed: ['configuration'],
        peer_configuration: {
          bundle_policy: 'max-compat',
          ice_candidate_pool_size: 0,
          ice_transport_policy: 'all',
          rtcp_mux_policy: 'require',
          sdp_semantics: 'unified-plan',
          ice_server_count: 3,
          ice_servers: [
            { url: 'stun:stun.example.test', has_credential: false },
            { url: 'turn:turn.example.test', has_credential: true },
            { url: 'turns:turn.example.test', has_credential: true },
          ],
        },
      },
    };
    const first = await sample();
    expect(first[0]).toEqual({ changed: ['initial'], sending: true });
    expect(first[1]).toEqual(configuration);
    expect(first[4]).toEqual({
      changed: ['ice_state', 'dtls_state'],
      ice_state: 'checking',
      dtls_state: 'connecting',
      peer_connection_state: 'connecting',
      dtls_version: 'FEFD',
      srtp_cipher: 'AES_CM_128_HMAC_SHA1_80',
      extra: {
        dtls_cipher: 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256',
        dtls_role: 'server',
        ice_role: 'controlling',
        signaling_state: 'stable',
        ice_gathering_state: 'gathering',
        local_certificate_algorithm: 'sha-256',
        remote_certificate_algorithm: 'sha-384',
      },
    });
    delete transport.iceState;
    transport.dtlsState = 'connected';
    pc.iceConnectionState = pc.connectionState = 'connected';
    expect(await sample()).toEqual([
      expect.objectContaining({
        changed: ['ice_state', 'dtls_state'],
        ice_state: 'connected',
        dtls_state: 'connected',
        peer_connection_state: 'connected',
        previous_ice_state: 'checking',
        previous_dtls_state: 'connecting',
        previous_peer_connection_state: 'connecting',
      }),
    ]);
    pc.iceGatheringState = 'complete';
    expect(await sample()).toEqual([
      expect.objectContaining({
        changed: [],
        extra: expect.objectContaining({
          changed: ['peer_state'],
          ice_gathering_state: 'complete',
        }),
      }),
    ]);
    expect(await sample()).toEqual([]);
    (call as any).noteV2PeerCreated();
    expect((await sample())[1]).toEqual(configuration);
  });

  test('audio snapshots report actual track settings and react to direction and track changes', async () => {
    const { call, peer, owner } = buildCall(jest.fn().mockResolvedValue(audioStats()));
    const getSettings = jest.fn(() => ({
      autoGainControl: true,
      channelCount: 2,
      echoCancellation: false,
      noiseSuppression: true,
      sampleRate: 48000,
      deviceId: 'private',
    }));
    const input = { kind: 'audio', enabled: true, readyState: 'live', getSettings };
    const remote = { kind: 'audio', enabled: false, readyState: 'live' };
    const transceiver = {
      currentDirection: 'recvonly',
      direction: 'sendrecv',
      sender: { track: input },
      receiver: { track: remote },
    };
    const pc = { ...peer.getPeerConnection(), getTransceivers: () => [transceiver] };
    peer.getPeerConnection = () => pc;

    const sample = async () => {
      owner.reportMediaSnapshot.mockClear();
      await (call as any).sampleV2(peer);
      await flush();
      return owner.reportMediaSnapshot.mock.calls
        .map(([fact]) => fact.payload)
        .filter((payload) => payload.changed[0] === 'sending' || payload.changed[0] === 'initial');
    };
    expect(await sample()).toEqual([
      { changed: ['initial'], sending: true },
      {
        changed: ['sending'],
        sending: true,
        direction: 'recvonly',
        input_settings: {
          auto_gain_control: true,
          channel_count: 2,
          echo_cancellation: false,
          noise_suppression: true,
          sample_rate: 48000,
        },
        extra: {
          input_ready_state: 'live',
          requested_direction: 'sendrecv',
          remote_track: { enabled: false, ready_state: 'live' },
        },
      },
    ]);
    expect(await sample()).toEqual([]);
    transceiver.currentDirection = 'sendrecv';
    remote.readyState = 'ended';
    getSettings.mockImplementationOnce(() => {
      throw new Error('closed');
    });
    const [changed] = await sample();
    expect(changed).toEqual({
      changed: ['sending'],
      sending: true,
      direction: 'sendrecv',
      extra: {
        input_ready_state: 'live',
        requested_direction: 'sendrecv',
        remote_track: { enabled: false, ready_state: 'ended' },
      },
    });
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
    expect(count).toBe(4);
    await (call as any).sampleV2((call as any).peer);
    await flush();
    expect(facts.filter((f) => f.kind === 'mediaSnapshot')).toHaveLength(count);
    expect(facts.filter((f) => f.kind === 'stats').length).toBeGreaterThanOrEqual(2);
  });

  test('stats include all candidate-pair counters alongside the selected pair counters', async () => {
    const stats = audioStats();
    const counters = {
      requestsSent: 2,
      responsesReceived: 3,
      requestsReceived: 4,
      responsesSent: 5,
      consentRequestsSent: 6,
      bytesSent: 7,
      bytesReceived: 8,
      packetsSent: 9,
      packetsReceived: 10,
      packetsDiscardedOnSend: 0,
      bytesDiscardedOnSend: 12,
    };
    Object.assign(stats.get('pair-1')!, counters, { currentRoundTripTime: 0.1 });
    stats.set('pair-2', {
      id: 'pair-2',
      type: 'candidate-pair',
      requestsSent: 20,
      packetsSent: 12,
      responsesReceived: '30',
      bytesDiscardedOnSend: Infinity,
    });
    stats.set('other', { id: 'other', type: 'transport', requestsSent: 100 });
    const { call, peer, facts } = buildCall(jest.fn().mockResolvedValue(stats));
    await (call as any).sampleV2(peer);
    await flush();
    const fact = facts.find((event) => event.kind === 'stats');
    expect(fact).toMatchObject({
      candidatePairId: 'pair-1',
      numbers: {
        ...Object.fromEntries(
          Object.entries(counters).map(([field, value]) => ['pair.' + field, value])
        ),
        'pairs.requestsSent': 22,
        'pairs.responsesReceived': 3,
        'pairs.requestsReceived': 4,
        'pairs.responsesSent': 5,
        'pairs.consentRequestsSent': 6,
        'pairs.bytesSent': 7,
        'pairs.bytesReceived': 8,
        'pairs.packetsSent': 21,
        'pairs.packetsReceived': 10,
        'pairs.packetsDiscardedOnSend': 0,
        'pairs.bytesDiscardedOnSend': 12,
      },
    });
    expect(fact?.numbers['pairs.currentRoundTripTime']).toBeUndefined();
  });

  test('host ICE reports immediately and server ICE enriches from the next sample', async () => {
    const stats = new Map([
      [
        'relay',
        {
          type: 'local-candidate',
          candidateType: 'relay',
          foundation: 'different',
          protocol: 'udp',
          address: '192.0.2.9',
          port: 5002,
          url: 'turns:turn.example.test:443',
          relayProtocol: 'tls',
        },
      ],
      [
        'remote',
        {
          type: 'remote-candidate',
          candidateType: 'srflx',
          foundation: '3',
          protocol: 'udp',
          address: '192.0.2.8',
          port: 5003,
          url: 'stun:wrong.example.test',
        },
      ],
      [
        'srflx',
        {
          type: 'local-candidate',
          candidateType: 'srflx',
          foundation: '3',
          url: 'stun:stun.example.test',
        },
      ],
    ]);
    const { call, peer, owner } = buildCall(jest.fn().mockResolvedValue(stats));
    (call as any).noteV2PeerCreated();
    peer.sinceIceGatheringStartedMs = 5;
    peer.iceGatheringStateName = 'gathering';
    peer.onV2LocalCandidate({
      candidate: 'candidate:1 1 udp 100 192.0.2.5 5000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    peer.onV2LocalCandidate({
      candidate: 'candidate:2 1 UDP 101 192.0.2.9 5002 typ relay',
      sdpMLineIndex: -1,
    });
    peer.onV2LocalCandidate({
      candidate: 'candidate:3 1 udp 101 192.0.2.8 5003 typ srflx',
    });
    peer.sinceIceGatheringStartedMs = 800;
    peer.iceGatheringStateName = 'complete';
    await flush();
    expect(owner.reportIceCandidate).toHaveBeenCalledTimes(1);
    expect(owner.reportIceCandidate.mock.calls[0][0]).toMatchObject({
      side: 'local',
      signaled: true,
      sdpMid: '0',
      sdpMLineIndex: 0,
    });

    await (call as any).sampleV2(peer);
    await flush();
    expect(owner.reportIceCandidate.mock.calls.map(([fact]) => fact).slice(1)).toEqual([
      expect.objectContaining({
        side: 'local',
        sdpMLineIndex: undefined,
        url: 'turns:turn.example.test:443',
        relayProtocol: 'tls',
        sinceGatheringStartedMs: 5,
        iceGatheringState: 'gathering',
      }),
      expect.objectContaining({ url: 'stun:stun.example.test', sinceGatheringStartedMs: 5 }),
    ]);
    await (call as any).sampleV2(peer);
    await flush();
    expect(owner.reportIceCandidate).toHaveBeenCalledTimes(3);
  });

  test('a candidate-only stats sample enriches ICE before the call answers', async () => {
    jest.useFakeTimers();
    try {
      const row = {
        type: 'local-candidate',
        candidateType: 'srflx',
        ip: '192.0.2.9',
        port: 5002,
        protocol: 'udp',
        url: 'stun:preanswer.example.test',
      };
      const { call, peer, owner, facts } = buildCall(
        jest.fn().mockResolvedValue(new Map([['local', row]]))
      );
      (call as any).noteV2PeerCreated();
      peer.onV2LocalCandidate({ candidate: 'candidate:1 1 udp 100 192.0.2.9 5002 typ srflx' });
      await jest.advanceTimersByTimeAsync(1499);
      expect(owner.reportIceCandidate).toHaveBeenCalledTimes(1);
      expect(owner.reportIceCandidate.mock.calls[0][0]).toMatchObject({ url: row.url });
      expect(facts.some((fact) => fact.kind === 'stats')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('server candidates time out once when stats are unavailable', async () => {
    jest.useFakeTimers();
    try {
      const { call, peer, owner } = buildCall(jest.fn().mockReturnValue(new Promise(() => {})));
      (call as any).noteV2PeerCreated();
      const candidateLine = 'candidate:2 1 udp 101 192.0.2.9 5002 typ relay';
      peer.sinceIceGatheringStartedMs = 10;
      peer.onV2LocalCandidate({ candidate: candidateLine });
      await jest.advanceTimersByTimeAsync(1499);
      expect(owner.reportIceCandidate).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(owner.reportIceCandidate).toHaveBeenCalledTimes(1);
      expect(owner.reportIceCandidate.mock.calls[0][0]).toMatchObject({
        candidateLine,
        sinceGatheringStartedMs: 10,
      });
      expect(owner.reportIceCandidate.mock.calls[0][0]).not.toHaveProperty('url');
      expect(owner.reportIceCandidate.mock.calls[0][0]).not.toHaveProperty('relayProtocol');
    } finally {
      jest.useRealTimers();
    }
  });
});

test('peer state callbacks report transitions with previous ice and peer connection states (native #903)', async () => {
  const { call, peer, facts } = buildCall(jest.fn().mockResolvedValue(new Map()));
  (call as any).options.localStream = sendingStream(true);
  const pc: Record<string, unknown> = {
    getStats: jest.fn(),
    iceConnectionState: 'checking',
    connectionState: 'connecting',
    signalingState: 'stable',
    iceGatheringState: 'complete',
  };
  peer.getPeerConnection = () => pc;
  (call as any).noteV2PeerCreated();
  peer.onV2PeerStateChange();
  Object.assign(pc, { iceConnectionState: 'connected', connectionState: 'connected' });
  peer.onV2PeerStateChange();
  peer.onV2PeerStateChange(); // unchanged: no snapshot
  await flush();
  const payloads = facts
    .filter((f) => f.kind === 'mediaSnapshot')
    .map((f) => (f as Record<string, any>).payload);
  expect(payloads.map((p) => p.changed)).toEqual([['initial'], ['ice_state'], ['ice_state']]);
  expect(payloads[1]).toMatchObject({ ice_state: 'checking', peer_connection_state: 'connecting' });
  expect(payloads[2]).toMatchObject({
    ice_state: 'connected',
    previous_ice_state: 'checking',
    peer_connection_state: 'connected',
    previous_peer_connection_state: 'connecting',
  });
});

test('remote_certificate_algorithm falls back to the remote SDP fingerprint once DTLS connected (native #903)', () => {
  const { v2PeerState, v2RemoteFingerprintAlgorithm } = jest.requireActual(
    '../lib/call-report-v2-media'
  );
  const sdp = 'v=0\r\na=group:BUNDLE 0\r\na=fingerprint:SHA-256 AB:CD:EF\r\na=setup:actpass\r\n';
  expect(v2RemoteFingerprintAlgorithm(sdp)).toBe('sha-256');
  expect(v2RemoteFingerprintAlgorithm(undefined)).toBeUndefined();
  const pc = {
    remoteDescription: { sdp },
    iceConnectionState: 'connected',
    connectionState: 'connected',
  };
  const rows = [{ type: 'certificate', id: 'L', fingerprintAlgorithm: 'sha-256' }];
  const connected = v2PeerState(pc, { dtlsState: 'connected', localCertificateId: 'L' }, rows);
  expect(connected.extra).toMatchObject({
    local_certificate_algorithm: 'sha-256',
    remote_certificate_algorithm: 'sha-256',
  });
  const connecting = v2PeerState(pc, { dtlsState: 'connecting' }, []);
  expect(connecting.extra?.remote_certificate_algorithm).toBeUndefined();
  const fromStats = v2PeerState(pc, { dtlsState: 'connected', remoteCertificateId: 'R' }, [
    { type: 'certificate', id: 'R', fingerprintAlgorithm: 'sha-384' },
  ]);
  expect(fromStats.extra.remote_certificate_algorithm).toBe('sha-384');
});
