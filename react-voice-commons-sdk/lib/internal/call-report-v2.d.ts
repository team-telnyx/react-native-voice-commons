import { CallReportV2Client } from '@telnyx/react-native-voice-sdk';
import type { V2PushContext } from '@telnyx/react-native-voice-sdk';
/** Exact hostname match for the DEV signaling server (no substring matching). */
export declare function isDevSignalingHost(host: string | null | undefined): boolean;
/**
 * Call Report V2 session + native push observations for the commons SDK.
 *
 * The shared KMP runtime owns schema, sequencing and transport; this module only
 * reports what the JS layer genuinely observes, carrying one `telnyx_telemetry_push_id`
 * (the contract's `push_id`) through every observation of one push delivery. A value the
 * code could not observe is never invented: unknown stays absent.
 */
export type V2Environment = 'production' | 'development';
export type V2LoginType = 'sip_credentials' | 'gencred' | 'token';
/** Pulls every durable pending push receipt from the native side, taking them. */
export type PendingPushReceiptsTaker = () => Promise<
  import('./voice-pn-bridge').PendingPushReceiptRecord[]
>;
/** Pulls every durable missed / answered-elsewhere call cleanup, taking them. */
export type PendingCallCleanupsTaker = () => Promise<
  import('./voice-pn-bridge').PendingCallCleanupRecord[]
>;
/** Resolves the recorded incoming push id for a call id, or null when unknown. */
export type IncomingPushIdResolver = (callId: string) => Promise<string | null>;
/** Resolves whether a call already produced a `call_started` in an earlier launch. */
export type CallStartedChecker = (callId: string) => Promise<boolean>;
/** Persists the durable per-call `call_started` marker in the native stores. */
export type CallStartedMarker = (callId: string) => void | Promise<unknown>;
/** Sources of the durable push correlation state native persists. */
export interface PushCorrelationSources {
  receiptsTaker?: PendingPushReceiptsTaker;
  cleanupsTaker?: PendingCallCleanupsTaker;
  incomingPushIdResolver?: IncomingPushIdResolver;
  callStartedChecker?: CallStartedChecker;
  callStartedMarker?: CallStartedMarker;
}
/**
 * Hard cap for awaiting a full Call Report V2 flush, mirroring Android's
 * `CALL_REPORT_V2_FLUSH_TIMEOUT_MS`.
 */
export declare const CALL_REPORT_V2_FLUSH_TIMEOUT_MS = 4000;
/**
 * Proxy-forwarding linger after the local queue is handed off, mirroring Android's
 * `CALL_REPORT_V2_DISCONNECTED_PUSH_LINGER_MS`.
 */
export declare const CALL_REPORT_V2_FLUSH_LINGER_MS = 2000;
/**
 * Hard cap for the deferred Android call foreground service stop (settle + flush),
 * mirroring Android's `CALL_REPORT_V2_FGS_FLUSH_MAX_MS`.
 */
export declare const CALL_REPORT_V2_FGS_FLUSH_MAX_MS = 4000;
/**
 * Settle window that lets the terminal records enqueue before the flush: the peer's
 * final stats capture runs within 250 ms of the hang-up, so the `call_ended`/summary
 * records exist by then, mirroring Android's `CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS`.
 */
