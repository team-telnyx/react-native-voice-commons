/** A WebRTC observation can fail if the peer or track closes during sampling. */
export function v2Read<T>(observe: () => T): T | undefined {
  try {
    return observe();
  } catch {
    return undefined;
  }
}

export function v2Defined<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value != null)
  ) as Partial<T>;
}

export function v2AudioTransceiver(pc: { getTransceivers?: () => any[] } | undefined) {
  return v2Read(() =>
    pc
      ?.getTransceivers?.()
      .find(
        (transceiver) =>
          transceiver.sender?.track?.kind === 'audio' ||
          transceiver.receiver?.track?.kind === 'audio'
      )
  );
}

function v2RtpParameters(endpoint: { getParameters?: () => any } | undefined) {
  const parameters = v2Read(() => endpoint?.getParameters?.());
  if (!parameters) return undefined;
  const fields = v2Defined({
    codecs: parameters.codecs?.map((codec: any) =>
      v2Defined({
        mime_type: codec.mimeType,
        clock_rate: codec.clockRate,
        channels: codec.channels,
        payload_type: codec.payloadType,
        sdp_fmtp_line: codec.sdpFmtpLine,
      })
    ),
    encodings: parameters.encodings?.map((encoding: any) =>
      v2Defined({
        active: encoding.active,
        priority: encoding.priority,
        network_priority: encoding.networkPriority,
        max_bitrate: encoding.maxBitrate,
      })
    ),
    header_extensions: parameters.headerExtensions
      ?.map((extension: any) => extension.uri)
      .filter((uri: unknown) => typeof uri === 'string'),
    rtcp_reduced_size: parameters.rtcp?.reducedSize,
  });
  return Object.keys(fields).length ? fields : undefined;
}

export function v2CodecDetails(transceiver: any, inbound: any, outbound: any) {
  const extra = v2Defined({
    mid: transceiver?.mid,
    ssrc_in: inbound?.ssrc,
    ssrc_out: outbound?.ssrc,
    send_parameters: v2RtpParameters(transceiver?.sender),
    receive_parameters: v2RtpParameters(transceiver?.receiver),
  });
  return v2Defined({
    target_bitrate_bps: outbound?.targetBitrate,
    extra: Object.keys(extra).length ? extra : undefined,
  });
}

const iceStates = ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed'];
const dtlsStates = ['new', 'connecting', 'connected', 'closed', 'failed'];
const connectionStates = [...dtlsStates, 'disconnected'];

