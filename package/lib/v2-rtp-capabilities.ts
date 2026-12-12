/**
 * JS/native #903 `sdk_created.extra.rtp_capabilities`: the platform's RTP sender/receiver
 * capabilities (RTCRtpSender/RTCRtpReceiver.getCapabilities) per kind and direction, as
 * {codecs[] {mime_type, clock_rate, channels?, sdp_fmtp_line?}, header_extensions[] (uris)}.
 * A direction the platform cannot report is absent; never throws.
 */
import type { V2JsonObject } from './v2-host-events';

type Capabilities = { codecs?: Array<Record<string, unknown>>; headerExtensions?: Array<{ uri?: unknown }> } | null | undefined;
type CapabilityReader = { getCapabilities?: (kind: 'audio' | 'video') => Capabilities };

const MAX_CODECS = 32;
const MAX_HEADER_EXTENSIONS = 32;

function mapCapabilities(capabilities: Capabilities): V2JsonObject | undefined {
  if (!capabilities || !Array.isArray(capabilities.codecs)) return undefined;
  const codecs = capabilities.codecs.slice(0, MAX_CODECS).flatMap((codec) => {
    const mimeType = codec?.mimeType, clockRate = codec?.clockRate;
    if (typeof mimeType !== 'string' || typeof clockRate !== 'number') return [];
    return [<V2JsonObject>{
      mime_type: mimeType,
      clock_rate: clockRate,
      ...(typeof codec.channels === 'number' && { channels: codec.channels }),
      ...(typeof codec.sdpFmtpLine === 'string' && codec.sdpFmtpLine.length > 0 && { sdp_fmtp_line: codec.sdpFmtpLine }),
    }];
  });
  const headerExtensions = (Array.isArray(capabilities.headerExtensions) ? capabilities.headerExtensions : [])
    .map((extension) => extension?.uri)
    .filter((uri): uri is string => typeof uri === 'string' && uri.length > 0)
    .slice(0, MAX_HEADER_EXTENSIONS);
  return { codecs, header_extensions: headerExtensions };
}

export function v2RtpCapabilities(
  sender?: CapabilityReader, receiver?: CapabilityReader
): V2JsonObject | undefined {
  try {
    if (!sender || !receiver) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const webrtc = require('react-native-webrtc');
      sender = sender ?? webrtc.RTCRtpSender;
      receiver = receiver ?? webrtc.RTCRtpReceiver;
    }
  } catch {
    return undefined;
  }
  const result: V2JsonObject = {};
  for (const kind of ['audio', 'video'] as const) {
    for (const [direction, reader] of [['send', sender], ['receive', receiver]] as const) {
      try {
        const mapped = mapCapabilities(reader?.getCapabilities?.(kind));
        if (mapped) result[`${kind}_${direction}`] = mapped;
      } catch { /* a closed or missing native module: absent */ }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