export declare const CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS = 500;
/** Options for `awaitCallReportV2Flush`. */
export interface CallReportV2FlushOptions {
  /** Overall cap in milliseconds, clamped to `CALL_REPORT_V2_FLUSH_TIMEOUT_MS`. */
  timeoutMs?: number;
}
/** Resolves after `ms` milliseconds. */
export declare function v2FlushDelay(ms: number): Promise<void>;
/** Resolves with `false` when `promise` is still pending after `ms` milliseconds. */
export declare function v2FlushRacedTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutValue: T
): Promise<T>;
export interface CallReportV2SessionConfig {
  /** Explicit telemetry environment; only a non-default value wins over host derivation. */
  environment?: V2Environment;
  /** Signaling host the default environment is derived from. */
  signalingHost?: string;
  loginType: V2LoginType;
  sdkInstanceId: string;
}
/** One push delivery as the integration observed it at the OS callback. */
export interface PushDeliveryInput {
  metadata: Record<string, any> | null | undefined;
  source: 'fcm_callback' | 'os_callback';
  provider: 'fcm' | 'apns';
  channel: string;
  /** Genuine OS callback epoch milliseconds, when the platform recorded one. */
  callbackEpochMs?: number;
  /** Pre-derived correlation id from the push payload, when the platform supplied one. */
  pushId?: string;
  /** Explicit message kind when the payload itself declared it. */
  messageKind?: string;
  /** The app state at the genuine delivery callback, when the relay recorded one. */
  appState?: string;
}
/** Outcome of consuming a push payload at the SDK boundary. */
export type PushProcessingOutcome = 'accepted' | 'rejected' | 'ignored';
/** Compact identity usable as a push/attempt correlation id. */
export declare function newTelemetryId(): string;
/** RFC 4122 v4 UUID; the telemetry proxy rejects any other sdk_instance_id (invalid_sdk_instance_id). */
export declare function newSdkInstanceId(): string;
export declare function loadOrCreateSdkInstanceId(): Promise<string>;
export declare class CallReportV2Telemetry {
  private owner;
  private ownerConfig;
  /** Delivery correlation keyed by push id, bounded so bursts cannot grow without limit. */
  private deliveries;
  private callIndex;
  /** Genuine push arrival epoch ms per push id, bounded like the delivery registry. */
  private pushArrivals;
  /** Call ids whose call_started this session already emitted or observed, bounded. */
  private startedCalls;
  /** The attach attempt awaiting its result; one at a time, like the runtime's leases. */
  private pendingAttachment;
  /** Capability statements are declared once per owner, not per push. */
  private notedCallNotificationConfigured;
  /** Durable push state the native side persists for cold-start replays. */
  private correlationSources;
  /** B3: a microphone denial observed before the owner existed, reported once it does. */
  private pendingMicrophoneDenial;
  /** Call ids whose declined-push report already ran in this runtime, bounded. */
  private declinedPushCalls;
  /** Declines observed before the owner existed, reported by the receipt replay. */
  private pendingDeclinedPushCalls;
  /** Bounds an id-keyed registry so bursts cannot grow without limit. */
  private rememberBounded;
  /**
   * B3: the Android RECORD_AUDIO gate refused the microphone, so the SDK never ran
   * getUserMedia. Reported like JS `media_permission` for a refused request:
   * microphone, granted false, NotAllowedError with the JS code 42001. No call
   * exists yet, so the answer is SDK-wide.
   */
  noteMicrophoneDenied(): Promise<void>;
  private reportMicrophoneDenied;
  /**
   * Reports a Decline tapped on the notification for a call the SDK never
   * attached to. The Android notification action resolves the decline natively
   * and clears the retained push flow before JS runs, so no JS call exists to
   * carry the record: the call closes with one inbound `call_started` (shared
   * with the missed-call replay, deduped by its durable marker) and one
   * terminal `call_ended` classified the way the SDK classifies a declined
   * pre-answer call — reason rejected, cause USER_BUSY/17, answered false. The
   * push correlation comes from the delivery registry when it knows the call;
   * otherwise it stays absent. Observed before the reporting owner exists,
   * the record waits for the session's receipt replay.
   */
  noteDeclinedPushCall(callId: string | undefined | null): Promise<void>;
  private reportDeclinedPushCall;
  /** Reports every decline observed before the owner existed, in receipt order. */
  private flushPendingDeclinedPushCalls;
  /** Installs the durable push correlation sources (native receipts). */
  setPushCorrelationSources(sources: PushCorrelationSources): void;
  /** Remembers a push's genuine OS-callback arrival time, bounded like the deliveries. */
  private rememberPushArrival;
  /** Remembers a call whose call_started was emitted or observed, bounded. */
  private rememberStartedCall;
  /**
   * Notes that a real call began under this call id (the package emitted its
   * `call_started` fact). Kept in memory for this launch and marked durably in
   * the native stores, so a later replay of a missed / answered-elsewhere
   * cleanup for the same call never emits a second `call_started`.
   */
  noteCallStarted(callId: string | undefined | null): Promise<void>;
  /**
   * The extra a cleanup delivery's observation carries: the correlated
   * incoming delivery's push id, merged into any existing extra. The key is
   * omitted when no mapping is known or when the observation already belongs
   * to the incoming delivery itself.
   */
  private extraForDelivery;
  /** Resolves the reporting owner, adopting the session tuple exactly once per session. */
  session(config: CallReportV2SessionConfig): Promise<CallReportV2Client | null>;
  current(): CallReportV2Client | null;
  /** Records a delivery with its own correlation id, one per push message. */
  rememberDelivery(input: PushDeliveryInput): V2PushDelivery;
  deliveryFor(pushId: string | undefined): V2PushDelivery | undefined;
  /** The delivery a call id was seen with. */
  deliveryForCallId(callId: string | undefined | null): V2PushDelivery | undefined;
  /** The delivery a push payload belongs to, by its call id or as the sole pending delivery. */
  deliveryForPayload(payload: Record<string, any> | null | undefined): V2PushDelivery | undefined;
  /** The push correlation for a call id that a delivery referenced. */
  contextForCallId(callId: string | undefined | null): V2PushContext | undefined;
  contextOf(delivery: V2PushDelivery): V2PushContext;
  contextFor(delivery: V2PushDelivery | undefined): V2PushContext | undefined;
  /** `push_notification.received` from a genuine OS delivery callback relay. */
  noteDelivered(input: PushDeliveryInput): Promise<void>;
  /**
   * Replays every durable pending push receipt the native side persisted while
   * JS was not running. Each delivery is reported exactly once, with its
   * original callback time, under the correlation id the native side minted —
   * so a live relay observation for the same delivery dedupes. The take is
   * withheld until a reporting owner exists: a taken receipt can never be
   * replayed again, and an unreported delivery must stay replayable.
   *
   * After the deliveries, every recorded call cleanup (a missed_call /
   * answered_elsewhere push that removed the incoming-call notification while
   * JS was not running) replays its call_notification removal record and
   * closes the call with one `call_ended` under the same call id.
   */
  replayPendingPushReceipts(): Promise<void>;
  /**
   * Replays every durable call cleanup the native side recorded: the
   * notification removal the missed_call / answered_elsewhere push performed,
   * and the call_ended that closes the call — exactly once, under the push id
   * and call id the native side persisted. The take is withheld until a
   * reporting owner exists, like the receipts.
   */
  private replayPendingCallCleanups;
  /**
   * Emits the inbound `call_started` and `call_state: new` for a call the SDK
   * never attached to (a missed / answered-elsewhere push-only call), so the
   * backend can derive direction — exactly once per call id, before the removal
   * and end records, with the push arrival time from the receipt as the
   * observation timestamps when it is known. A call that already produced
   * `call_started` — a real call in this or a previous launch, tracked by the
   * durable native marker — never gets a second one.
   */
  private beginMissedCallStart;
  /**
   * Closes a call the SDK never attached to (a missed or answered-elsewhere
   * call) with one terminal `call_ended` under its call id, classified the way
   * the JS SDK classifies a remote termination: the backend cancels an
   * unanswered call remotely (ORIGINATOR_CANCEL / sip 487), and an
   * answered-elsewhere end keeps that observation in the cause fields — the
   * shared contract has no dedicated answered-elsewhere end reason.
   */
  private endMissedCall;
  /** `push_notification.processing_started` when the SDK begins consuming a push payload. */
  noteProcessingStarted(payload: Record<string, any> | null | undefined): Promise<void>;
  /** `push_notification.processing_result` once the payload consumption resolves. */
  noteProcessingResult(
    payload: Record<string, any> | null | undefined,
    outcome: PushProcessingOutcome,
    reason?: string
  ): Promise<void>;
  /** `push_attachment.started` for the SDK attaching to the pushed call. */
  noteAttachmentStarted(
    payload: Record<string, any> | null | undefined
  ): Promise<string | undefined>;
  /** `push_attachment.result` when the attach attempt resolves; duration pairs on this clock. */
  noteAttachmentResult(
    payload: Record<string, any> | null | undefined,
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'superseded',
    reason?: string,
    errorCode?: string
  ): Promise<void>;
  /** Resolves the pending attach attempt by the call that actually arrived. */
  noteAttachmentResolved(
    callId: string | undefined | null,
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'superseded',
    reason?: string
  ): Promise<void>;
  /** `push_attachment.result(failed)` when the session connect fails while attaching. */
  noteAttachmentFailed(reason?: string, errorCode?: string): Promise<void>;
  private completeAttachment;
  /** Forwards a call notification observation, adding the push correlation when one applies. */
  noteCallNotification(observation: {
    stage:
      | 'configured'
      | 'presentation_requested'
      | 'presentation_result'
      | 'action'
      | 'removal_requested'
      | 'capabilities_changed';
    observationSource: string;
    surface?: string;
    uiOwner?: string;
    customUi?: boolean;
    action?: string;
    actionId?: string;
    outcome?: string;
    reason?: string;
    durationMs?: number;
    instrumentation?: Record<string, string>;
    callId?: string;
  }): Promise<void>;
  /** `call_action` at the SDK boundary with the request's genuine interaction source. */
  noteCallAction(observation: {
    action: 'answer' | 'decline' | 'end' | string;
    observationSource: string;
    interactionSource?: string;
    callId?: string;
  }): Promise<void>;
  /** `push_registration.token_available` when a usable push token was observed. */
  noteTokenAvailable(provider: 'fcm' | 'apns'): Promise<void>;
  /** `push_registration.configured` when the session carries a push configuration. */
  notePushRegistrationConfigured(provider: 'fcm' | 'apns'): Promise<void>;
  /**
   * `call_notification.configured`: the instrumentation coverage the commons
   * actually wires for the notification surfaces it owns. CallKit has no generic
   * dismissal callback, so dismissal stays unavailable on both platforms.
   */
  noteCallNotificationConfigured(_provider: 'fcm' | 'apns'): Promise<void>;
  /** `push_diagnostic.fcm_messages_deleted` when the OS reported deleted FCM messages. */
  noteFcmMessagesDeleted(): Promise<void>;
  /** Releases the reporting owner explicitly (session replacement), never on engine detach. */
  shutdown(): Promise<void>;
  /**
   * Waits at most `timeoutMs` (hard cap `CALL_REPORT_V2_FLUSH_TIMEOUT_MS`) for every
   * locally recorded Call Report V2 record to leave this JS runtime: pending reports
   * settle in the native bridge (records handed to the shared runtime), then a linger
   * lets the proxy forward the handed frames before the transport is closed or the
   * network is blocked again. The linger runs regardless of the drain outcome so
   * partially handed frames still get forwarded, mirroring Android's flush contract.
   *
   * This is a handoff plus linger, not an acknowledged flush: the shared reporting
   * runtime exposes no acknowledgement or in-flight count through this bridge, and
   * the transport-ws protocol has no per-frame acks, so a returned true means the
   * records left the local queues, never that the server received them.
   *
   * Returns promptly (true, nothing to wait for) when no reporting owner exists —
   * reporting is disabled, capture-only, or the session never started. Best effort
   * only; never intended to block a call's critical path: run it off the app UI
   * flow, e.g. before a call foreground service stops.
   */
  awaitCallReportV2Flush(options?: CallReportV2FlushOptions): Promise<boolean>;
}
interface V2PushDelivery {
  pushId: string;
  messageKind?: string;
  provider: string;
  channel: string;
  callId?: string;
  receivedAtIso?: string;
  delivered?: boolean;
  observedProcessingStarted?: boolean;
  attachmentAttemptId?: string;
}
export {};
