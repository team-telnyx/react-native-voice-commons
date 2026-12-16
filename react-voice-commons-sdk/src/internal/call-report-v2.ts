import { AppState, Platform } from 'react-native';
import { CallReportV2Client } from '@telnyx/react-native-voice-sdk';
import type { V2PushContext } from '@telnyx/react-native-voice-sdk';

/** Exact hostname match for the DEV signaling server (no substring matching). */
export function isDevSignalingHost(host: string | null | undefined): boolean {
  const address = (host ?? '').trim().toLowerCase();
  const authority = address.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] ?? '';
  const hostname = (authority.slice(authority.lastIndexOf('@') + 1).split(':')[0] ?? '').replace(
    /\.$/,
    ''
  );
  return hostname === 'rtcdev.telnyx.com';
}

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
export const CALL_REPORT_V2_FLUSH_TIMEOUT_MS = 4000;

/**
 * Proxy-forwarding linger after the local queue is handed off, mirroring Android's
 * `CALL_REPORT_V2_DISCONNECTED_PUSH_LINGER_MS`.
 */
export const CALL_REPORT_V2_FLUSH_LINGER_MS = 2000;

/**
 * Hard cap for the deferred Android call foreground service stop (settle + flush),
 * mirroring Android's `CALL_REPORT_V2_FGS_FLUSH_MAX_MS`.
 */
export const CALL_REPORT_V2_FGS_FLUSH_MAX_MS = 4000;

/**
 * Settle window that lets the terminal records enqueue before the flush: the peer's
 * final stats capture runs within 250 ms of the hang-up, so the `call_ended`/summary
 * records exist by then, mirroring Android's `CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS`.
 */
export const CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS = 500;

