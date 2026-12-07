import log from 'loglevel';
import type { StatsInterval } from './call-report-models';
import { calculateMOS } from './quality-metrics';

/** Structured SDK warnings mirror the JS SDK warning registry (VSDK-397). */
export enum SdkWarningCode {
  HIGH_RTT = 31001,
  HIGH_JITTER = 31002,
  HIGH_PACKET_LOSS = 31003,
  LOW_MOS = 31004,
  LOW_LOCAL_AUDIO = 31005,
  LOW_INBOUND_AUDIO = 31006,
  LOW_BYTES_RECEIVED = 32001,
  LOW_BYTES_SENT = 32002,
  ICE_CONNECTIVITY_LOST = 33001,
  PEER_CONNECTION_FAILED = 33004,
  ICE_CANDIDATE_PAIR_CHANGED = 33008,
}

const WARNING_NAMES: Record<SdkWarningCode, string> = {
  [SdkWarningCode.HIGH_RTT]: 'HIGH_RTT',
  [SdkWarningCode.HIGH_JITTER]: 'HIGH_JITTER',
  [SdkWarningCode.HIGH_PACKET_LOSS]: 'HIGH_PACKET_LOSS',
  [SdkWarningCode.LOW_MOS]: 'LOW_MOS',
  [SdkWarningCode.LOW_LOCAL_AUDIO]: 'LOW_LOCAL_AUDIO',
  [SdkWarningCode.LOW_INBOUND_AUDIO]: 'LOW_INBOUND_AUDIO',
  [SdkWarningCode.LOW_BYTES_RECEIVED]: 'LOW_BYTES_RECEIVED',
  [SdkWarningCode.LOW_BYTES_SENT]: 'LOW_BYTES_SENT',
  [SdkWarningCode.ICE_CONNECTIVITY_LOST]: 'ICE_CONNECTIVITY_LOST',
  [SdkWarningCode.PEER_CONNECTION_FAILED]: 'PEER_CONNECTION_FAILED',
  [SdkWarningCode.ICE_CANDIDATE_PAIR_CHANGED]: 'ICE_CANDIDATE_PAIR_CHANGED',
};

/** One measured quality warning observation, mirroring the Flutter monitor. */
export interface TelnyxQualityWarning {
  code: SdkWarningCode;
  name: string;
  message: string;
  callId: string;
  metric?: string;
  value?: number;
  threshold?: number;
}

const RTT_THRESHOLD_S = 0.4;
const JITTER_THRESHOLD_MS = 30.0;
const PACKET_LOSS_THRESHOLD = 0.01;
const MOS_THRESHOLD = 3.5;
const AUDIO_LEVEL_THRESHOLD = 0.001;
const CONSECUTIVE_BREACHES_REQUIRED = 3;
const POST_CONFIRM_SILENCE_INTERVALS = 6;
const THROTTLE_INTERVAL_COUNT = 3;

/**
 * Port of the validated Flutter QualityWarningMonitor: per-interval WebRTC
 * stats are compared against quality thresholds and sustained breaches emit
 * structured warnings with the measured metric/value/threshold so V2
 * `call_warning` carries them like the JS CallReportCollector.
 */
export class QualityWarningMonitor {
  private readonly callId: string;
  private onWarning: (warning: TelnyxQualityWarning) => void;

  private lowMosBreaches = 0;
  private highRttBreaches = 0;
  private highJitterBreaches = 0;
  private highPacketLossBreaches = 0;
  private lowLocalAudioBreaches = 0;
  private postConfirmSilenceCount = 0;
  private lowBytesReceivedBreaches = 0;
  private lowBytesSentBreaches = 0;
  private audioConfirmed = false;
  private inboundAudioConfirmed = false;
  private postConfirmInboundSilenceCount = 0;
  private lastIceCandidatePairId: string | undefined;

  private prevPacketsReceived: number | null = null;
  private prevPacketsLost: number | null = null;
  private prevBytesReceived: number | null = null;
  private prevBytesSent: number | null = null;
  private readonly intervalsSinceEmission = new Map<SdkWarningCode, number>();

  constructor(callId: string, onWarning: (warning: TelnyxQualityWarning) => void) {
    this.callId = callId;
    this.onWarning = onWarning;
  }

