import { Platform } from 'react-native';
import type { CallReportV2Telemetry } from './call-report-v2';
import {
  CALL_REPORT_V2_FGS_FLUSH_MAX_MS,
  CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
  v2FlushDelay,
} from './call-report-v2';
import { VoicePnBridge } from './voice-pn-bridge';

/**
 * Call Report V2 (t057): keeps the Android call foreground service alive until the
 * final Call Report V2 records are flushed.
 *
 * On Android 15+ a background app loses network ~5 s after leaving the foreground
 * unless a foreground service is running. When a call ends in the background,
 * stopping the call foreground service immediately would queue the final records
 * (`call_ended`, last metric seconds, call summary) until the next push or
 * foreground. The stop is therefore deferred: the native side replaces the
 * ongoing-call notification with a silent "call ended" one immediately (hang-up UX
 * unchanged) and keeps the service foregrounded for a bounded flush window.
 *
 * The JS layer owns the wait: it settles so the terminal records enqueue (the peer's
 * final stats capture runs within 250 ms of the hang-up), flushes (bounded), and then
 * signals the native stop. The native safety stop fires at the same hard cap, so the
 * service stops even when JS is suspended. The transport has no per-frame acks, so
 * the flush is a handoff plus linger, never a server acknowledgement.
 */

/** Native, timing and flush operations the deferred stop needs; injectable for tests. */
export interface CallServiceFlushDeps {
  /** Native: arm the deferred stop. Resolves true when the service runs. */
  deferCallServiceStopForFlush(callId: string | null): Promise<boolean>;
  /** Native: the flush finished; stop the service unless it was superseded. */
  signalCallServiceFlushDone(): Promise<boolean>;
  /** Native: legacy immediate stop, used when no service runs. */
  endCall(callId: string | null): Promise<boolean>;
  /** Settle window before the flush (terminal records enqueue; peer stats ≤ 250 ms). */
  settle(ms: number): Promise<void>;
  /** The bounded Call Report V2 flush for the given telemetry, when one exists. */
  flush(timeoutMs: number, telemetry?: CallReportV2Telemetry): Promise<boolean>;
}

const defaultCallServiceFlushDeps = (): CallServiceFlushDeps => ({
  deferCallServiceStopForFlush: (callId) =>
    VoicePnBridge.deferCallServiceStopForFlush(callId ?? undefined),
  signalCallServiceFlushDone: () => VoicePnBridge.signalCallServiceFlushDone(),
  endCall: (callId) => VoicePnBridge.endCall(callId ?? undefined),
  settle: (ms) => v2FlushDelay(ms),
  flush: (timeoutMs, telemetry) =>
    telemetry ? telemetry.awaitCallReportV2Flush({ timeoutMs }) : Promise.resolve(true),
});

/** One in-flight deferred stop wait; cancellable so a new call keeps the service. */
class DeferredStopWait {
  cancelled = false;
  private resolvers: Array<() => void> = [];

  /** Resolves when `cancel()` runs; never rejects. */
  readonly cancelledEarly: Promise<void> = new Promise<void>((resolve) => {
    this.resolvers.push(resolve);
  });

  cancel(): void {
    this.cancelled = true;
    this.resolvers.forEach((resolve) => resolve());
    this.resolvers = [];
  }
}

export class CallServiceFlushController {
  private readonly deps: CallServiceFlushDeps;
  private pending: DeferredStopWait | null = null;
  private chain: Promise<void> | null = null;

  constructor(deps: CallServiceFlushDeps = defaultCallServiceFlushDeps()) {
    this.deps = deps;
  }

  /** Whether a deferred stop is currently waiting for its flush. */
  get isWaitingForFlush(): boolean {
    return this.pending !== null && !this.pending.cancelled;
  }

  /**
   * Ends the Android call foreground service after a call ends: the stop is deferred
   * until the Call Report V2 flush finishes (bounded by the same cap as Android), and
   * the legacy immediate stop runs when no foreground service exists so foreground
   * behaviour is unchanged. Resolves once the stop is armed; the flush continues in
   * the background so hang-up is never delayed.
   *
   * Guards: repeated stop requests coalesce into one wait and one signal; a new call
   * during the wait (see `keepServiceForNewCall`) skips the flush and keeps the
   * service.
   */
  async endCall(callId: string | undefined, telemetry?: CallReportV2Telemetry): Promise<boolean> {
    if (Platform.OS !== 'android') return false;
    let deferred: boolean;
    try {
      deferred = await this.deps.deferCallServiceStopForFlush(callId ?? null);
    } catch (error) {
      console.error('CallServiceFlush: Error deferring the call service stop', error);
      deferred = false;
    }
    if (!deferred) {
      // No foreground service runs (or the bridge is unavailable): keep the legacy
      // immediate cleanup exactly as before.
      try {
        await this.deps.endCall(callId ?? null);
      } catch (error) {
        console.error('CallServiceFlush: Error ending call', error);
      }
      return false;
    }
    if (this.chain) return true;
    const pending = new DeferredStopWait();
    this.pending = pending;
    this.chain = this.runFlushChain(pending, telemetry).finally(() => {
      if (this.pending === pending) this.pending = null;
      this.chain = null;
    });
    return true;
  }

  /**
   * A new call became active on this Android device: the service must stay up, so
   * supersede the pending flush chain now (it stops without signalling). The native
   * side supersedes its own pending wait when the service starts.
   */
  keepServiceForNewCall(): void {
    const pending = this.pending;
    if (!pending) return;
    pending.cancel();
    this.pending = null;
    this.chain = null;
  }

  private async runFlushChain(
    pending: DeferredStopWait,
    telemetry?: CallReportV2Telemetry
  ): Promise<void> {
    try {
      await Promise.race([
        this.deps.settle(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS),
        pending.cancelledEarly,
      ]);
      if (pending.cancelled) return;
      try {
        await this.deps.flush(
          CALL_REPORT_V2_FGS_FLUSH_MAX_MS - CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
          telemetry
        );
      } catch (error) {
        console.error(
          'CallServiceFlush: Call Report V2 flush before call service stop failed',
          error
        );
      }
      if (pending.cancelled) return;
      await this.deps.signalCallServiceFlushDone();
    } catch (error) {
      console.error('CallServiceFlush: Deferred call service stop failed', error);
    }
  }
}

/** Shared instance used by the production call sites. */
export const callServiceFlushController = new CallServiceFlushController();
