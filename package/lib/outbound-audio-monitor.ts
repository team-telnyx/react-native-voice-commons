export type AudioPacketCounts = { sent: number; received: number };

/** Emitted as `telnyx.call.outboundAudioStalled` when the microphone stops sending audio. */
export type OutboundAudioStall = {
  /** 1 for the first stall reported in this active period. */
  attempt: number;
  packetsSent: number;
  packetsReceived: number;
};

export interface OutboundAudioMonitorOptions {
  readPacketCounts: () => Promise<AudioPacketCounts | null>;
  /** True while outbound silence is expected, e.g. when the microphone is muted. */
  isMuted: () => boolean;
  onStall: (stall: OutboundAudioStall) => void;
  onGiveUp?: (counts: AudioPacketCounts) => void;
  intervalMs?: number;
  stalledIntervalsBeforeReport?: number;
  minInboundPacketsPerInterval?: number;
  maxReports?: number;
}

export const OUTBOUND_AUDIO_CHECK_INTERVAL_MS = 1000;

/**
 * Detects an active call whose remote audio keeps arriving while no local audio is sent: the
 * network is fine but the microphone produces no RTP. It reports each stall so the platform layer
 * can restart audio capture, then measures again from that point.
 */
export class OutboundAudioMonitor {
  private readonly intervalMs: number;
  private readonly stalledIntervalsBeforeReport: number;
  private readonly minInboundPacketsPerInterval: number;
  private readonly maxReports: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private previous: AudioPacketCounts | null = null;
  private stalledIntervals = 0;
  private reports = 0;
  private running = false;
  private generation = 0;

  constructor(private readonly options: OutboundAudioMonitorOptions) {
    this.intervalMs = options.intervalMs ?? OUTBOUND_AUDIO_CHECK_INTERVAL_MS;
    this.stalledIntervalsBeforeReport = options.stalledIntervalsBeforeReport ?? 1;
    this.minInboundPacketsPerInterval = options.minInboundPacketsPerInterval ?? 20;
    this.maxReports = options.maxReports ?? 3;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.generation += 1;
    this.previous = null;
    this.stalledIntervals = 0;
    this.reports = 0;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    this.generation += 1;
    this.previous = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    this.timer = setTimeout(() => void this.check(), this.intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private async check(): Promise<void> {
    this.timer = null;
    if (!this.running) {
      return;
    }

    // A read can outlive stop() and start(); its result belongs to the old active period.
    const generation = this.generation;
    let counts: AudioPacketCounts | null = null;
    try {
      counts = await this.options.readPacketCounts();
    } catch {
      counts = null;
    }

    if (counts && generation === this.generation) {
      this.evaluate(counts);
    }
    if (generation === this.generation) {
      this.schedule();
    }
  }

  private evaluate(counts: AudioPacketCounts): void {
    const previous = this.previous;
    this.previous = counts;
    if (!previous || this.options.isMuted()) {
      this.stalledIntervals = 0;
      return;
    }

    const sent = counts.sent - previous.sent;
    const received = counts.received - previous.received;
    if (sent > 0 || received < this.minInboundPacketsPerInterval) {
      this.stalledIntervals = 0;
      return;
    }

    this.stalledIntervals += 1;
    if (this.stalledIntervals < this.stalledIntervalsBeforeReport) {
      return;
    }
    this.stalledIntervals = 0;

    if (this.reports >= this.maxReports) {
      if (this.reports === this.maxReports) {
        this.reports += 1;
        this.options.onGiveUp?.(counts);
      }
      return;
    }

    this.reports += 1;
    // Measure the next interval from this report, giving the platform time to recover.
    this.previous = null;
    this.options.onStall({
      attempt: this.reports,
      packetsSent: counts.sent,
      packetsReceived: counts.received,
    });
  }
}

/** Cumulative audio RTP packet counts from a peer connection's stats, or null if unavailable. */
export async function readAudioPacketCounts(
  peerConnection: { getStats?: () => Promise<any> } | null | undefined
): Promise<AudioPacketCounts | null> {
  if (!peerConnection || typeof peerConnection.getStats !== 'function') {
    return null;
  }

  const stats = await peerConnection.getStats();
  let sent = 0;
  let received: number | null = null;
  stats.forEach((report: any) => {
    if (report?.kind !== 'audio') {
      return;
    }
    if (report.type === 'outbound-rtp') {
      sent += report.packetsSent ?? 0;
    } else if (report.type === 'inbound-rtp') {
      received = (received ?? 0) + (report.packetsReceived ?? 0);
    }
  });

  // WebRTC may omit outbound-rtp until the first packet is sent, so missing means zero sent.
  return received === null ? null : { sent, received };
}