/** Options for `awaitCallReportV2Flush`. */
export interface CallReportV2FlushOptions {
  /** Overall cap in milliseconds, clamped to `CALL_REPORT_V2_FLUSH_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** Resolves after `ms` milliseconds. */
export function v2FlushDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Resolves with `false` when `promise` is still pending after `ms` milliseconds. */
export function v2FlushRacedTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutValue: T
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(timeoutValue), ms);
      // A settled racing promise must not keep the event loop alive on its own.
      (timer as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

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
export function newTelemetryId(): string {
  return `t${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** RFC 4122 v4 UUID; the telemetry proxy rejects any other sdk_instance_id (invalid_sdk_instance_id). */
export function newSdkInstanceId(): string {
  const bytes = new Uint8Array(16);
  const c = (globalThis as any).crypto;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const V2_SDK_INSTANCE_KEY = '@telnyx_v2_sdk_instance_id';

/**
 * Per-runtime telemetry identity for Call Report V2: minted once per JS
 * runtime and never persisted. The KMP runtime sequences facts per process, so
 * a per-install id would repeat the same (sdk_instance_id, sequence) pair
 * across launches; like native Android/iOS and Flutter, every runtime mints a
 * fresh UUID v4.
 */
let runtimeSdkInstanceId: string | null = null;
let staleInstanceKeyRemoved = false;

export async function loadOrCreateSdkInstanceId(): Promise<string> {
  if (!runtimeSdkInstanceId) runtimeSdkInstanceId = newSdkInstanceId();
  if (!staleInstanceKeyRemoved) {
    staleInstanceKeyRemoved = true;
    // The per-install key of earlier builds is stale: ids are never carried
    // across launches. Removal is best effort and never blocks reporting.
    try {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      await AsyncStorage.removeItem(V2_SDK_INSTANCE_KEY);
    } catch {
      // A missing AsyncStorage only leaves the stale key in place.
    }
  }
  return runtimeSdkInstanceId;
}

function callIdFromMetadata(metadata: Record<string, any> | null | undefined): string | undefined {
  const callId = metadata?.call_id;
  return typeof callId === 'string' && callId.length > 0 ? callId : undefined;
}

function messageKindFor(
  metadata: Record<string, any> | null | undefined
): PushDeliveryInput['messageKind'] | undefined {
  if (metadata?.call_id) return 'incoming_call';
  return undefined;
}

function pushIdFor(metadata: Record<string, any> | null | undefined): string {
  const supplied = metadata?.telnyx_telemetry_push_id ?? metadata?.telnyx_push_id;
  if (typeof supplied === 'string' && supplied.trim().length > 0) return supplied.trim();
  return newTelemetryId();
}

function currentAppState(): string | undefined {
  const state = AppState.currentState;
  if (state === 'active') return 'foreground';
  if (state === 'inactive' || state === 'background') return 'background';
  return undefined;
}

export class CallReportV2Telemetry {
  private owner: CallReportV2Client | null = null;
  private ownerConfig: CallReportV2SessionConfig | null = null;
  /** Delivery correlation keyed by push id, bounded so bursts cannot grow without limit. */
  private deliveries = new Map<string, { delivery: V2PushDelivery; processed: boolean }>();
  private callIndex = new Map<string, string>();
  /** Genuine push arrival epoch ms per push id, bounded like the delivery registry. */
  private pushArrivals = new Map<string, number>();
  /** Call ids whose call_started this session already emitted or observed, bounded. */
  private startedCalls = new Map<string, number>();
  /** The attach attempt awaiting its result; one at a time, like the runtime's leases. */
  private pendingAttachment: V2PushDelivery | null = null;
  /** Capability statements are declared once per owner, not per push. */
  private notedCallNotificationConfigured = false;
  /** Durable push state the native side persists for cold-start replays. */
  private correlationSources: PushCorrelationSources = {};
  /** B3: a microphone denial observed before the owner existed, reported once it does. */
  private pendingMicrophoneDenial: string | null = null;
  /** Call ids whose declined-push report already ran in this runtime, bounded. */
  private declinedPushCalls = new Map<string, number>();
  /** Declines observed before the owner existed, reported by the receipt replay. */
  private pendingDeclinedPushCalls: string[] = [];

  /** Bounds an id-keyed registry so bursts cannot grow without limit. */
  private rememberBounded(map: Map<string, number>, callId: string): void {
    if (map.has(callId)) return;
    if (map.size >= 64) map.delete(map.keys().next().value!);
    map.set(callId, Date.now());
  }

  /**
   * B3: the Android RECORD_AUDIO gate refused the microphone, so the SDK never ran
   * getUserMedia. Reported like JS `media_permission` for a refused request:
   * microphone, granted false, NotAllowedError with the JS code 42001. No call
   * exists yet, so the answer is SDK-wide.
   */
  async noteMicrophoneDenied(): Promise<void> {
    const timestamp = new Date().toISOString();
    if (!this.owner) {
      this.pendingMicrophoneDenial = timestamp;
      return;
    }
    await this.reportMicrophoneDenied(this.owner, timestamp);
  }

  private async reportMicrophoneDenied(owner: CallReportV2Client, timestamp: string) {
    try {
      await owner.reportMediaPermission({
        kind: 'microphone',
        granted: false,
        error: { name: 'NotAllowedError', message: 'Microphone permission denied', code: '42001' },
        timestamp,
      });
    } catch {
      // Reporting never affects the call flow.
    }
  }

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
  async noteDeclinedPushCall(callId: string | undefined | null): Promise<void> {
    if (!callId || this.declinedPushCalls.has(callId)) return;
    this.rememberBounded(this.declinedPushCalls, callId);
    const client = this.owner;
    if (!client) {
      if (!this.pendingDeclinedPushCalls.includes(callId)) {
        this.pendingDeclinedPushCalls.push(callId);
      }
      return;
    }
    await this.reportDeclinedPushCall(client, callId);
  }

  private async reportDeclinedPushCall(client: CallReportV2Client, callId: string): Promise<void> {
    const pushId = this.deliveryForCallId(callId)?.pushId;
    await this.beginMissedCallStart(callId, pushId);
    try {
      const callHandle = await client.beginCall(callId);
      await client.reportCallEndedWithCause({
        callHandle,
        reason: 'rejected',
        lastState: 'ringing',
        answered: false,
        durationMs: 0,
        cause: 'USER_BUSY',
        causeCode: 17,
      });
    } catch {
      // A missing native bridge or a rejected terminal fact degrades to no V2.
    }
  }

  /** Reports every decline observed before the owner existed, in receipt order. */
  private async flushPendingDeclinedPushCalls(): Promise<void> {
    const owner = this.owner;
    if (!owner) return;
    const pending = this.pendingDeclinedPushCalls;
    this.pendingDeclinedPushCalls = [];
    for (const callId of pending) {
      await this.reportDeclinedPushCall(owner, callId);
    }
  }

  /** Installs the durable push correlation sources (native receipts). */
  setPushCorrelationSources(sources: PushCorrelationSources): void {
    this.correlationSources = { ...this.correlationSources, ...sources };
  }

  /** Remembers a push's genuine OS-callback arrival time, bounded like the deliveries. */
  private rememberPushArrival(pushId: string, callbackEpochMs: number | undefined): void {
    if (typeof callbackEpochMs !== 'number') return;
    if (!this.pushArrivals.has(pushId) && this.pushArrivals.size >= 16) {
      this.pushArrivals.delete(this.pushArrivals.keys().next().value!);
    }
    this.pushArrivals.set(pushId, callbackEpochMs);
  }

  /** Remembers a call whose call_started was emitted or observed, bounded. */
  private rememberStartedCall(callId: string): void {
    if (!this.startedCalls.has(callId) && this.startedCalls.size >= 64) {
      this.startedCalls.delete(this.startedCalls.keys().next().value!);
    }
    this.startedCalls.set(callId, Date.now());
  }

  /**
   * Notes that a real call began under this call id (the package emitted its
   * `call_started` fact). Kept in memory for this launch and marked durably in
   * the native stores, so a later replay of a missed / answered-elsewhere
   * cleanup for the same call never emits a second `call_started`.
   */
  async noteCallStarted(callId: string | undefined | null): Promise<void> {
    if (!callId) return;
    this.rememberStartedCall(callId);
    try {
      await this.correlationSources.callStartedMarker?.(callId);
    } catch {
      // A failed native write only risks a later duplicate start record.
    }
  }

  /**
   * The extra a cleanup delivery's observation carries: the correlated
   * incoming delivery's push id, merged into any existing extra. The key is
   * omitted when no mapping is known or when the observation already belongs
   * to the incoming delivery itself.
   */
  private async extraForDelivery(
    delivery: V2PushDelivery | undefined,
    existing?: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    const kind = delivery?.messageKind;
    if (kind !== 'missed_call' && kind !== 'answered_elsewhere') return existing;
    const callId = delivery?.callId;
    const resolver = this.correlationSources.incomingPushIdResolver;
    if (!resolver || !callId) return existing;
    let incomingPushId: string | null = null;
    try {
      incomingPushId = await resolver(callId);
    } catch {
      return existing;
    }
    if (!incomingPushId || incomingPushId === delivery?.pushId) return existing;
    return { ...existing, incoming_push_id: incomingPushId };
  }

  /** Resolves the reporting owner, adopting the session tuple exactly once per session. */
  async session(config: CallReportV2SessionConfig): Promise<CallReportV2Client | null> {
    // Same derivation rule as the package facade (cf2c5ea): only a non-default
    // explicit environment wins, otherwise the signaling host decides.
    const resolvedEnvironment: V2Environment =
      config.environment && config.environment !== 'production'
        ? config.environment
        : isDevSignalingHost(config.signalingHost)
          ? 'development'
          : 'production';
    const previous = this.owner;
    if (
      previous &&
      this.ownerConfig?.environment === resolvedEnvironment &&
      this.ownerConfig.loginType === config.loginType
    ) {
      return previous;
    }
    // SDK-boundary observations borrow this delivery registry's correlation;
    // nothing is invented for calls the registry never saw.
    let replacement: CallReportV2Client;
    try {
      replacement = new CallReportV2Client({
        nativeClientKey: `commons:${config.loginType}`,
        sdkInstanceId: config.sdkInstanceId,
        // Only a non-default environment is explicit; otherwise the package
        // derives development/production from the signaling host (cf2c5ea).
        ...(config.environment && config.environment !== 'production'
          ? { environment: config.environment }
          : {}),
        signalingHost: config.signalingHost,
        loginType: config.loginType,
        enabled: true,
      });
    } catch {
      // An unavailable native bridge (e.g. Expo Go / missing pod) never
      // crashes the host: reporting silently degrades to no V2.
      if (this.ownerConfig) return this.owner;
      return null;
    }
    replacement.setNativePushContextProvider((callId) => this.contextForCallId(callId));
    this.owner = replacement;
    this.ownerConfig = {
      environment: resolvedEnvironment,
      loginType: config.loginType,
      sdkInstanceId: config.sdkInstanceId,
    };
    if (previous) void previous.shutdown().catch(() => {});
    await this.noteCallNotificationConfigured(Platform.OS === 'ios' ? 'apns' : 'fcm');
    const deniedAt = this.pendingMicrophoneDenial;
    this.pendingMicrophoneDenial = null;
    if (deniedAt) await this.reportMicrophoneDenied(replacement, deniedAt);
    return replacement;
  }

  current(): CallReportV2Client | null {
    return this.owner;
  }

  /** Records a delivery with its own correlation id, one per push message. */
  rememberDelivery(input: PushDeliveryInput): V2PushDelivery {
    const callId = callIdFromMetadata(input.metadata);
    const pushId = input.pushId || pushIdFor(input.metadata);
    const existing = this.deliveries.get(pushId)?.delivery;
    if (existing) {
      if (callId && !existing.callId) {
        existing.callId = callId;
        if (this.callIndex.size >= 16) this.callIndex.delete(this.callIndex.keys().next().value!);
        this.callIndex.set(callId, existing.pushId);
      }
      return existing;
    }
    const delivery: V2PushDelivery = {
      pushId,
      messageKind: input.messageKind ?? messageKindFor(input.metadata),
      provider: input.provider,
      channel: input.channel,
      callId,
      receivedAtIso:
        typeof input.callbackEpochMs === 'number'
          ? new Date(input.callbackEpochMs).toISOString()
          : undefined,
    };
    if (this.deliveries.size >= 16) this.deliveries.delete(this.deliveries.keys().next().value!);
    this.deliveries.set(delivery.pushId, { delivery, processed: false });
    if (callId) {
      if (this.callIndex.size >= 16) this.callIndex.delete(this.callIndex.keys().next().value!);
      this.callIndex.set(callId, delivery.pushId);
    }
    return delivery;
  }

  deliveryFor(pushId: string | undefined): V2PushDelivery | undefined {
    return pushId ? this.deliveries.get(pushId)?.delivery : undefined;
  }

  /** The delivery a call id was seen with. */
  deliveryForCallId(callId: string | undefined | null): V2PushDelivery | undefined {
    if (!callId) return undefined;
    return this.deliveryFor(this.callIndex.get(callId));
  }

  /** The delivery a push payload belongs to, by its call id or as the sole pending delivery. */
  deliveryForPayload(payload: Record<string, any> | null | undefined): V2PushDelivery | undefined {
    const callId = callIdFromPayload(payload);
    if (callId) {
      const byCallId = this.callIndex.get(callId);
      const delivery = this.deliveryFor(byCallId);
      if (delivery) return delivery;
    }
    const pending = [...this.deliveries.values()].filter((record) => !record.processed);
    return pending.length === 1 ? pending[0].delivery : undefined;
  }

  /** The push correlation for a call id that a delivery referenced. */
  contextForCallId(callId: string | undefined | null): V2PushContext | undefined {
    if (!callId) return undefined;
    const pushId = this.callIndex.get(callId);
    const delivery = this.deliveryFor(pushId);
    return delivery ? this.contextOf(delivery) : undefined;
  }

  contextOf(delivery: V2PushDelivery): V2PushContext {
    return {
      pushId: delivery.pushId,
      provider: delivery.provider,
      channel: delivery.channel,
      messageKind: delivery.messageKind,
    };
  }

  contextFor(delivery: V2PushDelivery | undefined): V2PushContext | undefined {
    return delivery ? this.contextOf(delivery) : undefined;
  }

  /** `push_notification.received` from a genuine OS delivery callback relay. */
  async noteDelivered(input: PushDeliveryInput): Promise<void> {
    const callId = callIdFromMetadata(input.metadata);
    const byPushId = input.pushId ? this.deliveries.get(input.pushId)?.delivery : undefined;
    // A correlation id the native side minted names exactly one delivery. When
    // the id is not in the registry yet, this is a new delivery for the call
    // (the cleanup push of a call the registry already saw, say), never a fold
    // into the delivery the call index happens to point at.
    const delivery = input.pushId
      ? (byPushId ?? this.rememberDelivery(input))
      : (this.deliveryForCallId(callId) ?? this.rememberDelivery(input));
    // The genuine OS callback time belongs to the delivery the native side
    // named, or to a delivery this observation minted; a delivery an earlier
    // observation of the same call already owned keeps its own arrival.
    if (input.pushId !== undefined || this.deliveryForCallId(callId) === undefined) {
      this.rememberPushArrival(delivery.pushId, input.callbackEpochMs);
    }
    const client = this.owner;
    if (!client || delivery.delivered) return;
    delivery.delivered = true;
    await client
      .reportPushNotificationReceived({
        observationSource: input.source,
        push: this.contextOf(delivery),
        appState: input.appState ?? currentAppState(),
        observationId: newTelemetryId(),
        extra: await this.extraForDelivery(delivery),
        ...(delivery.receivedAtIso ? { timestamp: delivery.receivedAtIso } : {}),
      })
      .catch(() => undefined);
  }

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
  async replayPendingPushReceipts(): Promise<void> {
    const owner = this.owner;
    if (!owner) return;
    const take = this.correlationSources.receiptsTaker;
    if (take) {
      let receipts: import('./voice-pn-bridge').PendingPushReceiptRecord[];
      try {
        receipts = await take();
      } catch {
        receipts = [];
      }
      for (const receipt of receipts) {
        const pushId = typeof receipt.push_id === 'string' ? receipt.push_id : undefined;
        if (!pushId) continue;
        const callId = typeof receipt.call_id === 'string' ? receipt.call_id : undefined;
        const provider = receipt.provider === 'apns' ? 'apns' : 'fcm';
        const messageKind =
          receipt.message_kind === 'missed_call' || receipt.message_kind === 'answered_elsewhere'
            ? receipt.message_kind
            : 'incoming_call';
        await this.noteDelivered({
          metadata: callId ? { call_id: callId } : null,
          source: provider === 'apns' ? 'os_callback' : 'fcm_callback',
          provider,
          channel: receipt.channel || (provider === 'apns' ? 'apns_voip' : 'fcm_data'),
          callbackEpochMs:
            typeof receipt.received_at_ms === 'number' ? receipt.received_at_ms : undefined,
          pushId,
          messageKind,
          appState: 'background',
        });
      }
    }
    await this.replayPendingCallCleanups();
    await this.flushPendingDeclinedPushCalls();
  }

  /**
   * Replays every durable call cleanup the native side recorded: the
   * notification removal the missed_call / answered_elsewhere push performed,
   * and the call_ended that closes the call — exactly once, under the push id
   * and call id the native side persisted. The take is withheld until a
   * reporting owner exists, like the receipts.
   */
  private async replayPendingCallCleanups(): Promise<void> {
    const take = this.correlationSources.cleanupsTaker;
    if (!take || !this.owner) return;
    let cleanups: import('./voice-pn-bridge').PendingCallCleanupRecord[];
    try {
      cleanups = await take();
    } catch {
      return;
    }
    for (const cleanup of cleanups) {
      const callId = typeof cleanup.call_id === 'string' ? cleanup.call_id : undefined;
      if (!callId) continue;
      const messageKind =
        cleanup.message_kind === 'missed_call' || cleanup.message_kind === 'answered_elsewhere'
          ? cleanup.message_kind
          : undefined;
      if (!messageKind) continue;
      const provider = 'fcm';
      const pushId = typeof cleanup.push_id === 'string' ? cleanup.push_id : undefined;
      const removedAtMs =
        typeof cleanup.removed_at_ms === 'number' ? cleanup.removed_at_ms : undefined;
      const delivery = pushId
        ? this.rememberDelivery({
            metadata: { call_id: callId },
            source: 'fcm_callback',
            provider,
            channel: 'fcm_data',
            callbackEpochMs: removedAtMs,
            pushId,
            messageKind,
          })
        : undefined;
      const push = delivery ? this.contextOf(delivery) : undefined;
      const extra = delivery ? await this.extraForDelivery(delivery) : undefined;
      await this.beginMissedCallStart(callId, pushId);
      await this.owner
        .reportCallNotification({
          observationSource: 'notification_api',
          stage: 'removal_requested',
          surface: Platform.OS === 'ios' ? 'ios_callkit' : 'android_notification',
          uiOwner: Platform.OS === 'ios' ? 'system_callkit' : 'telnyx_common',
          reason: messageKind === 'answered_elsewhere' ? 'answered_elsewhere' : 'call_missed',
          ...(push ? { push } : {}),
          ...(extra ? { extra } : {}),
          ...(removedAtMs ? { timestamp: new Date(removedAtMs).toISOString() } : {}),
        })
        .catch(() => undefined);
      await this.endMissedCall(callId, messageKind);
    }
  }

  /**
   * Emits the inbound `call_started` and `call_state: new` for a call the SDK
   * never attached to (a missed / answered-elsewhere push-only call), so the
   * backend can derive direction — exactly once per call id, before the removal
   * and end records, with the push arrival time from the receipt as the
   * observation timestamps when it is known. A call that already produced
   * `call_started` — a real call in this or a previous launch, tracked by the
   * durable native marker — never gets a second one.
   */
  private async beginMissedCallStart(callId: string, pushId: string | undefined): Promise<void> {
    if (this.startedCalls.has(callId)) return;
    let alreadyStarted = false;
    try {
      alreadyStarted = (await this.correlationSources.callStartedChecker?.(callId)) === true;
    } catch {
      alreadyStarted = false;
    }
    if (alreadyStarted) {
      this.rememberStartedCall(callId);
      return;
    }
    const client = this.owner;
    if (!client) return;
    const arrivalMs = pushId == null ? undefined : this.pushArrivals.get(pushId);
    const timestamp = typeof arrivalMs === 'number' ? new Date(arrivalMs).toISOString() : undefined;
    try {
      const callHandle = await client.beginCall(callId);
      await client.submit([
        {
          kind: 'callStarted',
          callHandle,
          direction: 'inbound',
          trickleIce: false,
          forceRelay: false,
          isReattach: false,
          audioEnabled: true,
          videoEnabled: false,
          iceServersCount: 0,
          customIceServers: false,
          ...(timestamp !== undefined ? { timestamp } : {}),
        },
        {
          kind: 'callState',
          callHandle,
          state: 'new',
          ...(timestamp !== undefined ? { timestamp } : {}),
        },
      ]);
      this.rememberStartedCall(callId);
      try {
        await this.correlationSources.callStartedMarker?.(callId);
      } catch {
        // Best effort; a failed marker write only risks a later duplicate.
      }
    } catch {
      // A missing native bridge or a rejected start fact degrades to no V2.
      return;
    }
  }

  /**
   * Closes a call the SDK never attached to (a missed or answered-elsewhere
   * call) with one terminal `call_ended` under its call id, classified the way
   * the JS SDK classifies a remote termination: the backend cancels an
   * unanswered call remotely (ORIGINATOR_CANCEL / sip 487), and an
   * answered-elsewhere end keeps that observation in the cause fields — the
   * shared contract has no dedicated answered-elsewhere end reason.
   */
  private async endMissedCall(
    callId: string,
    messageKind: 'missed_call' | 'answered_elsewhere'
  ): Promise<void> {
    const client = this.owner;
    if (!client) return;
    const answeredElsewhere = messageKind === 'answered_elsewhere';
    try {
      const callHandle = await client.beginCall(callId);
      await client.reportCallEndedWithCause({
        callHandle,
        reason: 'remote_hangup',
        lastState: 'ringing',
        answered: false,
        durationMs: 0,
        cause: answeredElsewhere ? 'CALL_ANSWERED_ELSEWHERE' : 'ORIGINATOR_CANCEL',
        causeCode: 487,
        sipCode: 487,
        sipReason: answeredElsewhere ? 'Answered Elsewhere' : 'Request Terminated',
      });
    } catch {
      // A missing native bridge or a rejected terminal fact degrades to no V2.
      return;
    }
  }

  /** `push_notification.processing_started` when the SDK begins consuming a push payload. */
  async noteProcessingStarted(payload: Record<string, any> | null | undefined): Promise<void> {
    const delivery = this.deliveryForPayload(payload);
    const client = this.owner;
    if (!client || !delivery || delivery.observedProcessingStarted) return;
    delivery.observedProcessingStarted = true;
    await client
      .reportPushNotificationProcessingStarted({
        observationSource: 'sdk_entry',
        push: this.contextOf(delivery),
        extra: await this.extraForDelivery(delivery),
      })
      .catch(() => undefined);
  }

  /** `push_notification.processing_result` once the payload consumption resolves. */
  async noteProcessingResult(
    payload: Record<string, any> | null | undefined,
    outcome: PushProcessingOutcome,
    reason?: string
  ): Promise<void> {
    const delivery = this.deliveryForPayload(payload);
    const client = this.owner;
    if (!client || !delivery) return;
    await client
      .reportPushNotificationProcessingResult({
        observationSource: 'sdk_entry',
        push: this.contextOf(delivery),
        outcome,
        reason,
        extra: await this.extraForDelivery(delivery),
      })
      .catch(() => undefined);
    const record = this.deliveries.get(delivery.pushId);
    if (record) record.processed = true;
  }

  /** `push_attachment.started` for the SDK attaching to the pushed call. */
  async noteAttachmentStarted(
    payload: Record<string, any> | null | undefined
  ): Promise<string | undefined> {
    const delivery = this.deliveryForPayload(payload);
    if (delivery && this.pendingAttachment && this.pendingAttachment.pushId !== delivery.pushId) {
      // A newer push took over the attach attempt; the older one did not fail.
      await this.completeAttachment(
        this.pendingAttachment,
        'superseded',
        'superseded_by_newer_push'
      );
    }
    const client = this.owner;
    if (!client || !delivery || delivery.attachmentAttemptId) return delivery?.attachmentAttemptId;
    const attemptId = newTelemetryId();
    delivery.attachmentAttemptId = attemptId;
    this.pendingAttachment = { ...delivery };
    await client
      .reportPushAttachmentStarted({
        observationSource: 'sdk_entry',
        push: this.contextOf(delivery),
        attemptId,
      })
      .catch(() => undefined);
    return attemptId;
  }

  /** `push_attachment.result` when the attach attempt resolves; duration pairs on this clock. */
  async noteAttachmentResult(
    payload: Record<string, any> | null | undefined,
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'superseded',
    reason?: string,
    errorCode?: string
  ): Promise<void> {
    const delivery = this.deliveryForPayload(payload);
    if (!delivery || !delivery.attachmentAttemptId) return;
    await this.completeAttachment(delivery, outcome, reason, errorCode);
  }

  /** Resolves the pending attach attempt by the call that actually arrived. */
  async noteAttachmentResolved(
    callId: string | undefined | null,
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'superseded',
    reason?: string
  ): Promise<void> {
    const push = this.contextForCallId(callId);
    const delivery = push ? this.deliveryFor(push.pushId) : undefined;
    if (!delivery || !delivery.attachmentAttemptId) return;
    await this.completeAttachment(delivery, outcome, reason);
  }

  /** `push_attachment.result(failed)` when the session connect fails while attaching. */
  async noteAttachmentFailed(reason?: string, errorCode?: string): Promise<void> {
    if (!this.pendingAttachment) return;
    await this.completeAttachment(this.pendingAttachment, 'failed', reason, errorCode);
  }

  private async completeAttachment(
    delivery: V2PushDelivery,
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'superseded',
    reason?: string,
    errorCode?: string
  ): Promise<void> {
    const client = this.owner;
    const attemptId = delivery.attachmentAttemptId;
    delivery.attachmentAttemptId = undefined;
    if (this.pendingAttachment?.pushId === delivery.pushId) this.pendingAttachment = undefined;
    if (!client || !attemptId) return;
    await client
      .reportPushAttachmentResult({
        observationSource: 'sdk_entry',
        push: this.contextOf(delivery),
        attemptId,
        outcome,
        reason,
        errorCode,
      })
      .catch(() => undefined);
  }

  /** Forwards a call notification observation, adding the push correlation when one applies. */
  async noteCallNotification(observation: {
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
  }): Promise<void> {
    const client = this.owner;
    if (!client) return;
    const delivery = this.deliveryForCallId(observation.callId);
    const push = delivery ? this.contextOf(delivery) : undefined;
    await client
      .reportCallNotification({
        observationSource: observation.observationSource,
        stage: observation.stage,
        surface: observation.surface,
        uiOwner: observation.uiOwner,
        customUi: observation.customUi,
        action: observation.action,
        actionId: observation.actionId,
        outcome: observation.outcome,
        reason: observation.reason,
        durationMs: observation.durationMs,
        instrumentation: observation.instrumentation as any,
        ...(push ? { push } : {}),
        ...(push ? { extra: await this.extraForDelivery(delivery) } : {}),
      })
      .catch(() => undefined);
  }

  /** `call_action` at the SDK boundary with the request's genuine interaction source. */
  async noteCallAction(observation: {
    action: 'answer' | 'decline' | 'end' | string;
    observationSource: string;
    interactionSource?: string;
    callId?: string;
  }): Promise<void> {
    const client = this.owner;
    if (!client) return;
    const delivery = this.deliveryForCallId(observation.callId);
    const push = delivery ? this.contextOf(delivery) : undefined;
    await client
      .reportCallAction({
        action: observation.action,
        observationSource: observation.observationSource,
        interactionSource: observation.interactionSource,
        ...(push ? { push } : {}),
        ...(push ? { extra: await this.extraForDelivery(delivery) } : {}),
      })
      .catch(() => undefined);
  }

  /** `push_registration.token_available` when a usable push token was observed. */
  async noteTokenAvailable(provider: 'fcm' | 'apns'): Promise<void> {
    const client = this.owner;
    if (!client) return;
    await client
      .reportPushRegistration({
        state: 'token_available',
        observationSource: 'sdk_entry',
        provider,
      })
      .catch(() => undefined);
  }

  /** `push_registration.configured` when the session carries a push configuration. */
  async notePushRegistrationConfigured(provider: 'fcm' | 'apns'): Promise<void> {
    const client = this.owner;
    if (!client) return;
    await client
      .reportPushRegistration({
        state: 'configured',
        observationSource: 'sdk_entry',
        provider,
      })
      .catch(() => undefined);
  }

  /**
   * `call_notification.configured`: the instrumentation coverage the commons
   * actually wires for the notification surfaces it owns. CallKit has no generic
   * dismissal callback, so dismissal stays unavailable on both platforms.
   */
  async noteCallNotificationConfigured(_provider: 'fcm' | 'apns'): Promise<void> {
    const client = this.owner;
    if (!client || this.notedCallNotificationConfigured) return;
    this.notedCallNotificationConfigured = true;
    await client
      .reportCallNotification({
        stage: 'configured',
        observationSource: 'sdk_entry',
        surface: Platform.OS === 'ios' ? 'ios_callkit' : 'android_notification',
        uiOwner: 'telnyx_common',
        customUi: false,
        instrumentation: {
          receipt: 'instrumented',
          presentation: 'instrumented',
          actions: Platform.OS === 'android' ? 'host_reported' : 'instrumented',
          dismissal: 'unavailable',
        },
      })
      .catch(() => undefined);
  }

  /** `push_diagnostic.fcm_messages_deleted` when the OS reported deleted FCM messages. */
  async noteFcmMessagesDeleted(): Promise<void> {
    const client = this.owner;
    if (!client) return;
    await client
      .reportPushDiagnostic({
        diagnosticKind: 'fcm_messages_deleted',
        observationSource: 'fcm_callback',
      })
      .catch(() => undefined);
  }

  /** Releases the reporting owner explicitly (session replacement), never on engine detach. */
  async shutdown(): Promise<void> {
    const previous = this.owner;
    this.owner = null;
    this.ownerConfig = null;
    if (previous) await previous.shutdown().catch(() => undefined);
  }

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
  async awaitCallReportV2Flush(options: CallReportV2FlushOptions = {}): Promise<boolean> {
    const requestedMs = Math.floor(
      typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : CALL_REPORT_V2_FLUSH_TIMEOUT_MS
    );
    const timeoutMs = Math.min(Math.max(0, requestedMs), CALL_REPORT_V2_FLUSH_TIMEOUT_MS);
    const owner = this.owner;
    if (!owner) return true;
    const lingerMs = Math.min(CALL_REPORT_V2_FLUSH_LINGER_MS, timeoutMs);
    const drainBudgetMs = Math.max(0, timeoutMs - lingerMs);
    let drained = true;
    try {
      drained = await v2FlushRacedTimeout(
        owner.awaitNativeHandoff().then(() => true),
        drainBudgetMs,
        false
      );
    } catch {
      drained = false;
    }
    if (lingerMs > 0) await v2FlushDelay(lingerMs);
    return drained;
  }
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

function callIdFromPayload(payload: Record<string, any> | null | undefined): string | undefined {
  if (!payload) return undefined;
  return callIdFromMetadata(payload.metadata) ?? callIdFromMetadata(payload);
}