  checkStats(stats: StatsInterval): void {
    const rtt = stats.connection?.roundTripTimeAvg ?? null;
    const jitter = stats.audio.inbound?.jitterAvg ?? null;
    const packetsReceived = stats.audio.inbound?.packetsReceived ?? null;
    const packetsLost = stats.audio.inbound?.packetsLost ?? null;

    if (rtt != null && jitter != null && packetsReceived != null && packetsLost != null) {
      // Mirror the Flutter monitor: the first interval has no previous counter,
      // so its loss ratio is 0; later intervals use per-interval deltas so all
      // three MOS inputs describe the same time window.
      const mosLoss = this.perIntervalLossRatio(packetsReceived, packetsLost) ?? 0;
      const mosDeltaReceived = this.prevPacketsReceived == null ? 1 : this.delta(packetsReceived, this.prevPacketsReceived);
      const mosDeltaLost = this.prevPacketsLost == null ? 0 : this.delta(packetsLost, this.prevPacketsLost);
      const mos = calculateMOS(jitter, rtt * 1000, mosDeltaReceived, mosDeltaLost);
      if (Number.isFinite(mos) && mos < MOS_THRESHOLD) {
        this.lowMosBreaches++;
        if (this.lowMosBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
          this.emit(SdkWarningCode.LOW_MOS, 'mos', mos, MOS_THRESHOLD);
        }
      } else {
        this.lowMosBreaches = 0;
      }
    }

    if (rtt != null && rtt > RTT_THRESHOLD_S) {
      this.highRttBreaches++;
      if (this.highRttBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
        this.emit(SdkWarningCode.HIGH_RTT, 'rtt_s', rtt, RTT_THRESHOLD_S);
      }
    } else {
      this.highRttBreaches = 0;
    }

    if (jitter != null && jitter > JITTER_THRESHOLD_MS) {
      this.highJitterBreaches++;
      if (this.highJitterBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
        this.emit(SdkWarningCode.HIGH_JITTER, 'jitter_ms', jitter, JITTER_THRESHOLD_MS);
      }
    } else {
      this.highJitterBreaches = 0;
    }

    if (packetsReceived != null && packetsLost != null) {
      if (this.prevPacketsReceived != null && this.prevPacketsLost != null) {
        const lossRatio = this.perIntervalLossRatio(packetsReceived, packetsLost);
        if (lossRatio != null && lossRatio > PACKET_LOSS_THRESHOLD) {
          this.highPacketLossBreaches++;
          if (this.highPacketLossBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
            this.emit(SdkWarningCode.HIGH_PACKET_LOSS, 'packet_loss_ratio', lossRatio, PACKET_LOSS_THRESHOLD);
          }
        } else if (lossRatio != null) {
          this.highPacketLossBreaches = 0;
        }
      }
      this.prevPacketsReceived = packetsReceived;
      this.prevPacketsLost = packetsLost;
    }

    const outboundLevel = stats.audio.outbound?.audioLevelAvg ?? null;
    if (outboundLevel != null) {
      if (outboundLevel >= AUDIO_LEVEL_THRESHOLD) {
        this.audioConfirmed = true;
        this.postConfirmSilenceCount = 0;
        this.lowLocalAudioBreaches = 0;
      } else if (!this.audioConfirmed) {
        this.lowLocalAudioBreaches++;
        if (this.lowLocalAudioBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
          this.emit(SdkWarningCode.LOW_LOCAL_AUDIO, 'audio_level', outboundLevel, AUDIO_LEVEL_THRESHOLD);
        }
      } else {
        this.postConfirmSilenceCount++;
        if (this.postConfirmSilenceCount >= POST_CONFIRM_SILENCE_INTERVALS) {
          this.emit(SdkWarningCode.LOW_LOCAL_AUDIO, 'audio_level', outboundLevel, AUDIO_LEVEL_THRESHOLD);
        }
      }
    }

    const inboundLevel = stats.audio.inbound?.audioLevelAvg ?? null;
    if (inboundLevel != null) {
      if (inboundLevel >= AUDIO_LEVEL_THRESHOLD) {
        this.inboundAudioConfirmed = true;
        this.postConfirmInboundSilenceCount = 0;
      } else if (this.inboundAudioConfirmed) {
        this.postConfirmInboundSilenceCount++;
        if (this.postConfirmInboundSilenceCount >= POST_CONFIRM_SILENCE_INTERVALS) {
          this.emit(SdkWarningCode.LOW_INBOUND_AUDIO, 'audio_level', inboundLevel, AUDIO_LEVEL_THRESHOLD);
        }
      }
    }

    const bytesReceived = stats.connection?.bytesReceived ?? null;
    if (bytesReceived != null) {
      if (this.prevBytesReceived != null) {
        if (bytesReceived - this.prevBytesReceived === 0) {
          this.lowBytesReceivedBreaches++;
          if (this.lowBytesReceivedBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
            this.emit(SdkWarningCode.LOW_BYTES_RECEIVED, 'bytes_received_delta', 0, 0);
          }
        } else {
          this.lowBytesReceivedBreaches = 0;
        }
      }
      this.prevBytesReceived = bytesReceived;
    }

    const bytesSent = stats.connection?.bytesSent ?? null;
    if (bytesSent != null) {
      if (this.prevBytesSent != null) {
        if (bytesSent - this.prevBytesSent === 0) {
          this.lowBytesSentBreaches++;
          if (this.lowBytesSentBreaches >= CONSECUTIVE_BREACHES_REQUIRED) {
            this.emit(SdkWarningCode.LOW_BYTES_SENT, 'bytes_sent_delta', 0, 0);
          }
        } else {
          this.lowBytesSentBreaches = 0;
        }
      }
      this.prevBytesSent = bytesSent;
    }

    const pairId = stats.ice?.id;
    if (pairId != null) {
      if (this.lastIceCandidatePairId != null && pairId !== this.lastIceCandidatePairId) {
        this.emit(SdkWarningCode.ICE_CANDIDATE_PAIR_CHANGED);
      }
      this.lastIceCandidatePairId = pairId;
    }

    for (const code of Array.from(this.intervalsSinceEmission.keys())) {
      this.intervalsSinceEmission.set(code, this.intervalsSinceEmission.get(code)! + 1);
    }
  }

