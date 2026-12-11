/** A WebRTC observation can fail if the peer or track closes during sampling. */
export function v2Read<T>(observe: () => T): T | undefined {
  try {
    return observe();
  } catch {
    return undefined;
  }
}

export function v2Defined<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)) as Partial<T>;
}

export function v2AudioTransceiver(pc: { getTransceivers?: () => any[] } | undefined) {
  return v2Read(() => pc?.getTransceivers?.().find((transceiver) =>
    transceiver.sender?.track?.kind === 'audio' || transceiver.receiver?.track?.kind === 'audio'
  ));
}

function v2RtpParameters(endpoint: { getParameters?: () => any } | undefined) {
  const parameters = v2Read(() => endpoint?.getParameters?.());
  if (!parameters) return undefined;
  const fields = v2Defined({
    codecs: parameters.codecs?.map((codec: any) => v2Defined({
      mime_type: codec.mimeType,
      clock_rate: codec.clockRate,
      channels: codec.channels,
      payload_type: codec.payloadType,
      sdp_fmtp_line: codec.sdpFmtpLine,
    })),
    encodings: parameters.encodings?.map((encoding: any) => v2Defined({
      active: encoding.active,
      priority: encoding.priority,
      network_priority: encoding.networkPriority,
      max_bitrate: encoding.maxBitrate,
    })),
    header_extensions: parameters.headerExtensions?.map((extension: any) => extension.uri)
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
