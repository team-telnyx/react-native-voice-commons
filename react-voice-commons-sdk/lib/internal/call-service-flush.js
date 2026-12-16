'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
exports.callServiceFlushController = exports.CallServiceFlushController = void 0;
const react_native_1 = require('react-native');
const call_report_v2_1 = require('./call-report-v2');
const voice_pn_bridge_1 = require('./voice-pn-bridge');
const defaultCallServiceFlushDeps = () => ({
  deferCallServiceStopForFlush: (callId) =>
    voice_pn_bridge_1.VoicePnBridge.deferCallServiceStopForFlush(callId ?? undefined),
  signalCallServiceFlushDone: () => voice_pn_bridge_1.VoicePnBridge.signalCallServiceFlushDone(),
  endCall: (callId) => voice_pn_bridge_1.VoicePnBridge.endCall(callId ?? undefined),
  settle: (ms) => (0, call_report_v2_1.v2FlushDelay)(ms),
  flush: (timeoutMs, telemetry) =>
    telemetry ? telemetry.awaitCallReportV2Flush({ timeoutMs }) : Promise.resolve(true),
});
/** One in-flight deferred stop wait; cancellable so a new call keeps the service. */
class DeferredStopWait {
  constructor() {
    this.cancelled = false;
    this.resolvers = [];
    /** Resolves when `cancel()` runs; never rejects. */
    this.cancelledEarly = new Promise((resolve) => {
      this.resolvers.push(resolve);
    });
  }
  cancel() {
    this.cancelled = true;
    this.resolvers.forEach((resolve) => resolve());
    this.resolvers = [];
  }
}
class CallServiceFlushController {
  constructor(deps = defaultCallServiceFlushDeps()) {
    this.pending = null;
    this.chain = null;
    this.deps = deps;
  }
  /** Whether a deferred stop is currently waiting for its flush. */
  get isWaitingForFlush() {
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
  async endCall(callId, telemetry) {
    if (react_native_1.Platform.OS !== 'android') return false;
    let deferred;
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
  keepServiceForNewCall() {
    const pending = this.pending;
    if (!pending) return;
    pending.cancel();
    this.pending = null;
    this.chain = null;
  }
  async runFlushChain(pending, telemetry) {
    try {
      await Promise.race([
        this.deps.settle(call_report_v2_1.CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS),
        pending.cancelledEarly,
      ]);
      if (pending.cancelled) return;
      try {
        await this.deps.flush(
          call_report_v2_1.CALL_REPORT_V2_FGS_FLUSH_MAX_MS -
            call_report_v2_1.CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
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
exports.CallServiceFlushController = CallServiceFlushController;
/** Shared instance used by the production call sites. */
exports.callServiceFlushController = new CallServiceFlushController();
