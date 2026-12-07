'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
exports.CallReportV2Telemetry = void 0;
exports.newTelemetryId = newTelemetryId;
exports.newSdkInstanceId = newSdkInstanceId;
exports.loadOrCreateSdkInstanceId = loadOrCreateSdkInstanceId;
const react_native_1 = require('react-native');
const react_native_voice_sdk_1 = require('@telnyx/react-native-voice-sdk');
/** Compact identity usable as a push/attempt correlation id. */
function newTelemetryId() {
  return `t${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
/** RFC 4122 v4 UUID; the telemetry proxy rejects any other sdk_instance_id (invalid_sdk_instance_id). */
function newSdkInstanceId() {
  const bytes = new Uint8Array(16);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const V2_SDK_INSTANCE_KEY = '@telnyx_v2_sdk_instance_id';
/** Stable per-install telemetry identity for Call Report V2. */
async function loadOrCreateSdkInstanceId() {
  try {
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    const stored = await AsyncStorage.getItem(V2_SDK_INSTANCE_KEY);
    if (typeof stored === 'string' && UUID_RE.test(stored)) return stored;
    const created = newSdkInstanceId();
    await AsyncStorage.setItem(V2_SDK_INSTANCE_KEY, created);
    return created;
  } catch {
    return newSdkInstanceId();
  }
}
function callIdFromMetadata(metadata) {
  const callId = metadata?.call_id;
  return typeof callId === 'string' && callId.length > 0 ? callId : undefined;
}
function messageKindFor(metadata) {
  if (metadata?.call_id) return 'incoming_call';
  return undefined;
}
function pushIdFor(metadata) {
  const supplied = metadata?.telnyx_telemetry_push_id ?? metadata?.telnyx_push_id;
  if (typeof supplied === 'string' && supplied.trim().length > 0) return supplied.trim();
  return newTelemetryId();
}
function currentAppState() {
  const state = react_native_1.AppState.currentState;
  if (state === 'active') return 'foreground';
  if (state === 'inactive' || state === 'background') return 'background';
  return undefined;
}
class CallReportV2Telemetry {
  constructor() {
    this.owner = null;
    this.ownerConfig = null;
    /** Delivery correlation keyed by push id, bounded so bursts cannot grow without limit. */
    this.deliveries = new Map();
    this.callIndex = new Map();
    /** The attach attempt awaiting its result; one at a time, like the runtime's leases. */
    this.pendingAttachment = null;
    /** Capability statements are declared once per owner, not per push. */
    this.notedCallNotificationConfigured = false;
    /** Durable push state the native side persists for cold-start replays. */
    this.correlationSources = {};
  }
  /** Installs the durable push correlation sources (native receipts). */
  setPushCorrelationSources(sources) {
    this.correlationSources = { ...this.correlationSources, ...sources };
  }
  /**
   * The extra a cleanup delivery's observation carries: the correlated
   * incoming delivery's push id, merged into any existing extra. The key is
   * omitted when no mapping is known or when the observation already belongs
   * to the incoming delivery itself.
   */
  async extraForDelivery(delivery, existing) {
    const kind = delivery?.messageKind;
    if (kind !== 'missed_call' && kind !== 'answered_elsewhere') return existing;
    const callId = delivery?.callId;
    const resolver = this.correlationSources.incomingPushIdResolver;
    if (!resolver || !callId) return existing;
    let incomingPushId = null;
    try {
      incomingPushId = await resolver(callId);
    } catch {
      return existing;
    }
    if (!incomingPushId || incomingPushId === delivery?.pushId) return existing;
    return { ...existing, incoming_push_id: incomingPushId };
  }
  /** Resolves the reporting owner, adopting the session tuple exactly once per session. */
  async session(config) {
    // Same derivation rule as the package facade (cf2c5ea): only a non-default
    // explicit environment wins, otherwise the signaling host decides.
    const resolvedEnvironment =
      config.environment && config.environment !== 'production'
        ? config.environment
        : (config.signalingHost ?? '').includes('rtcdev.telnyx.com')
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
    let replacement;
    try {
      replacement = new react_native_voice_sdk_1.CallReportV2Client({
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
    await this.noteCallNotificationConfigured(
      react_native_1.Platform.OS === 'ios' ? 'apns' : 'fcm'
    );
    return replacement;
  }
  current() {
    return this.owner;
  }
  /** Records a delivery with its own correlation id, one per push message. */
  rememberDelivery(input) {
    const callId = callIdFromMetadata(input.metadata);
    const pushId = input.pushId || pushIdFor(input.metadata);
    const existing = this.deliveries.get(pushId)?.delivery;
    if (existing) {
      if (callId && !existing.callId) {
        existing.callId = callId;
        if (this.callIndex.size >= 16) this.callIndex.delete(this.callIndex.keys().next().value);
        this.callIndex.set(callId, existing.pushId);
      }
      return existing;
    }
    const delivery = {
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
    if (this.deliveries.size >= 16) this.deliveries.delete(this.deliveries.keys().next().value);
    this.deliveries.set(delivery.pushId, { delivery, processed: false });
    if (callId) {
      if (this.callIndex.size >= 16) this.callIndex.delete(this.callIndex.keys().next().value);
      this.callIndex.set(callId, delivery.pushId);
    }
    return delivery;
  }
  deliveryFor(pushId) {
    return pushId ? this.deliveries.get(pushId)?.delivery : undefined;
  }
  /** The delivery a call id was seen with. */
  deliveryForCallId(callId) {
    if (!callId) return undefined;
    return this.deliveryFor(this.callIndex.get(callId));
  }
  /** The delivery a push payload belongs to, by its call id or as the sole pending delivery. */
  deliveryForPayload(payload) {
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
  contextForCallId(callId) {
    if (!callId) return undefined;
    const pushId = this.callIndex.get(callId);
    const delivery = this.deliveryFor(pushId);
    return delivery ? this.contextOf(delivery) : undefined;
  }
  contextOf(delivery) {
    return {
      pushId: delivery.pushId,
      provider: delivery.provider,
      channel: delivery.channel,
      messageKind: delivery.messageKind,
    };
  }
  contextFor(delivery) {
    return delivery ? this.contextOf(delivery) : undefined;
  }
  /** `push_notification.received` from a genuine OS delivery callback relay. */
  async noteDelivered(input) {
    const callId = callIdFromMetadata(input.metadata);
    const byPushId = input.pushId ? this.deliveries.get(input.pushId)?.delivery : undefined;
    // A correlation id the native side minted names exactly one delivery. When
    // the id is not in the registry yet, this is a new delivery for the call
    // (the cleanup push of a call the registry already saw, say), never a fold
    // into the delivery the call index happens to point at.
    const delivery = input.pushId
      ? (byPushId ?? this.rememberDelivery(input))
      : (this.deliveryForCallId(callId) ?? this.rememberDelivery(input));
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
   */
  async replayPendingPushReceipts() {
    const take = this.correlationSources.receiptsTaker;
    if (!take || !this.owner) return;
    let receipts;
    try {
      receipts = await take();
    } catch {
      return;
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
  /** `push_notification.processing_started` when the SDK begins consuming a push payload. */
  async noteProcessingStarted(payload) {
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
  async noteProcessingResult(payload, outcome, reason) {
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
  async noteAttachmentStarted(payload) {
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
  async noteAttachmentResult(payload, outcome, reason, errorCode) {
    const delivery = this.deliveryForPayload(payload);
    if (!delivery || !delivery.attachmentAttemptId) return;
    await this.completeAttachment(delivery, outcome, reason, errorCode);
  }
  /** Resolves the pending attach attempt by the call that actually arrived. */
  async noteAttachmentResolved(callId, outcome, reason) {
    const push = this.contextForCallId(callId);
    const delivery = push ? this.deliveryFor(push.pushId) : undefined;
    if (!delivery || !delivery.attachmentAttemptId) return;
    await this.completeAttachment(delivery, outcome, reason);
  }
  /** `push_attachment.result(failed)` when the session connect fails while attaching. */
  async noteAttachmentFailed(reason, errorCode) {
    if (!this.pendingAttachment) return;
    await this.completeAttachment(this.pendingAttachment, 'failed', reason, errorCode);
  }
  async completeAttachment(delivery, outcome, reason, errorCode) {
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
  async noteCallNotification(observation) {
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
        instrumentation: observation.instrumentation,
        ...(push ? { push } : {}),
        ...(push ? { extra: await this.extraForDelivery(delivery) } : {}),
      })
      .catch(() => undefined);
  }
  /** `call_action` at the SDK boundary with the request's genuine interaction source. */
  async noteCallAction(observation) {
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
  async noteTokenAvailable(provider) {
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
  async notePushRegistrationConfigured(provider) {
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
  async noteCallNotificationConfigured(_provider) {
    const client = this.owner;
    if (!client || this.notedCallNotificationConfigured) return;
    this.notedCallNotificationConfigured = true;
    await client
      .reportCallNotification({
        stage: 'configured',
        observationSource: 'sdk_entry',
        surface: react_native_1.Platform.OS === 'ios' ? 'ios_callkit' : 'android_notification',
        uiOwner: 'telnyx_common',
        customUi: false,
        instrumentation: {
          receipt: 'instrumented',
          presentation: 'instrumented',
          actions: react_native_1.Platform.OS === 'android' ? 'host_reported' : 'instrumented',
          dismissal: 'unavailable',
        },
      })
      .catch(() => undefined);
  }
  /** `push_diagnostic.fcm_messages_deleted` when the OS reported deleted FCM messages. */
  async noteFcmMessagesDeleted() {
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
  async shutdown() {
    const previous = this.owner;
    this.owner = null;
    this.ownerConfig = null;
    if (previous) await previous.shutdown().catch(() => undefined);
  }
}
exports.CallReportV2Telemetry = CallReportV2Telemetry;
function callIdFromPayload(payload) {
  if (!payload) return undefined;
  return callIdFromMetadata(payload.metadata) ?? callIdFromMetadata(payload);
}