  /** Structured warning for lost ICE connectivity, matching the Flutter monitor. */
  onIceConnectionStateChanged(state: string): void {
    if (state === 'disconnected') {
      this.emit(SdkWarningCode.ICE_CONNECTIVITY_LOST);
    }
  }

  /** Structured warning for a failed peer connection, matching the Flutter monitor. */
  onPeerConnectionStateChanged(state: string): void {
    if (state === 'failed') {
      this.emit(SdkWarningCode.PEER_CONNECTION_FAILED);
    }
  }

  close(): void {
    this.onWarning = () => undefined;
  }

  private perIntervalLossRatio(packetsReceived: number, packetsLost: number): number | null {
    if (this.prevPacketsReceived == null || this.prevPacketsLost == null) return null;
    const totalDelta = (packetsReceived - this.prevPacketsReceived) + (packetsLost - this.prevPacketsLost);
    if (totalDelta <= 0) return null;
    return (packetsLost - this.prevPacketsLost) / totalDelta;
  }

  private delta(current: number, previous: number | null): number {
    if (previous == null) return 0;
    return Math.max(0, current - previous);
  }

  private emit(code: SdkWarningCode, metric?: string, value?: number, threshold?: number): void {
    const since = this.intervalsSinceEmission.get(code);
    if (since != null && since < THROTTLE_INTERVAL_COUNT) return;
    this.intervalsSinceEmission.set(code, 0);
    const name = WARNING_NAMES[code];
    const context = metric ? `${metric}=${value}(threshold ${threshold})` : undefined;
    try {
      this.onWarning({
        code,
        name,
        message: context ? `${name}: ${context}` : name,
        callId: this.callId,
        ...(metric != null ? { metric } : {}),
        ...(value != null ? { value } : {}),
        ...(threshold != null ? { threshold } : {}),
      });
    } catch (error) {
      log.warn('[QualityWarningMonitor] warning listener failed:', error);
    }
  }
}