function v2String(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function v2PeerState(pc: any, transport: any, rows: any[]) {
  const validState = (value: unknown, states: string[]) =>
    typeof value === 'string' && states.includes(value) ? value : undefined;
  const certificateAlgorithm = (id: unknown) =>
    typeof id === 'string'
      ? v2String(
          rows.find((row) => row.type === 'certificate' && row.id === id)?.fingerprintAlgorithm
        )
      : undefined;
  const extra = v2Defined({
    dtls_cipher: v2String(transport?.dtlsCipher),
    dtls_role: v2String(transport?.dtlsRole),
    ice_role: v2String(transport?.iceRole),
    ice_gathering_state: v2Read(() => v2String(pc.iceGatheringState)),
    signaling_state: v2Read(() => v2String(pc.signalingState)),
    local_certificate_algorithm: certificateAlgorithm(transport?.localCertificateId),
    remote_certificate_algorithm:
      certificateAlgorithm(transport?.remoteCertificateId) ??
      // Native #903: react-native-webrtc's Android stats carry no remote certificate row, so once
      // DTLS has connected the remote SDP's a=fingerprint algorithm (the certificate DTLS verified).
      (transport?.dtlsState === 'connected'
        ? v2Read(() => v2RemoteFingerprintAlgorithm(pc.remoteDescription?.sdp))
        : undefined),
  });
  const fields = v2Defined({
    ice_state:
      validState(transport?.iceState, iceStates) ??
      v2Read(() => validState(pc.iceConnectionState, iceStates)),
    dtls_state: validState(transport?.dtlsState ?? transport?.dtls_state, dtlsStates),
    dtls_version: v2String(transport?.tlsVersion),
    srtp_cipher: v2String(transport?.srtpCipher),
    peer_connection_state: v2Read(() => validState(pc.connectionState, connectionStates)),
    extra: Object.keys(extra).length ? extra : undefined,
  });
  return Object.keys(fields).length ? fields : undefined;
}

/** The remote SDP's first a=fingerprint hash algorithm (e.g. sha-256), lower-cased. */
export function v2RemoteFingerprintAlgorithm(sdp: unknown): string | undefined {
  if (typeof sdp !== 'string') return undefined;
  const match = /^a=fingerprint:(\S+)\s/m.exec(sdp);
  return match ? match[1].toLowerCase() : undefined;
}

export function v2PeerConfiguration(config: {
  bundlePolicy?: string;
  iceCandidatePoolSize?: number;
  iceServers?: ReadonlyArray<{ urls?: string | string[]; credential?: unknown }>;
  iceTransportPolicy?: string;
  rtcpMuxPolicy?: string;
  sdpSemantics?: string;
}) {
  const servers = config.iceServers?.flatMap((server) =>
    [server.urls]
      .flat()
      .filter((url): url is string => typeof url === 'string' && url.length > 0)
      .map((url) => ({
        url: url.replace(/^((?:stuns?|turns?):(?:\/\/)?)\S*?@/i, '$1'),
        has_credential: server.credential != null && server.credential !== '',
      }))
  );
  return v2Defined({
    bundle_policy: config.bundlePolicy,
    ice_candidate_pool_size: config.iceCandidatePoolSize,
    ice_server_count: servers?.length,
    ice_servers: servers,
    ice_transport_policy: config.iceTransportPolicy,
    rtcp_mux_policy: config.rtcpMuxPolicy,
    sdp_semantics: config.sdpSemantics,
  });
}

export function v2AudioDetails(transceiver: any, input: any) {
  const settings = v2Read(() => input?.getSettings?.());
  const boolean = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
  const number = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const inputSettings = v2Defined({
    auto_gain_control: boolean(settings?.autoGainControl),
    channel_count: number(settings?.channelCount),
    echo_cancellation: boolean(settings?.echoCancellation),
    noise_suppression: boolean(settings?.noiseSuppression),
    sample_rate: number(settings?.sampleRate),
  });
  const remoteTrack = v2Read(() => transceiver?.receiver?.track);
  const remote = v2Defined({
    enabled: v2Read(() => boolean(remoteTrack?.enabled)),
    ready_state: v2Read(() => v2String(remoteTrack?.readyState)),
  });
  const extra = v2Defined({
    input_ready_state: v2Read(() => v2String(input?.readyState)),
    requested_direction: v2Read(() => v2String(transceiver?.direction)),
    remote_track: Object.keys(remote).length ? remote : undefined,
  });
  return v2Defined({
    direction: v2Read(() => v2String(transceiver?.currentDirection)),
    input_settings: Object.keys(inputSettings).length ? inputSettings : undefined,
    extra: Object.keys(extra).length ? extra : undefined,
  });
}

const pairCounterFields = [
  'requestsSent',
  'responsesReceived',
  'requestsReceived',
  'responsesSent',
  'consentRequestsSent',
  'bytesSent',
  'bytesReceived',
  'packetsSent',
  'packetsReceived',
  'packetsDiscardedOnSend',
  'bytesDiscardedOnSend',
];

export function v2AddPairTotals(numbers: Record<string, number>, rows: any[]): void {
  for (const row of rows) {
    if (row.type !== 'candidate-pair') continue;
    for (const field of pairCounterFields) {
      const value = row[field];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const key = 'pairs.' + field;
      numbers[key] = (numbers[key] ?? 0) + value;
    }
  }
}
