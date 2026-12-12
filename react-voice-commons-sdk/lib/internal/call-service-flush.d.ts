import type { CallReportV2Telemetry } from './call-report-v2';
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
export declare class CallServiceFlushController {
  private readonly deps;
  private pending;
  private chain;
  constructor(deps?: CallServiceFlushDeps);
  /** Whether a deferred stop is currently waiting for its flush. */
  get isWaitingForFlush(): boolean;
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
  endCall(callId: string | undefined, telemetry?: CallReportV2Telemetry): Promise<boolean>;
  /**
   * A new call became active on this Android device: the service must stay up, so
   * supersede the pending flush chain now (it stops without signalling). The native
   * side supersedes its own pending wait when the service starts.
   */
  keepServiceForNewCall(): void;
  private runFlushChain;
}
/** Shared instance used by the production call sites. */
export declare const callServiceFlushController: CallServiceFlushController;
