import { v2ObservationNow } from './call-report-v2';
import {
  V2SessionTimeline,
  v2ClientOptionsForReport,
  v2RawClientOptions,
  v2SdkOptions,
  type V2HostEventName,
  type V2JsonObject,
} from './v2-host-events';
import { DEFAULT_PROD_ICE_SERVERS } from './ice-servers';
import NetInfo, { NetInfoState, NetInfoSubscription } from '@react-native-community/netinfo';
import { netInfoOnline, OFFLINE_RETRY_MAX_ATTEMPTS, reconnectDelayMs } from './reconnect-backoff';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { EventEmitter } from 'eventemitter3';
import log from 'loglevel';
import uuid from 'uuid-random';
import { AppState, Platform } from 'react-native';
import { Call } from './call';
import type { CallRecoveryHooks, V2SessionErrorCode } from './call';
import { DEFAULT_SIGNALING_HEALTH_MONITOR_CONFIG } from './signaling-health-monitor';
import type { CandidateEvidence } from './signaling-health-monitor';
import type { CallOptions } from './call-options';
import type { ClientOptions } from './client-options';
import type { CallReportConfig } from './call-report-models';
import { DEFAULT_CALL_REPORT_CONFIG } from './call-report-models';
import { Connection } from './connection';
import { redactSensitiveFields } from './redact';
import { DEFAULT_SDK_IDENTITY, type SDKIdentity } from './env';
import { KeepAliveHandler } from './keep-alive-handler';
import { eventBus } from './legacy-event-bus';
import { LoginHandler } from './login-handler';
import type {
  InviteEvent,
  AnswerEvent,
  ByeEvent,
  CallTerminationReason,
  CandidateEvent,
  EndOfCandidatesEvent,
} from './messages/call';
import {
  isInviteEvent,
  isAnswerEvent,
  isByeEvent,
  isCandidateEvent,
  isEndOfCandidatesEvent,
  getCallIdFromTrickleParams,
} from './messages/call';
import { TelnyxRTCMethod } from './messages/methods';
import { createAttachCallMessage } from './messages/attach';
import type { AttachEvent } from './messages/attach';
import { isAttachEvent } from './messages/attach';
import type { MediaEvent } from './messages/media';
import { isMediaEvent } from './messages/media';
import { isValidGatewayStateResponse } from './messages/gateway';
import { from } from 'rxjs';
import { v2RtpCapabilities } from './v2-rtp-capabilities';

type TelnyxRTCEvents = {
  'telnyx.client.ready': () => void;
  'telnyx.client.error': (error: Error) => void;
  'telnyx.call.incoming': (call: Call, msg: InviteEvent) => void;
  'telnyx.call.reattached': (call: Call, msg: AttachEvent) => void;
  'telnyx.media.received': (msg: MediaEvent) => void;
  'telnyx.call.answered': (call: Call, msg: AnswerEvent) => void;
  'telnyx.call.remoteEnded': (callId: string, reason: CallTerminationReason) => void;
  'telnyx.call.stateChanged': (call: Call, state: string) => void;
  'telnyx.call.removed': (callId: string) => void;
};

type PendingTrickleEvent =
  | { type: 'candidate'; msg: CandidateEvent; receivedAt: number }
  | { type: 'endOfCandidates'; msg: EndOfCandidatesEvent; receivedAt: number };

/** Telemetry never breaks the SDK (JS rule): a host-event failure, sync or async, only logs. */
function reportV2HostEvent(
  owner: NonNullable<ClientOptions['callReportV2']>,
  event: V2HostEventName,
  payload: V2JsonObject | (() => V2JsonObject)
): void {
  try {
    const body = typeof payload === 'function' ? payload() : payload;
    void Promise.resolve(owner.reportHostEvent(event, body)).catch(() => log.warn(`[CallReportV2] ${event} rejected`));
  } catch {
    log.warn(`[CallReportV2] ${event} rejected`);
  }
}

export class TelnyxRTC extends EventEmitter<TelnyxRTCEvents> {
  public options: ClientOptions;
  public sessionId: string | null;
  private readonly sdkIdentity: SDKIdentity;

  /**
   * Dictionary of all active calls tracked by their UUIDs.
   * Calls are tracked from creation until they transition to the 'ended' state.
   * This matches the iOS SDK behavior where `calls: [UUID: Call]` is used.
   */
  public calls: Map<string, Call> = new Map();

  /**
   * Store listener references for proper cleanup to prevent memory leaks.
   * Maps call IDs to their state change listener functions.
   */
  private callStateListeners: Map<string, (call: Call, state: string) => void> = new Map();

  /**
   * Returns the current/first active call for backward compatibility.
   * New code should use `calls` Map or `getCall(callId)` instead.
   * @deprecated Use `calls` or `getCall(callId)` for multi-call support
   */
  public get call(): Call | null {
    // Return the first active call (non-ended) or null
    for (const call of this.calls.values()) {
      if (call.state !== 'ended') {
        return call;
      }
    }
    return null;
  }

  private connection: Connection | null;
  private loginHandler: LoginHandler | null;
  private keepAliveHandler: KeepAliveHandler | null;
  private netInfoSubscription: NetInfoSubscription | null = null;

  // Network reconnection state
  private reconnecting: boolean = false;
  private lastNetworkType: string | null = null; // Track network type changes
  private credentialSessionConfig: any = null; // Store login credentials for reconnection
  private tokenSessionConfig: any = null; // Store login token for reconnection
  private reconnectionTimeoutHandle: any = null;
  /** True only while onNetworkUnavailable() tears the signaling socket down. */
  private networkLossTeardown = false;
  private reconnectionSessionId: string | null = null; // Store sessionId during reconnection
  private connectionGeneration: number = 0;
  private v2AppStateSubscription?: { remove(): void };
  /** B2: the last NetInfo online state reported, so 48001 fires once per offline transition. */
  private v2LastOnline: boolean | null = null;
  /** The RPC id announced to Call Report V2 for this connect's login frame. */
  private v2LoginRpcId: string | undefined;
  /** B2: the connection whose loss was already recorded as 45002. */
  private v2LostConnection: object | null = null;
  /** Gap #2: signaling socket attempts in the current connect chain. */
  private v2SocketAttempts = 0;
  /** The host's last NetInfo reachability (null until known); drives the offline retry. */
  private networkOnline: boolean | null = null;
  /** Ends the pending offline retry backoff early (network back, or the connect canceled). */
  private offlineRetryWake: (() => void) | null = null;
  /** Generation of the connect() currently in flight, 0 when none. */
  private connectInFlightGeneration = 0;
  /** Arms the first offline recovery attempt after a network loss (JS reconnectDelay(1)). */
  private offlineRecoveryHandle: ReturnType<typeof setTimeout> | null = null;
  /** True while an offline recovery connect owns the reconnect. */
  private offlineRecoveryActive = false;
  /** JS SessionTelemetry connect chain: session_timings and gateway_check_* (host events). */
  private readonly v2Timeline: V2SessionTimeline | null;

  /**
   * Call Report V2: the answer/decline requested at the SDK boundary for a
   * push-notification action. The push correlation comes from the host's
   * delivery registry when it knows the call; otherwise it stays absent.
   */
  private observeV2CallAction(callId: string | null | undefined, action: 'answer' | 'decline'): void {
    const owner = this.options.callReportV2;
    if (!owner) return;
    void owner
      .reportCallAction({
        action,
        observationSource: 'sdk_entry',
        interactionSource: 'host_ui',
        callId: callId ?? undefined,
      })
      .catch(() => log.warn('[CallReportV2] Call action fact rejected'));
  }

  private observeV2AppLifecycle(): void {
    const owner = this.options.callReportV2;
    if (!owner || this.v2AppStateSubscription) return;
    const observe = (state: string) => {
      if (state !== 'active' && state !== 'background' && state !== 'inactive') return;
      void owner.submit([{ kind: 'appState', state: state === 'active' ? 'foreground' : 'background',
        timestamp: new Date().toISOString() }]).catch(() => log.warn('[CallReportV2] Application fact rejected'));
    };
    observe(AppState.currentState);
    this.v2AppStateSubscription = AppState.addEventListener('change', observe);
  }

  // Active-call ICE restart recovery (VSDK-679)
  // True while a recovery fallback owns the reconnect flow.
  private recoveryReattachActive: boolean = false;
  // Invalidates any pending recovery fallback when the consumer explicitly disconnects.
  private recoveryReattachGeneration: number = 0;
  private explicitDisconnectRequested: boolean = false;
  // One-shot relay-only override captured from the recovering call's stats.
  private recoveryCandidateEvidenceByCallId: Map<string, CandidateEvidence> = new Map();
  private activeCallHealthCheckHandle: ReturnType<typeof setInterval> | null = null;
  private static readonly ACTIVE_CALL_HEALTH_CHECK_MS =
    DEFAULT_SIGNALING_HEALTH_MONITOR_CONFIG.signalingHealthCheckIntervalMs;
  private static readonly RECONNECT_DELAY = 3000; // 3 seconds
  private static readonly RECONNECT_TIMEOUT = 60000; // 30 seconds

  // Push notification support
  private isCallFromPush: boolean = false;
  private pushContextGeneration: number = 0;
  private pushNotificationPayload: any = null;
  private pendingInvite: InviteEvent | null = null;

  // Early media/ringback support
  private pendingMediaEvents: Map<string, MediaEvent> = new Map();
  private pendingTrickleEvents: Map<string, PendingTrickleEvent[]> = new Map();
  private static readonly PENDING_TRICKLE_TTL_MS = 30000;

  // Pending CallKit actions are keyed by the app-facing CallKit UUID. A
  // singleton flag is unsafe once two calls can coexist because it resolves
  // through `call` (the first non-ended call).
  private pendingAnswerActions: Map<string, Record<string, string>> = new Map();
  private pendingEndActions: Set<string> = new Set();
  private static readonly LEGACY_PENDING_ACTION_KEY = '__legacy_unambiguous_call__';

  // AsyncStorage keys for persisting push state
  private static readonly PUSH_STATE_KEY = '@telnyx_push_state';
  private static readonly PUSH_VOICE_SDK_ID_KEY = '@telnyx_push_voice_sdk_id';

  // All clients share one persisted slot. Serialize saves and deletes so a delayed
  // cleanup cannot finish after a newer push has already been saved.
  private static pushStateOperation: Promise<void> = Promise.resolve();

  private static queuePushStateOperation(operation: () => Promise<void>): Promise<void> {
    const next = TelnyxRTC.pushStateOperation.then(operation);
    TelnyxRTC.pushStateOperation = next.catch(() => {});
    return next;
  }

  /**
   * Save push notification state to AsyncStorage
   */
  private async savePushState() {
    try {
      const pushState = {
        isCallFromPush: this.isCallFromPush,
        pushNotificationPayload: this.pushNotificationPayload,
        pushNotificationCallKitUUID: this.pushNotificationCallKitUUID,
        voice_sdk_id: (this as any)._pushVoiceSDKId,
        timestamp: Date.now(),
      };

      await TelnyxRTC.queuePushStateOperation(() =>
        AsyncStorage.setItem(TelnyxRTC.PUSH_STATE_KEY, JSON.stringify(pushState))
      );
      log.debug('[TelnyxRTC] Saved push state to AsyncStorage:', pushState);
    } catch (error) {
      log.error('[TelnyxRTC] Failed to save push state to AsyncStorage:', error);
    }
  }

  /**
   * Load push notification state from AsyncStorage
   */
  private async loadPushState() {
    const generation = this.pushContextGeneration;
    // A delivered push is newer than any stored snapshot. Never replace it.
    if (this.isCallFromPush) return;
    try {
      await TelnyxRTC.pushStateOperation;
      const pushStateJson = await AsyncStorage.getItem(TelnyxRTC.PUSH_STATE_KEY);
      if (this.pushContextGeneration !== generation) return;
      if (!pushStateJson) {
        log.debug('[TelnyxRTC] No saved push state found');
        return;
      }

      const pushState = JSON.parse(pushStateJson);

      // Only restore if state is recent (within last 30 seconds to handle fresh push notifications)
      const ageMs = Date.now() - (pushState.timestamp || 0);
      if (ageMs > 30000) {
        log.debug('[TelnyxRTC] Saved push state is too old, ignoring');
        await this.clearPushState();
        return;
      }

      this.pushContextGeneration += 1;
      this.isCallFromPush = pushState.isCallFromPush || false;
      this.pushNotificationPayload = pushState.pushNotificationPayload || null;
      this.pushNotificationCallKitUUID = pushState.pushNotificationCallKitUUID || null;
      (this as any)._pushVoiceSDKId = pushState.voice_sdk_id || null;

      log.debug('[TelnyxRTC] Restored push state from AsyncStorage:', pushState);
      if (__DEV__) {
        console.log('[TelnyxRTC] RELEASE DEBUG - Restored push state from AsyncStorage:', pushState);
      }
    } catch (error) {
      log.error('[TelnyxRTC] Failed to load push state from AsyncStorage:', error);
    }
  }

  /**
   * Clear push notification state from AsyncStorage
   */
  private async clearPushState() {
    try {
      await TelnyxRTC.queuePushStateOperation(() =>
        AsyncStorage.removeItem(TelnyxRTC.PUSH_STATE_KEY)
      );
      log.debug('[TelnyxRTC] Cleared push state from AsyncStorage');
    } catch (error) {
      log.error('[TelnyxRTC] Failed to clear push state from AsyncStorage:', error);
    }
  }

  /**
   * Clear every piece of state that belongs to a single push-notification
   * flow: the push-carried voice_sdk_id, payload, pending-call identity and
   * the persisted copy used to survive process restarts.
   *
   * Call this when the flow completes or is definitively abandoned (failure,
   * rejection, cancellation, explicit disconnect) so a later unrelated fresh
   * connection cannot reuse it. Do not call it for a transient socket failure
   * during connect: reconnection paths deliberately preserve push state.
   */
  private clearPushContext(reason: string, expectedGeneration = this.pushContextGeneration) {
    if (this.pushContextGeneration !== expectedGeneration) return;
    this.pushContextGeneration += 1;
    const hadPushContext =
      this.isCallFromPush ||
      this.pushNotificationPayload !== null ||
      this.pushNotificationCallKitUUID !== null ||
      (this as any)._pushVoiceSDKId != null;

    this.isCallFromPush = false;
    this.pushNotificationPayload = null;
    this.pushNotificationCallKitUUID = null;
    (this as any)._pushVoiceSDKId = null;

    if (hadPushContext) {
      log.debug('[TelnyxRTC] Cleared push notification context:', reason);
    }

    this.clearPushState().catch((error) => {
      log.warn('[TelnyxRTC] Failed to clear push state:', error);
    });
  }

  constructor(opts: ClientOptions) {
    super();
    const v2ConstructionStart = opts.callReportV2 ? v2ObservationNow() : 0;
    const v2Owner = opts.callReportV2;
    this.v2Timeline = v2Owner
      ? new V2SessionTimeline((event, payload) => reportV2HostEvent(v2Owner, event, payload))
      : null;
    this.options = opts;

    if (Boolean(opts.sdkName) !== Boolean(opts.sdkVersion)) {
      throw new Error('[TelnyxRTC] sdkName and sdkVersion must be provided together');
    }
    this.sdkIdentity = Object.freeze(
      opts.sdkName && opts.sdkVersion
        ? { name: opts.sdkName, version: opts.sdkVersion }
        : { ...DEFAULT_SDK_IDENTITY }
    );

    this.connection = null;
    this.sessionId = null;
    this.loginHandler = null;
    this.keepAliveHandler = null;
    // calls Map is initialized in class declaration

    // Pending action collections are initialized in their field declarations.

    // Force debug logging in development or when explicitly requested
    const shouldDebug = __DEV__ || opts.logLevel === 'debug' || (global as any).__TELNYX_DEBUG__;
    const logLevel = shouldDebug ? 'debug' : opts.logLevel || 'warn';
    log.setLevel(logLevel);
    console.log(
      `🔧 TelnyxRTC: Log level set to '${logLevel}' (dev: ${__DEV__}, requested: ${opts.logLevel})`
    );

    // Initialize lastNetworkType with current network state
    try {
      NetInfo.fetch()
        .then((state) => {
          this.lastNetworkType = state.type;
          // The listener's states are newer than this one-shot read.
          if (this.networkOnline === null) this.networkOnline = netInfoOnline(state);
          log.debug('[TelnyxRTC] Initial network type set to:', state.type);
          this.observeV2NetworkState(state, true);
        })
        .catch((error) => {
          log.warn('[TelnyxRTC] Failed to fetch initial network state:', error);
        });

      this.netInfoSubscription = NetInfo.addEventListener(this.onNetInfoStateChange);
    } catch (error) {
      log.warn('[TelnyxRTC] NetInfo not available, network monitoring disabled:', error);
    }

    this.observeV2AppLifecycle();
    if (opts.callReportV2) {
      // JS sequence 1: sdk_creation_started (the options as given, secrets redacted), then sdk_created.
      reportV2HostEvent(opts.callReportV2, 'sdk_creation_started', () => ({
        options: v2SdkOptions(opts, DEFAULT_PROD_ICE_SERVERS),
        raw_client_options: v2RawClientOptions(v2ClientOptionsForReport(opts)),
      }));
      // JS sdk_created.extra.rtp_capabilities; devices and permissions are added by the native module.
      const rtpCapabilities = v2RtpCapabilities();
      void opts.callReportV2.submit([{ kind: 'sdkCreated', durationMs: Math.max(0, v2ObservationNow() - v2ConstructionStart),
        ...(rtpCapabilities && { payload_extra: { rtp_capabilities: rtpCapabilities } }),
        timestamp: new Date().toISOString() }]).catch(() => log.warn('[CallReportV2] SDK creation fact rejected'));
      this.v2Timeline?.created();
    }
  }

  // ============================================================================
  // MARK: - Call Management (Multi-call support matching iOS SDK)
  // ============================================================================

  /**
   * Access any active call tracked by the SDK.
   * A call will be accessible until it has ended (transitioned to the 'ended' state).
   * This matches the iOS SDK `getCall(callId:)` method.
   *
   * @param callId The unique identifier of a call.
   * @returns The Call object that matches the requested callId, or null if not found.
   * @example
   * ```typescript
   * const call = telnyxRTC.getCall('some-call-uuid');
   * if (call) {
   *   console.log('Call state:', call.state);
   * }
   * ```
   */
  public getCall(callId: string): Call | null {
    return this.calls.get(callId) || null;
  }

  /**
   * Get all active calls as an array.
   * @returns Array of all tracked Call objects
   */
  public getActiveCalls(): Call[] {
    return Array.from(this.calls.values()).filter((call) => call.state !== 'ended');
  }

  /**
   * Check if there are any active calls (not in 'ended' state).
   * Matches iOS SDK `isCallsActive` property.
   */
  public get hasActiveCalls(): boolean {
    for (const call of this.calls.values()) {
      if (call.state !== 'ended') {
        return true;
      }
    }
    return false;
  }

  /**
   * Add a call to the calls dictionary and set up state change listener.
   * @internal
   */
  private addCall(call: Call): void {
    const callId = call.callId;
    log.debug(`[TelnyxRTC] Adding call to tracking: ${callId}`);

    this.calls.set(callId, call);

    const stateListener = (updatedCall: Call, state: string) => {
      log.debug(`[TelnyxRTC] Call ${callId} state changed to: ${state}`);
      this.emit('telnyx.call.stateChanged', updatedCall, state);

      if (state === 'ended') {
        log.debug(`[TelnyxRTC] Call ${callId} ended, removing from tracking`);
        this.removeCall(callId);
      }
    };

    this.callStateListeners.set(callId, stateListener);
    call.on('telnyx.call.state', stateListener);

    this.drainPendingTrickleEvents(callId);
    this.ensureActiveCallHealthCheckTimer();

    log.debug(`[TelnyxRTC] Total calls tracked: ${this.calls.size}`);
  }

  private ensureActiveCallHealthCheckTimer(): void {
    if (this.activeCallHealthCheckHandle || !this.hasActiveCalls) {
      return;
    }
    this.activeCallHealthCheckHandle = setInterval(() => {
      if (!this.hasActiveCalls) {
        this.stopActiveCallHealthCheckTimer();
        return;
      }
      if (this.reconnecting || this.recoveryReattachActive) {
        return;
      }
      if (!this.connection) {
        // Explicit disconnect (or post-recovery-failure teardown): recovery
        // must not restart a session the consumer closed, so stop the
        // monitor; the next addCall after a fresh connect re-arms it.
        this.stopActiveCallHealthCheckTimer();
        return;
      }
      for (const call of this.calls.values()) {
        if (typeof call.checkSignalingHealth === 'function') {
          call.checkSignalingHealth();
        }
      }
    }, TelnyxRTC.ACTIVE_CALL_HEALTH_CHECK_MS);
    (this.activeCallHealthCheckHandle as any)?.unref?.();
  }

  private stopActiveCallHealthCheckTimer(): void {
    if (!this.activeCallHealthCheckHandle) {
      return;
    }
    clearInterval(this.activeCallHealthCheckHandle);
    this.activeCallHealthCheckHandle = null;
  }

  private updateTrackedCallId(previousCallId: string, call: Call): void {
    if (previousCallId === call.callId) {
      this.drainPendingTrickleEvents(call.callId);
      return;
    }

    const previousListener = this.callStateListeners.get(previousCallId);
    if (previousListener) {
      call.off('telnyx.call.state', previousListener);
      this.callStateListeners.delete(previousCallId);
    }
    this.calls.delete(previousCallId);
    this.addCall(call);
  }

  private prunePendingTrickleEvents(): void {
    const expiresBefore = Date.now() - TelnyxRTC.PENDING_TRICKLE_TTL_MS;

    for (const [callId, events] of this.pendingTrickleEvents.entries()) {
      const freshEvents = events.filter((event) => event.receivedAt >= expiresBefore);
      if (freshEvents.length > 0) {
        this.pendingTrickleEvents.set(callId, freshEvents);
      } else {
        this.pendingTrickleEvents.delete(callId);
      }
    }
  }

  private queuePendingTrickleEvent(
    callId: string,
    event: Omit<PendingTrickleEvent, 'receivedAt'>
  ): void {
    this.prunePendingTrickleEvents();

    const pending = this.pendingTrickleEvents.get(callId) || [];
    pending.push({ ...event, receivedAt: Date.now() });
    this.pendingTrickleEvents.set(callId, pending);
  }

  private drainPendingTrickleEvents(callId: string): void {
    const targetCall = this.getCall(callId);
    if (!targetCall) {
      return;
    }

    const pending = this.pendingTrickleEvents.get(callId);
    if (!pending?.length) {
      return;
    }

    this.pendingTrickleEvents.delete(callId);

    const expiresBefore = Date.now() - TelnyxRTC.PENDING_TRICKLE_TTL_MS;
    for (const event of pending) {
      if (event.receivedAt < expiresBefore) {
        continue;
      }

      if (event.type === 'candidate') {
        targetCall.handleRemoteCandidate({
          candidate: event.msg.params.candidate,
          sdpMid: event.msg.params.sdpMid,
          sdpMLineIndex: event.msg.params.sdpMLineIndex,
        });
      } else {
        targetCall.handleRemoteEndOfCandidates();
      }
    }
  }

  /**
   * Remove a call from the calls dictionary and clean up event listeners.
   * @internal
   */
  private removeCall(callId: string): void {
    if (this.calls.has(callId)) {
      const call = this.calls.get(callId);
      const listener = this.callStateListeners.get(callId);

      if (call && listener) {
        call.off('telnyx.call.state', listener);
        this.callStateListeners.delete(callId);
        log.debug(`[TelnyxRTC] Removed state listener for call: ${callId}`);
      }

      log.debug(`[TelnyxRTC] Removing call from tracking: ${callId}`);
      this.calls.delete(callId);
      this.recoveryCandidateEvidenceByCallId.delete(callId);
      this.emit('telnyx.call.removed', callId);
      if (!this.hasActiveCalls) {
        this.stopActiveCallHealthCheckTimer();
      }
      log.debug(`[TelnyxRTC] Total calls tracked: ${this.calls.size}`);
    }
  }

  // ============================================================================
  // MARK: - Call Creation
  // ============================================================================

  /**
   * Initiates a new call.
   * @param options The options for the new call.
   * @example
   * ```typescript
   * import { TelnyxRTC } from '@telnyx/react-native-voice-sdk';
   * const telnyxRTC = new TelnyxRTC({ loginToken: 'your_login_token' });
   * await telnyxRTC.connect();
   * const call = await telnyxRTC.newCall({
   *   destinationNumber: '+1234567890',
   *   callerIdNumber: '+0987654321',
   *   callerIdName: 'My Name',
   *   customHeaders: [{ name: 'X-Custom-Header', value: 'value' }],
   * });
   * console.log('Call initiated:', call);
   *
   * @returns a Promise that resolves to the Call instance.
   * @throws Error if no connection or session ID exists.
   */
  public newCall = async (options: CallOptions) => {
    if (!this.connection) {
      log.error('[TelnyxRTC] No connection exists. Please connect first.');
      throw new Error('[TelnyxRTC] No connection exists. Please connect first.');
    }

    if (!this.sessionId) {
      log.error('[TelnyxRTC] No session ID exists. Please connect first.');
      throw new Error('[TelnyxRTC] No session ID exists. Please connect first.');
    }

    const newCall = new Call({
      connection: this.connection,
      direction: 'outbound',
      sessionId: this.sessionId,
      telnyxSessionId: null,
      telnyxLegId: null,
      callId: null,
      options: {
        ...options,
        peerConnectionOptions: {
          ...options.peerConnectionOptions,
          // Client-level iceServers serves as the default; an explicit
          // per-call override in peerConnectionOptions.iceServers wins.
          iceServers:
            options.peerConnectionOptions?.iceServers ??
            this.options.iceServers,
        },
      },
      debug: this.options.debug,
      enableQualityMetrics: this.options.enableQualityMetrics,
      callReportConfig: this.getCallReportConfig(),
      pushWhenActive: this.options.pushWhenActive,
      pushDeviceToken: this.options.pushNotificationDeviceToken,
      sdkIdentity: this.sdkIdentity,
      recoveryHooks: this.buildRecoveryHooks(),
    });

    // Add to calls tracking (matches iOS SDK behavior)
    this.addCall(newCall);

    const provisionalCallId = newCall.callId;
    await newCall.invite();
    this.updateTrackedCallId(provisionalCallId, newCall);
    return newCall;
  };

  /**
   * Process a VoIP push notification for an incoming call.
   * This should be called when a push notification is received to prepare for the incoming call.
   * @param pushNotificationPayload The push notification payload containing call metadata
   * @example
   * ```typescript
   * const telnyxRTC = new TelnyxRTC({ loginToken: 'your_login_token' });
   * telnyxRTC.processVoIPNotification(pushPayload);
   * await telnyxRTC.connect();
   * ```
   */
  public processVoIPNotification(pushNotificationPayload: any) {
    log.debug('[TelnyxRTC] Processing VoIP push notification:', pushNotificationPayload);
    this.pushContextGeneration += 1;
    this.isCallFromPush = true;
    this.pushNotificationPayload = pushNotificationPayload;

    // Extract voice_sdk_id from push notification metadata (matching iOS SDK)
    const metadata = pushNotificationPayload?.metadata || pushNotificationPayload;
    const pushCallKitUUID = metadata?.call_id || metadata?.callId;
    if (typeof pushCallKitUUID === 'string' && pushCallKitUUID.length > 0) {
      // Keep the app-facing PushKit/CallKit identity separate from the
      // signaling INVITE callID. Call.createInboundCall attaches this UUID to
      // the new call without changing Call.callId.
      this.setPushNotificationCallKitUUID(this.normalizeCallIdentity(pushCallKitUUID));
    } else if (this.pushNotificationCallKitUUID !== null) {
      // A push without its own call id must not inherit the previous flow's
      // CallKit identity, or answering it would link the wrong call.
      this.setPushNotificationCallKitUUID(null);
    }

    if (metadata?.voice_sdk_id) {
      const newVoiceSDKId = metadata.voice_sdk_id;
      const currentVoiceSDKId = (this as any)._pushVoiceSDKId;

      log.debug('[TelnyxRTC] Extracted voice_sdk_id from push notification:', newVoiceSDKId);
      log.debug('[TelnyxRTC] Current stored voice_sdk_id:', currentVoiceSDKId);

      // Release debug console logs: dev builds only so release builds log
      // nothing sensitive (VSDK-1316)
      if (__DEV__) {
        console.log(
          '[TelnyxRTC] RELEASE DEBUG - Extracted voice_sdk_id from push notification:',
          newVoiceSDKId
        );
        console.log('[TelnyxRTC] RELEASE DEBUG - Current stored voice_sdk_id:', currentVoiceSDKId);
      }

      if (newVoiceSDKId !== currentVoiceSDKId) {
        log.debug('[TelnyxRTC] Updating voice_sdk_id with fresh value from push notification');
        (this as any)._pushVoiceSDKId = newVoiceSDKId;
      } else {
        log.debug(
          '[TelnyxRTC] Voice_sdk_id unchanged - may be reprocessing same push notification'
        );
      }
    } else {
      log.warn('[TelnyxRTC] No voice_sdk_id found in push notification payload');
      // Do not carry a previous push's routing id into this new flow.
      // Otherwise sequential pushes without their own id would reuse stale
      // affinity instead of allowing fresh routing.
      if ((this as any)._pushVoiceSDKId) {
        (this as any)._pushVoiceSDKId = null;
        log.debug('[TelnyxRTC] Cleared previous push voice_sdk_id for new push flow');
      }
    }

    log.debug('[TelnyxRTC] isCallFromPush flag set to:', this.isCallFromPush);

    // Save push state to AsyncStorage for persistence across client recreation
    this.savePushState().catch((error) => {
      log.error('[TelnyxRTC] Failed to save push state:', error);
    });
  }

  /**
   * Queue an answer action for when the call invite arrives (matching iOS SDK behavior)
   * This should be called when the user answers from CallKit before the socket connection is established
   * @param customHeaders Optional custom headers to include with the answer
   */
  public queueAnswerFromCallKit(
    callKitUUIDOrHeaders?: string | Record<string, string>,
    customHeaders: Record<string, string> = {}
  ) {
    const callKitUUID =
      typeof callKitUUIDOrHeaders === 'string'
        ? this.normalizeCallIdentity(callKitUUIDOrHeaders)
        : null;
    const headers =
      callKitUUIDOrHeaders && typeof callKitUUIDOrHeaders !== 'string'
        ? callKitUUIDOrHeaders
        : customHeaders;
    const actionKey = callKitUUID ?? TelnyxRTC.LEGACY_PENDING_ACTION_KEY;
    const targetCall = this.resolveCallKitTarget(callKitUUID, 'ringing');

    if (!callKitUUID && !targetCall && this.getActiveCalls().length > 1) {
      log.warn('[TelnyxRTC] Refusing ambiguous legacy CallKit answer with multiple calls');
      return;
    }

    log.debug('[TelnyxRTC] Queuing answer action from CallKit', { callKitUUID, headers });
    this.pendingEndActions.delete(actionKey);
    this.pendingAnswerActions.set(actionKey, headers);

    if (targetCall) {
      log.debug('[TelnyxRTC] Target call exists, answering immediately:', targetCall.callId);
      void this.executePendingAnswer(targetCall, actionKey);
    } else {
      log.debug('[TelnyxRTC] Target call not yet available; answer remains keyed for its invite');
    }
  }

  /**
   * Queue an end action for when the call invite arrives (matching iOS SDK behavior)
   * This should be called when the user ends from CallKit before the socket connection is established
   */
  public queueEndFromCallKit(callKitUUID?: string) {
    const normalizedUUID = callKitUUID ? this.normalizeCallIdentity(callKitUUID) : null;
    const actionKey = normalizedUUID ?? TelnyxRTC.LEGACY_PENDING_ACTION_KEY;
    const targetCall = this.resolveCallKitTarget(normalizedUUID);

    if (!normalizedUUID && !targetCall && this.getActiveCalls().length > 1) {
      log.warn('[TelnyxRTC] Refusing ambiguous legacy CallKit end with multiple calls');
      return;
    }

    log.debug('[TelnyxRTC] Queuing end action from CallKit', { callKitUUID: normalizedUUID });
    this.pendingAnswerActions.delete(actionKey);
    this.pendingEndActions.add(actionKey);

    if (targetCall) {
      log.debug('[TelnyxRTC] Target call exists, ending immediately:', targetCall.callId);
      this.executePendingEnd(targetCall, actionKey);
    } else {
      log.debug('[TelnyxRTC] Target call not yet available; end remains keyed for its invite');
    }
  }

  // Store push notification CallKit UUID for automatic linking
  private pushNotificationCallKitUUID: string | null = null;

  /**
   * Set the CallKit UUID for the expected push notification call (matching iOS SDK approach)
   * This should be called by CallKitHandler using the call_id from push notification metadata
   */
  public setPushNotificationCallKitUUID(uuid: string | null) {
    log.debug('[TelnyxRTC] Storing push notification CallKit UUID for automatic assignment:', uuid);
    this.pushNotificationCallKitUUID = uuid;
  }

  /**
   * Get the stored push notification CallKit UUID
   */
  public getPushNotificationCallKitUUID(): string | null {
    return this.pushNotificationCallKitUUID;
  }

  /**
   * Whether a live call with a different signaling ID already owns a CallKit UUID.
   * A reattached call keeps its signaling ID, so it can reclaim its own UUID.
   * @internal
   */
  public isCallKitUUIDOwnedByAnotherCall(uuid: string, callId: string): boolean {
    const normalizedUUID = this.normalizeCallIdentity(uuid);
    for (const call of this.calls.values()) {
      if (
        call.callId !== callId &&
        call.state !== 'ended' &&
        this.getCallKitIdentity(call) === normalizedUUID
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Execute pending answer action
   */
  private async executePendingAnswer(targetCall: Call, actionKey: string) {
    const pendingHeaders = this.pendingAnswerActions.get(actionKey);
    if (!pendingHeaders) {
      return;
    }

    try {
      log.debug('[TelnyxRTC] Executing pending answer action');

      // Convert Record<string, string> to { name: string; value: string }[] format
      const customHeaders = Object.entries(pendingHeaders).map(([name, value]) => ({
        name,
        value,
      }));

      // Use the answer method with custom headers
      await targetCall.answer(customHeaders);
      log.debug('[TelnyxRTC] Pending answer executed successfully');
    } catch (error) {
      log.error('[TelnyxRTC] Failed to execute pending answer:', error);
    } finally {
      this.pendingAnswerActions.delete(actionKey);
      this.resetPushContextIfActionsComplete();
    }
  }

  /**
   * Execute pending end action
   */
  private executePendingEnd(targetCall: Call, actionKey: string) {
    if (!this.pendingEndActions.has(actionKey)) {
      return;
    }

    try {
      log.debug('[TelnyxRTC] Executing pending end action');
      targetCall.hangup();
      log.debug('[TelnyxRTC] Pending end executed successfully');
    } catch (error) {
      log.error('[TelnyxRTC] Failed to execute pending end:', error);
    } finally {
      this.pendingEndActions.delete(actionKey);
      this.resetPushContextIfActionsComplete();
    }
  }

  /**
   * Reset pending action flags (matching iOS SDK resetPushVariables)
   * Also resets push flags so subsequent calls are not auto-answered.
   */
  private resetPushContextIfActionsComplete() {
    if (
      this.isCallFromPush &&
      this.pendingAnswerActions.size === 0 &&
      this.pendingEndActions.size === 0
    ) {
      log.debug('[TelnyxRTC] Resetting push flags after pending action executed');
      this.clearPushContext('push flow completed');
    }
  }

  private normalizeCallIdentity(callId: string): string {
    return callId.toLowerCase();
  }

  private getCallKitIdentity(call: Call): string {
    const callKitUUID = (call as any)._callKitUUID;
    return this.normalizeCallIdentity(callKitUUID || call.callId);
  }

  private resolveCallKitTarget(callKitUUID: string | null, requiredState?: string): Call | null {
    const candidates = this.getActiveCalls().filter(
      (call) => !requiredState || call.state === requiredState
    );

    if (callKitUUID) {
      return (
        candidates.find((call) => this.getCallKitIdentity(call) === callKitUUID) || null
      );
    }

    return candidates.length === 1 ? candidates[0] : null;
  }

  /**
   *
   * @returns A Promise that resolves when the connection is established.
   * @throws Error if the connection already exists or login fails.
   * @example
   * ```typescript
   * import { TelnyxRTC } from '@telnyx/react-native-voice-sdk';
   * const telnyxRTC = new TelnyxRTC({ loginToken: 'your_login_token' });
   * await telnyxRTC.connect();
   * console.log('Connected to Telnyx RTC');
   * ```
   * Connects to the Telnyx RTC service.
   * This method initializes the connection, logs in using the provided options,
   * and sets up the necessary event listeners.
   * It emits a 'telnyx.client.ready' event when the connection is successfully established.
   * If a connection already exists, it logs a warning and does not create a new connection.
   * If the login fails, it logs an error and throws an exception.
   * @see {@link ClientOptions} for the options that can be passed to the constructor.
   */
  public async connect() {
    return this.connectWithOfflineRetry(0);
  }

  /**
   * connect() with the offline retry chain. `retryDelayOffset` shifts the JS backoff when the
   * chain continues a network-loss recovery whose first delay already elapsed.
   */
  private async connectWithOfflineRetry(retryDelayOffset: number) {
    if (this.connection) {
      log.warn('A connection already exists. Please close it before creating a new one.');
      return;
    }

    this.observeV2AppLifecycle();
    this.v2Timeline?.connectCalled();
    const connectionGeneration = (this.connectionGeneration += 1);
    this.connectInFlightGeneration = connectionGeneration;
    try {
      await this.runConnect(connectionGeneration, retryDelayOffset);
    } finally {
      if (this.connectInFlightGeneration === connectionGeneration) this.connectInFlightGeneration = 0;
    }
  }

  private async runConnect(connectionGeneration: number, retryDelayOffset: number) {
    this.explicitDisconnectRequested = false;
    // Configure the current account before resuming a previously suspended owner. V2
    // failure is isolated from the signaling connection and never prevents login.
    const v2 = this.options.callReportV2;
    this.v2LoginRpcId = undefined;
    if (v2) {
      // JS loginStarted(type, resumeSessionId, rpcId): KMP emits login_started when the account
      // is configured, so the sessid this login resumes and the login frame's RPC id are
      // announced first (nextLogin precedes configure*); the login frame then uses that id.
      const loginRpcId = (this.v2LoginRpcId = uuid());
      const options = this.options;
      const auth = (async () => {
        const resumeSessionId = (options as { sessid?: string }).sessid
          || (await Promise.resolve().then(() => LoginHandler.persistedSessionId()).catch(() => null));
        // Reporting never blocks the login: a rejected login context only loses those two keys.
        await Promise.resolve()
          .then(() => v2.nextLogin(resumeSessionId, loginRpcId))
          .catch(() => log.warn('[CallReportV2] Login context rejected'));
        if (options.login && options.password) return v2.configureSip(options.login, options.password);
        if (options.login_token) return v2.configureToken(options.login_token);
      })();
      void auth.then(() => {
        if (this.connectionGeneration === connectionGeneration && !this.explicitDisconnectRequested) return v2.resumeTelemetry();
      }).catch(() => log.warn('[CallReportV2] Native resume rejected'));
    }
    log.debug('[TelnyxRTC] Starting connection process...');

    // Store login configuration for potential reconnection
    if ('login_token' in this.options) {
      this.tokenSessionConfig = this.options;
      log.debug('[TelnyxRTC] Stored token configuration for reconnection');
    } else if ('login' in this.options && 'password' in this.options) {
      this.credentialSessionConfig = this.options;
      log.debug('[TelnyxRTC] Stored credential configuration for reconnection');
    }

    // Ensure push state is loaded before proceeding with connection
    // This is critical for push notifications where state might be restored from AsyncStorage
    try {
      await this.loadPushState();
      log.debug('[TelnyxRTC] Push state loading completed before connection');
    } catch (error) {
      log.error('[TelnyxRTC] Failed to load push state before connection:', error);
    }

    this.throwIfConnectCanceled(connectionGeneration);

    // JS parity (BaseSession auto-reconnect; native #903 c069b635): a signaling socket that
    // never opens while NetInfo reports the host offline is retried with the JS backoff
    // (reconnectDelayMs), at most OFFLINE_RETRY_MAX_ATTEMPTS sockets per connect, each a real
    // connect attempt that ends as one socket_failed. The network coming back ends the pending
    // backoff at once. A failure while online rejects at once, as before.
    let offlineRetryArmed = false;
    let pushContextGeneration = this.pushContextGeneration;
    for (let socketTry = 1; ; socketTry += 1) {
      const offlineRetryWillRetry = () =>
        (offlineRetryArmed || this.networkOnline === false) &&
        socketTry < OFFLINE_RETRY_MAX_ATTEMPTS &&
        this.connectionGeneration === connectionGeneration &&
        !this.explicitDisconnectRequested;
      // Gap #2: socket attempts count per connect chain (reset once a login succeeds), and a
      // never-opened attempt is retried while the network-recovery window is open or the
      // offline retry chain continues.
      const v2Socket = {
        attempt: (this.v2SocketAttempts += 1),
        willRetry: () => this.reconnecting || offlineRetryWillRetry(),
        online: () => this.v2LastOnline,
        timeline: this.v2Timeline,
      };
      // Capture the push owned by this connection, not whichever push arrives while login awaits.
      pushContextGeneration = this.pushContextGeneration;
      try {
        // Use custom voice_sdk_id for push notifications (matching iOS SDK behavior)
        const pushVoiceSDKId = (this as any)._pushVoiceSDKId;
        if (this.isCallFromPush && pushVoiceSDKId) {
          log.debug(
            '[TelnyxRTC] Creating connection with push notification voice_sdk_id:',
            pushVoiceSDKId
          );
          if (__DEV__) {
            console.log(
              '[TelnyxRTC] RELEASE DEBUG - Creating connection with push notification voice_sdk_id:',
              pushVoiceSDKId
            );
          }
          this.connection = new Connection(pushVoiceSDKId, this.options.environment, this.options.callReportV2, v2Socket);
        } else {
          log.debug('[TelnyxRTC] Creating standard connection');
          if (__DEV__) {
            console.log(
              '[TelnyxRTC] RELEASE DEBUG - Creating standard connection, isCallFromPush:',
              this.isCallFromPush,
              'pushVoiceSDKId:',
              pushVoiceSDKId
            );
          }
          this.connection = new Connection(undefined, this.options.environment, this.options.callReportV2, v2Socket);
        }

        // Store reference to this client in the connection for CallKit UUID access
        this.connection._client = this;

        this.connection.callReportV2 = this.options.callReportV2;
        log.debug('[TelnyxRTC] Setting up connection event listeners');
        this.connection.addListener('telnyx.socket.message', this.onSocketMessage);
        // Socket error/close are propagated as `telnyx.client.error` so consumers
        // (e.g. SessionManager) can move to ERROR state and decide what to do
        // next, but we deliberately do NOT auto-reconnect from here. A previous
        // implementation triggered an internal reconnect on these events, which
        // raced against consumer-driven rebuilds (e.g. SessionManager rebuilding
        // on each VoIP push) and created parallel sessions the gateway then
        // `punt`-ed. Mid-call network changes are still handled by the NetInfo-
        // driven onNetworkUnavailable path. Pre-login failures are owned by the
        // initial connect() promise and ignored here.
        const v2Connection = this.connection;
        // A socket that never opened while the offline retry continues is owned by this connect:
        // it is retried, not surfaced as a client error.
        let socketOpened = false;
        this.connection.addListener('telnyx.socket.open', () => {
          socketOpened = true;
        });
        const retryOwnsFailure = () => !socketOpened && offlineRetryWillRetry();
        this.connection.addListener('telnyx.socket.error', (error) => {
          log.error('[TelnyxRTC] WebSocket connection error:', error);
          if (this.sessionId && !retryOwnsFailure()) {
            this.observeV2SocketLost(v2Connection);
            try {
              this.emit('telnyx.client.error', error as any);
            } catch {
              /* consumers may not be subscribed */
            }
          }
        });
        this.connection.addListener('telnyx.socket.close', () => {
          log.debug('[TelnyxRTC] WebSocket connection closed');
          if (this.sessionId && !retryOwnsFailure()) {
            this.observeV2SocketLost(v2Connection);
            try {
              this.emit('telnyx.client.error', new Error('WebSocket closed'));
            } catch {
              /* consumers may not be subscribed */
            }
          }
        });

        // Wait for WebSocket connection to be established
        if (!this.connection.isConnected) {
          log.debug('[TelnyxRTC] Waiting for WebSocket connection...');
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              reject(new Error('WebSocket connection timeout after 15 seconds'));
            }, 15000); // 15 second timeout

            const onOpen = () => {
              log.debug('[TelnyxRTC] WebSocket connection established');
              clearTimeout(timeout);
              this.connection!.removeListener('telnyx.socket.open', onOpen);
              this.connection!.removeListener('telnyx.socket.error', onError);
              this.connection!.removeListener('telnyx.socket.close', onClose);
              resolve();
            };

            const onError = (error: Event) => {
              log.error('[TelnyxRTC] WebSocket connection failed:', error);
              clearTimeout(timeout);
              this.connection!.removeListener('telnyx.socket.open', onOpen);
              this.connection!.removeListener('telnyx.socket.error', onError);
              this.connection!.removeListener('telnyx.socket.close', onClose);

              // Clear push-specific voice_sdk_id on connection failure to allow normal reconnection
              if ((this as any)._pushVoiceSDKId) {
                log.debug(
                  '[TelnyxRTC] Clearing push voice_sdk_id after connection failure to enable normal reconnection'
                );
                (this as any)._pushVoiceSDKId = null;
              }

              reject(new Error(`WebSocket connection failed: ${error.type}`));
            };

            const onClose = () => {
              log.debug('[TelnyxRTC] WebSocket connection closed during connection attempt');
              clearTimeout(timeout);
              this.connection!.removeListener('telnyx.socket.open', onOpen);
              this.connection!.removeListener('telnyx.socket.error', onError);
              this.connection!.removeListener('telnyx.socket.close', onClose);

              // Clear push-specific voice_sdk_id on connection close to allow normal reconnection
              if ((this as any)._pushVoiceSDKId) {
                log.debug(
                  '[TelnyxRTC] Clearing push voice_sdk_id after connection close to enable normal reconnection'
                );
                (this as any)._pushVoiceSDKId = null;
              }

              reject(new Error('WebSocket connection closed unexpectedly'));
            };

            this.connection!.addListener('telnyx.socket.open', onOpen);
            this.connection!.addListener('telnyx.socket.error', onError);
            this.connection!.addListener('telnyx.socket.close', onClose);
          });
        }
        break;
      } catch (error) {
        this.throwIfConnectCanceled(connectionGeneration);
        if (this.networkOnline === false) offlineRetryArmed = true;
        if (!offlineRetryWillRetry()) throw error;
        // Drop the failed socket (its socket_failed is already recorded) so the next try
        // starts a fresh Connection, then wait out the JS backoff.
        const failed = this.connection;
        this.connection = null;
        failed?.close();
        const delayMs = reconnectDelayMs(socketTry + retryDelayOffset);
        log.debug(
          `[TelnyxRTC] Offline: socket attempt ${socketTry} failed, retrying in ${delayMs}ms`
        );
        await this.waitOfflineRetry(delayMs);
        this.throwIfConnectCanceled(connectionGeneration);
      }
    }

    this.throwIfConnectCanceled(connectionGeneration);

    this.loginHandler = new LoginHandler(this.connection, this.sdkIdentity);
    this.keepAliveHandler = new KeepAliveHandler(this.connection);
    this.keepAliveHandler.start();

    // Set push notification flags only for the connection that is handling
    // the current push. A previous session id means this connect is a genuine
    // reconnect/reattach and may claim that session's identity.
    const isSessionReconnect = this.sessionId !== null;
    log.debug('[TelnyxRTC] Checking isCallFromPush flag:', this.isCallFromPush);
    if (this.isCallFromPush) {
      log.debug('[TelnyxRTC] Setting push notification flags for login');
      this.loginHandler.setAttachCall(true);
      this.loginHandler.setFromPush(true);
    } else {
      log.debug('[TelnyxRTC] Not a push connection, no push flags needed');
      this.loginHandler.setAttachCall(false);
      this.loginHandler.setFromPush(false);
    }
    this.loginHandler.setReconnecting(isSessionReconnect);

    log.debug('[TelnyxRTC] Attempting login...');
    log.debug(
      '[TelnyxRTC] Login will include push attach metadata only for this push, and sessid only when reconnecting'
    );

    const v2LoginRpcId = this.v2LoginRpcId;
    this.v2LoginRpcId = undefined;
    let nextSessionId: string | null;
    try {
      nextSessionId = await this.loginHandler.login(this.options, (sessionId) => {
        if (this.connectionGeneration === connectionGeneration) {
          this.sessionId = sessionId;
          // This is the server-confirmed login response, before clientReady/gateway.
          // Bind identity now so those typed events carry the real session IDs.
          if (sessionId && this.options.callReportV2) this.connection?.setCallReportV2Context(connectionGeneration, sessionId,
            this.options.login && this.options.password ? this.options.login.startsWith('gencred') ? 'gencred' : 'sip_credentials' : 'token');
        }
      }, v2LoginRpcId);
    } catch (error) {
      // Login failure definitively abandons this push flow. Do not leave its
      // voice_sdk_id or pending-call attach metadata for the next connect.
      if (this.connectionGeneration === connectionGeneration) {
        this.clearPushContext('login failed', pushContextGeneration);
      }
      throw error;
    }
    // Do not adopt a session id from a login that was cancelled mid-flight
    // (for example disconnect() while the request was pending); a later
    // connect must be treated as a fresh login, not a reconnect.
    this.throwIfConnectCanceled(connectionGeneration);
    this.sessionId = nextSessionId;
    if (!this.sessionId) {
      this.clearPushContext('login failed', pushContextGeneration);
      log.error('Login failed. Please check your credentials and try again.');
      throw new Error('Login failed. Please check your credentials and try again.');
    }

    if (this.options.callReportV2) {
      this.connection?.setCallReportV2Context(connectionGeneration, this.sessionId,
        this.options.login && this.options.password ? this.options.login.startsWith('gencred') ? 'gencred' : 'sip_credentials' : 'token');
    }
    log.debug('[TelnyxRTC] Login successful, session ID:', this.sessionId);
    this.v2SocketAttempts = 0;

    // Don't send attach call if we expect an invite to come through
    // The attach call is mainly for cases where the invite might be missed
    // Since we're connected and ready, we should receive the invite directly
    if (this.isCallFromPush && this.pushNotificationPayload) {
      log.debug(
        '[TelnyxRTC] Connection initiated by push notification - waiting for invite instead of sending attach call'
      );
      log.debug('[TelnyxRTC] Push payload ready for processing:', this.pushNotificationPayload);
    }

    // Process any pending invite that arrived during login (matching iOS SDK behavior)
    if (this.pendingInvite) {
      log.debug('[TelnyxRTC] Processing pending invite received during login (matches iOS SDK)');
      log.debug('[TelnyxRTC] Pending invite call ID:', this.pendingInvite.params.callID);
      const pendingInvite = this.pendingInvite;
      this.pendingInvite = null; // Clear the pending invite
      await this.processInvite(pendingInvite);
    } else {
      log.debug('[TelnyxRTC] No pending invites to process');
    }

    this.emit('telnyx.client.ready');
  }

  /**
   * Disconnects from the Telnyx RTC service.
   * This method closes the WebSocket connection and removes all event listeners.
   * If no connection exists, it logs a warning.
   * @example
   * ```typescript
   * import { TelnyxRTC } from '@telnyx/react-native-voice-sdk';
   * const telnyxRTC = new TelnyxRTC({ loginToken: 'your_login_token' });
   * await telnyxRTC.connect();
   * // ... use the TelnyxRTC instance ...
   * telnyxRTC.disconnect();
   * console.log('Disconnected from Telnyx RTC');
   * ```
   */
  public disconnect(fromReconnection: boolean = false) {
    this.connectionGeneration += 1;
    // A connect waiting out an offline backoff is now canceled: let it end at once.
    this.offlineRetryWake?.();

    if (!fromReconnection) {
      this.cancelOfflineRecovery();
      this.v2AppStateSubscription?.remove();
      this.v2AppStateSubscription = undefined;
      void this.options.callReportV2?.suspendTelemetry().catch(() => log.warn('[CallReportV2] Native suspend rejected'));
      this.stopActiveCallHealthCheckTimer();
      for (const call of this.calls.values()) {
        call.cancelRecovery('client-disconnect');
      }
      this.recoveryReattachGeneration += 1;
      this.explicitDisconnectRequested = true;
      this.recoveryReattachActive = false;
      this.reconnecting = false;
      this.v2SocketAttempts = 0;
    }

    this.cancelReconnectionTimer();

    // Clear stored configurations
    this.credentialSessionConfig = null;
    this.tokenSessionConfig = null;

    if (!this.connection) {
      log.warn('No connection exists.');
    } else {
      this.loginHandler?.cancelPendingLogin();
      this.connection.close({ closedByNetwork: this.networkLossTeardown });
      this.connection = null;
    }
    this.loginHandler = null;

    if (!fromReconnection) {
      log.debug('[TelnyxRTC] Disconnected due to reconnection process');
      this.removeAllListeners();
      try {
        this.netInfoSubscription?.();
      } catch (error) {
        log.warn('[TelnyxRTC] NetInfo subscription cleanup failed:', error);
      }

      // A fresh disconnect ends this session. A later connect must start a
      // new login without reusing the previous session identity.
      this.sessionId = null;
    }

    // Reset push flags on disconnect to ensure clean state for next connection
    // Preserve push-related flags during reconnection so they survive the disconnect
    if (!this.reconnecting) {
      this.pendingInvite = null;
      // Cancel any ongoing reconnection process
      this.reconnecting = false;
      log.debug('[TelnyxRTC] Reset push flags on disconnect');

      this.clearPushContext('disconnect');
    } else {
      log.debug('[TelnyxRTC] Preserving push flags due to ongoing reconnection');
    }

    log.warn('[TelnyxRTC] Disconnected from Telnyx RTC');
  }

  public get connected() {
    return this.connection !== null && this.connection.isConnected;
  }

  private throwIfConnectCanceled(connectionGeneration: number) {
    if (this.connectionGeneration !== connectionGeneration) {
      throw new Error('TelnyxRTC connection has been canceled');
    }
  }

  /**
   * Returns true only if the socket both claims to be connected AND has seen
   * live traffic within `maxIdleMs`. A socket that's idle longer than that
   * cannot be trusted after an iOS app freeze — the kernel may have killed
   * the TLS session without notifying the JS layer. Callers should treat a
   * non-fresh connection as dead and force a reconnect.
   */
  public isFresh(maxIdleMs: number = 30000): boolean {
    if (!this.connection || !this.connection.isConnected) return false;
    return this.connection.idleMs < maxIdleMs;
  }

  /**
   * Exposes the socket's idle duration for diagnostics / logging.
   */
  public get connectionIdleMs(): number {
    return this.connection ? this.connection.idleMs : Infinity;
  }

  private onSocketMessage = (msg: unknown) => {
    log.debug('[TelnyxRTC] Processing socket message:', redactSensitiveFields(msg));

    if (isByeEvent(msg)) {
      const reason = this.getCallTerminationReason(msg);
      const targetCall = this.getCall(msg.params.callID);
      if (targetCall) {
        // Match the native SDKs' client-level remote-ended callback. The Call
        // object will still consume this BYE and transition to `ended`.
        this.emit('telnyx.call.remoteEnded', this.getCallKitIdentity(targetCall), reason);
      } else {
        // A push can wake the app after the caller has already hung up. In
        // that race no Call object exists to consume the BYE.
        return this.handleRemoteCallEndedWithoutCall(msg, reason);
      }
    }

    if (isInviteEvent(msg)) {
      log.debug('[TelnyxRTC] Detected invite event, processing...');

      // Release debug console log: dev builds only so release builds log
      // nothing sensitive (VSDK-1316); dev payloads pass through
      // redactSensitiveFields (VSDK-1323).
      if (__DEV__) {
        console.log(
          '[TelnyxRTC] RELEASE DEBUG - Detected invite event, processing...',
          JSON.stringify(redactSensitiveFields(msg))
        );
      }

      return this.handleCallInvite(msg);
    }

    if (isAttachEvent(msg)) {
      log.debug('[TelnyxRTC] Detected attach event, processing...');
      if (__DEV__) {
        console.log(
          '[TelnyxRTC] RELEASE DEBUG - Detected attach event, processing...',
          JSON.stringify(redactSensitiveFields(msg))
        );
      }
      return this.handleCallAttach(msg);
    }

    if (isMediaEvent(msg)) {
      log.debug('[TelnyxRTC] Detected media event, processing...');
      if (__DEV__) {
        console.log(
          '[TelnyxRTC] RELEASE DEBUG - Detected media event, processing...',
          JSON.stringify(redactSensitiveFields(msg))
        );
      }
      return this.handleMediaEvent(msg);
    }

    if (isAnswerEvent(msg)) {
      log.debug('[TelnyxRTC] Detected answer event, processing...');
      if (__DEV__) {
        console.log(
          '[TelnyxRTC] RELEASE DEBUG - Detected answer event, processing...',
          JSON.stringify(redactSensitiveFields(msg))
        );
      }
      return this.handleCallAnswer(msg);
    }

    if (isCandidateEvent(msg)) {
      log.debug('[TelnyxRTC] Detected ICE candidate event, processing...');
      return this.handleCandidateEvent(msg);
    }

    if (isEndOfCandidatesEvent(msg)) {
      log.debug('[TelnyxRTC] Detected end-of-candidates event, processing...');
      return this.handleEndOfCandidatesEvent(msg);
    }

    // Check if this is an invite message that's not being detected
    if (msg && typeof msg === 'object' && (msg as any).method === TelnyxRTCMethod.INVITE) {
      // The warning stays enabled at the `warn` level in production builds, and
      // a malformed invite can still carry SDP with ICE credentials — redact the
      // copy before it reaches the log line (original object untouched).
      log.warn(
        '[TelnyxRTC] Received invite message but isInviteEvent returned false:',
        redactSensitiveFields(msg)
      );
    }

    return;
  };

  private getCallTerminationReason = (msg: ByeEvent): CallTerminationReason => ({
    cause: msg.params.cause,
    causeCode: msg.params.causeCode,
    sipCode: msg.params.sipCode,
    sipReason: msg.params.sipReason,
    sipCallId: msg.params.sip_call_id,
  });

  private handleRemoteCallEndedWithoutCall = (
    msg: ByeEvent,
    reason: CallTerminationReason
  ) => {
    const callKitUUID = this.pushNotificationCallKitUUID;
    const pushVoiceSDKId = (this as any)._pushVoiceSDKId;

    // Unknown BYEs can belong to calls from an earlier socket session. Only
    // bridge the event while an explicit PushKit call is awaiting its INVITE.
    if (!this.isCallFromPush || !callKitUUID) {
      log.debug('[TelnyxRTC] Ignoring BYE without a matching pre-INVITE push context', {
        callID: msg.params.callID,
      });
      return;
    }

    if (
      typeof pushVoiceSDKId === 'string' &&
      typeof msg.voice_sdk_id === 'string' &&
      this.normalizeCallIdentity(pushVoiceSDKId) !==
        this.normalizeCallIdentity(msg.voice_sdk_id)
    ) {
      log.debug('[TelnyxRTC] Ignoring pre-INVITE BYE from another push session', {
        callID: msg.params.callID,
      });
      return;
    }

    log.debug('[TelnyxRTC] Push call ended before INVITE arrived', {
      callID: msg.params.callID,
      callKitUUID,
      cause: msg.params.cause,
      causeCode: msg.params.causeCode,
    });

    if (this.pendingInvite?.params.callID === msg.params.callID) {
      this.pendingInvite = null;
    }
    this.pendingMediaEvents.delete(msg.params.callID);
    this.pendingTrickleEvents.delete(msg.params.callID);

    const actionKey = this.normalizeCallIdentity(callKitUUID);
    this.pendingAnswerActions.delete(actionKey);
    this.pendingEndActions.delete(actionKey);
    this.pendingAnswerActions.delete(TelnyxRTC.LEGACY_PENDING_ACTION_KEY);
    this.pendingEndActions.delete(TelnyxRTC.LEGACY_PENDING_ACTION_KEY);

    // Native iOS exposes this as onRemoteCallEnded and Android emits a normal
    // BYE terminal event. Preserve that general contract even though this
    // particular path has no Call object yet. Once an INVITE has created a
    // Call, commons can also run its existing state-listener teardown; both
    // consumers deliberately keep their cleanup idempotent.
    this.emit('telnyx.call.remoteEnded', callKitUUID, reason);

    this.clearPushContext('pre-INVITE BYE');
  };

  private handleCallInvite = async (msg: InviteEvent) => {
    log.debug('[TelnyxRTC] ====== HANDLING CALL INVITE ======');
    log.debug('[TelnyxRTC] Invite message:', redactSensitiveFields(msg));

    if (!this.connection) {
      log.error('[TelnyxRTC] No connection exists. Please connect first.');
      throw new Error('[TelnyxRTC] Cannot receive calls without connection.');
    }

    // If sessionId is not available yet (during login process), store the invite for later processing
    // This matches iOS SDK behavior for push notification invites received during connection
    if (!this.sessionId) {
      log.debug('[TelnyxRTC] Session ID not available yet, storing invite for later processing');
      this.pendingInvite = msg;
      return;
    }

    log.debug('[TelnyxRTC] Session ID available, processing invite immediately');
    await this.processInvite(msg);
  };

  private processInvite = async (msg: InviteEvent) => {
    log.debug('[TelnyxRTC] Processing invite with session ID:', this.sessionId);

    // If this is a push notification call and we have a stored CallKit UUID,
    // ensure it's available for the createInboundCall method
    if (this.isCallFromPush && this.pushNotificationCallKitUUID) {
      log.debug(
        '[TelnyxRTC] Push notification call - CallKit UUID will be automatically assigned during call creation:',
        this.pushNotificationCallKitUUID
      );
    }

    log.debug('[TelnyxRTC] Creating inbound call object');

    // Check if we have SDP from invite or from a pending media event
    let remoteSDP = msg.params.sdp;
    const pendingMediaEvent = this.pendingMediaEvents.get(msg.params.callID);

    if (!remoteSDP && pendingMediaEvent?.params.sdp) {
      log.debug('[TelnyxRTC] Using SDP from pending media event for early media/ringback');
      remoteSDP = pendingMediaEvent.params.sdp;
    }

    if (!remoteSDP) {
      log.warn(
        '[TelnyxRTC] No SDP available from invite or media event - call may not have early media'
      );
      // Use empty SDP as fallback - peer connection will handle this gracefully
      remoteSDP = '';
    }

    let incomingCall: Call;
    try {
      incomingCall = await Call.createInboundCall({
        connection: this.connection!,
        remoteSDP,
        sessionId: this.sessionId!,
        callId: msg.params.callID,
        telnyxLegId: msg.params.telnyx_leg_id,
        telnyxSessionId: msg.params.telnyx_session_id,
        options: {
          destinationNumber: msg.params.caller_id_number,
          peerConnectionOptions: {
            useTrickleIce: this.options.useTrickleIce,
            iceServers: this.options.iceServers,
          },
        },
        inviteCustomHeaders: msg.params.dialogParams?.custom_headers || null,
        debug: this.options.debug,
        enableQualityMetrics: this.options.enableQualityMetrics,
        callReportConfig: this.getCallReportConfig(),
        pushWhenActive: this.options.pushWhenActive,
        pushDeviceToken: this.options.pushNotificationDeviceToken,
        sdkIdentity: this.sdkIdentity,
        recoveryHooks: this.buildRecoveryHooks(),
      });
    } catch (error) {
      log.error('[TelnyxRTC] Failed to create inbound call:', error);
      if (__DEV__) {
        console.error('[TelnyxRTC] RELEASE DEBUG - createInboundCall error:', error);
      }
      return;
    }

    // Add to calls tracking (matches iOS SDK behavior)
    this.addCall(incomingCall);

    log.debug('[TelnyxRTC] Call state set to connecting after creation');

    // Clean up the pending media event since we've processed it
    if (pendingMediaEvent) {
      this.pendingMediaEvents.delete(msg.params.callID);
      log.debug('[TelnyxRTC] Cleaned up pending media event for call:', msg.params.callID);
    }

    log.debug('[TelnyxRTC] Call object created, checking for pending actions');

    // Set when a push action (`reject` / pendingEndAction) caused us to
    // hang up the incoming call before surfacing it. Used to suppress the
    // `telnyx.call.incoming` emission below — otherwise the consumer briefly
    // sees an "incoming" call that's already in `ended` state, flashing a
    // ringing screen for a call that's already dead.
    let rejectedByPushAction = false;

    // Check for pending actions from CallKit (matching iOS SDK behavior)
    if (this.isCallFromPush) {
      log.debug('[TelnyxRTC] This is a push notification call, checking pending actions');

      // Check if this call came from a notification Answer action
      const fromNotification = this.pushNotificationPayload?.from_notification;
      const action = this.pushNotificationPayload?.action;

      if (fromNotification) {
        log.debug('[TelnyxRTC] <Call came from >notification Answer button - auto-answering');
        // Auto-answer the call since user already pressed Answer button
        log.debug(
          '[TelnyxRTC] Auto-answering push notification call, current state:',
          incomingCall.state
        );
        if (action === 'answer') {
          this.observeV2CallAction(incomingCall.callId, 'answer');
          incomingCall.answer();
        } else if (action === 'reject') {
          this.observeV2CallAction(incomingCall.callId, 'decline');
          incomingCall.hangup();
          // Push action already rejected this call — bye was sent, the call
          // is in 'ended' state. Don't surface it to consumers as an
          // incoming call; otherwise the UI flashes a ringing screen for a
          // call that's already dead. Socket teardown for "user kills the
          // app afterwards" is handled by the consumer's app-backgrounded
          // path (mirroring the Android SDK's MainActivity.onStop disconnect
          // pattern), not here.
          rejectedByPushAction = true;
        }
        // Reset push flags immediately since the action was handled inline
        this.resetPushContextIfActionsComplete();
      } else {
        const callIdentity = this.getCallKitIdentity(incomingCall);
        const answerKey = this.pendingAnswerActions.has(callIdentity)
          ? callIdentity
          : this.pendingAnswerActions.has(TelnyxRTC.LEGACY_PENDING_ACTION_KEY)
            ? TelnyxRTC.LEGACY_PENDING_ACTION_KEY
            : null;
        const endKey = this.pendingEndActions.has(callIdentity)
          ? callIdentity
          : this.pendingEndActions.has(TelnyxRTC.LEGACY_PENDING_ACTION_KEY)
            ? TelnyxRTC.LEGACY_PENDING_ACTION_KEY
            : null;

        if (answerKey) {
          log.debug('[TelnyxRTC] Found pending answer action, executing...');
          // Execute pending answer asynchronously to allow call setup to complete first
          setTimeout(() => void this.executePendingAnswer(incomingCall, answerKey), 100);
        } else if (endKey) {
          log.debug('[TelnyxRTC] Found pending end action, executing...');
          setTimeout(() => this.executePendingEnd(incomingCall, endKey), 100);
          // Same reasoning as the inline `action === 'reject'` branch above —
          // we've decided to end this call before the user sees it.
          rejectedByPushAction = true;
        } else {
          log.debug('[TelnyxRTC] No pending actions to execute for push notification call');
          // No pending actions yet - keep isCallFromPush alive so that a
          // UUID-targeted CallKit action can resolve this call later.
        }
      }
    } else {
      log.debug('[TelnyxRTC] Not a push notification call, no pending actions to check');
    }

    if (rejectedByPushAction) {
      log.debug('[TelnyxRTC] Suppressing telnyx.call.incoming for call rejected via push action');
      return;
    }

    log.debug('[TelnyxRTC] Emitting telnyx.call.incoming event');
    this.emit('telnyx.call.incoming', incomingCall, msg);

    log.debug('[TelnyxRTC] Emitting legacy event bus notification');
    eventBus.emit('telnyx.notification', {
      type: 'callUpdate',
      call: incomingCall,
    });

    // The INVITE now owns the durable app-facing UUID. If no pre-INVITE
    // action is pending, the global push context is no longer needed and
    // must not leak into the next call.
    this.resetPushContextIfActionsComplete();

    log.debug('[TelnyxRTC] ====== CALL INVITE HANDLING COMPLETE ======');
  };

  private handleCallAttach = async (msg: AttachEvent) => {
    log.debug('[TelnyxRTC] ====== HANDLING CALL ATTACH ======');
    log.debug('[TelnyxRTC] Attach message:', redactSensitiveFields(msg));

    if (!this.connection) {
      log.error('[TelnyxRTC] No connection exists for attach.');
      return;
    }

    if (!this.sessionId) {
      log.error('[TelnyxRTC] No session ID available for attach.');
      return;
    }

    // Reset reconnecting state (like Android SDK onAttachReceived)
    this.reconnecting = false;
    this.cancelReconnectionTimer();

    // Gap #3 (JS attach recovery): the replaced leg goes `recovering` and ends network_lost
    // (sdk:attach-recovery) before the replacement leg opens its report for the same call id.
    const replaced = this.calls.get(msg.params.callID);
    if (replaced && typeof replaced.endV2ForAttachRecovery === 'function') {
      await replaced.endV2ForAttachRecovery().catch(() => undefined);
      if (!this.connection || !this.sessionId) return;
    }

    log.debug('[TelnyxRTC] Creating new call object from attach message');

    // Create new inbound call from attach message (like Android SDK)
    const attachedCall = await Call.createInboundCall({
      connection: this.connection!,
      remoteSDP: msg.params.sdp,
      sessionId: this.sessionId!,
      callId: msg.params.callID,
      telnyxLegId: msg.params.telnyx_leg_id,
      telnyxSessionId: msg.params.telnyx_session_id,
      options: {
        destinationNumber: msg.params.caller_id_number,
        peerConnectionOptions: {
          useTrickleIce: this.options.useTrickleIce,
          iceServers: this.options.iceServers,
          // One-shot relay-only override (VSDK-679): when the pre-failure
          // candidate evidence explicitly reports a VPN, force the replacement
          // call's media through a TURN relay once, then clear the evidence so
          // normal reattaches are not affected.
          ...(this.consumeRelayOverride(msg.params.callID) ? { iceTransportPolicy: 'relay' as const } : {}),
        },
      },
      inviteCustomHeaders: msg.params.dialogParams?.custom_headers || null,
      initialState: 'connecting', // Set initial state to connecting
      isReattach: true,
      debug: this.options.debug,
      enableQualityMetrics: this.options.enableQualityMetrics,
      callReportConfig: this.getCallReportConfig(),
      pushWhenActive: this.options.pushWhenActive,
      pushDeviceToken: this.options.pushNotificationDeviceToken,
      sdkIdentity: this.sdkIdentity,
      recoveryHooks: this.buildRecoveryHooks(),
    });

    // Add to calls tracking (matches iOS SDK behavior)
    this.addCall(attachedCall);

    try {
      await attachedCall.answerAttach();
      log.debug('[TelnyxRTC] AnswerAttach completed successfully');
    } catch (error) {
      log.error('[TelnyxRTC] Failed to execute answerAttach:', error);
      attachedCall.disposePeer();
      this.removeCall(attachedCall.callId);
      this.emit(
        'telnyx.client.error',
        error instanceof Error ? error : new Error(String(error))
      );
      return;
    }

    log.debug('[TelnyxRTC] Emitting telnyx.call.reattached event for reattached call');
    log.debug(
      '[TelnyxRTC] Listeners for telnyx.call.reattached:',
      this.listenerCount('telnyx.call.reattached')
    );
    this.emit('telnyx.call.reattached', attachedCall, msg);

    log.debug('[TelnyxRTC] Emitting legacy event bus notification for reattached call');
    eventBus.emit('telnyx.notification', {
      type: 'callUpdate',
      call: attachedCall,
    });

    log.debug('[TelnyxRTC] ====== CALL ATTACH HANDLING COMPLETE ======');
  };

  private handleMediaEvent = (msg: MediaEvent) => {
    log.debug('[TelnyxRTC] ====== HANDLING MEDIA EVENT ======');
    log.debug('[TelnyxRTC] Media message:', redactSensitiveFields(msg));

    const callID = msg.params.callID;
    const sdp = msg.params.sdp;
    const audio = msg.params.audio;
    const video = msg.params.video;
    const target = msg.params.target || 'remote';

    log.debug(`[TelnyxRTC] Media event for call ${callID}:`, {
      sdp: sdp ? 'present' : 'not present',
      audio,
      video,
      target,
    });

    // Store media event for later use (in case invite comes after)
    this.pendingMediaEvents.set(callID, msg);

    // Look up the call by ID from our calls dictionary
    const targetCall = this.getCall(callID);
    if (targetCall) {
      log.debug('[TelnyxRTC] Found call in tracking, applying media changes');
      targetCall.markV2Timing?.('telnyx-rtc-media');

      // If media event has SDP, handle early media setup
      if (sdp) {
        log.debug('[TelnyxRTC] Media event contains SDP - setting up early media/ringback');
        targetCall.handleEarlyMedia(sdp);
      }

      // Apply audio/video changes if specified
      if (audio !== undefined || video !== undefined) {
        targetCall.handleMediaUpdate({
          audio,
          video,
          target,
        });
      }
    } else {
      log.debug('[TelnyxRTC] No call found for callID, storing media event for later processing');
      // Media event received before invite - this is valid and expected for early media
    }

    // Always emit the media event for applications to handle
    log.debug('[TelnyxRTC] Emitting telnyx.media.received event');
    this.emit('telnyx.media.received', msg);

    log.debug('[TelnyxRTC] ====== MEDIA EVENT HANDLING COMPLETE ======');
  };

  private handleCallAnswer = (msg: AnswerEvent) => {
    log.debug('[TelnyxRTC] ====== HANDLING CALL ANSWER ======');
    log.debug('[TelnyxRTC] Answer message:', redactSensitiveFields(msg));

    const callID = msg.params.callID;
    const sdp = msg.params.sdp;

    log.debug(`[TelnyxRTC] Answer event for call ${callID}:`, {
      sdp: sdp ? 'present' : 'not present',
    });

    // Look up the call by ID from our calls dictionary
    const targetCall = this.getCall(callID);
    if (targetCall) {
      log.debug('[TelnyxRTC] Found call in tracking, processing answer');

      // Store custom headers from the ANSWER message
      targetCall.markV2Timing?.('telnyx-rtc-answer');
      targetCall.answerCustomHeaders = msg.params.dialogParams?.custom_headers || null;

      // Extract Telnyx IDs from answer event params (for outbound flows)
      if (msg.params.telnyx_call_control_id) {
        targetCall.telnyxCallControlId = msg.params.telnyx_call_control_id;
      }
      if (msg.params.telnyx_leg_id) {
        targetCall.telnyxLegId = msg.params.telnyx_leg_id;
      }
      if (msg.params.telnyx_session_id) {
        targetCall.telnyxSessionId = msg.params.telnyx_session_id;
      }

      // If answer event has SDP, set it as remote description
      if (sdp) {
        log.debug('[TelnyxRTC] Answer event contains SDP - setting as remote description');
        targetCall.handleRemoteAnswer(sdp);
      } else {
        log.debug('[TelnyxRTC] Answer event has no SDP - assuming SDP was handled via media event');
      }

      // Transition call to active state
      log.debug('[TelnyxRTC] Setting call state to active');
      targetCall.setActive();

      // Emit the answer event for applications to handle
      log.debug('[TelnyxRTC] Emitting telnyx.call.answered event');
      this.emit('telnyx.call.answered', targetCall, msg);
    } else {
      log.warn('[TelnyxRTC] No call found for callID in answer event');
    }

    if (msg.id != null) {
      this.connection.send({
        id: msg.id,
        jsonrpc: '2.0',
        result: { method: 'telnyx_rtc.answer' },
      });
    }

    log.debug('[TelnyxRTC] ====== CALL ANSWER HANDLING COMPLETE ======');
  };

  private handleCandidateEvent = (msg: CandidateEvent) => {
    const callID = getCallIdFromTrickleParams(msg.params);
    if (!callID) {
      log.warn('[TelnyxRTC] Candidate event missing call ID');
      return;
    }

    const targetCall = this.getCall(callID);
    if (!targetCall) {
      log.debug('[TelnyxRTC] Queueing ICE candidate event until call is tracked');
      this.queuePendingTrickleEvent(callID, { type: 'candidate', msg });
      return;
    }

    targetCall.handleRemoteCandidate({
      candidate: msg.params.candidate,
      sdpMid: msg.params.sdpMid,
      sdpMLineIndex: msg.params.sdpMLineIndex,
    });
  };

  private handleEndOfCandidatesEvent = (msg: EndOfCandidatesEvent) => {
    const callID = getCallIdFromTrickleParams(msg.params);
    if (!callID) {
      log.warn('[TelnyxRTC] End-of-candidates event missing call ID');
      return;
    }

    const targetCall = this.getCall(callID);
    if (!targetCall) {
      log.debug('[TelnyxRTC] Queueing end-of-candidates event until call is tracked');
      this.queuePendingTrickleEvent(callID, { type: 'endOfCandidates', msg });
      return;
    }

    targetCall.handleRemoteEndOfCandidates();
  };

  /**
   * Call Report V2: one `network_changed` observation per NetInfo state.
   * Offline hosts report `network_type: "none"`; unrecognized connection
   * types collapse to `unknown` on the bridge.
   */
  private observeV2NetworkState(state: NetInfoState, initial: boolean): void {
    const owner = this.options.callReportV2;
    if (!owner) return;
    const online = state.isConnected === true && state.isInternetReachable !== false;
    const canonical = new Set(['cellular', 'wifi', 'ethernet', 'vpn']);
    const networkType = online
      ? (typeof state.type === 'string' && canonical.has(state.type) ? state.type : 'unknown')
      : 'none';
    const input = {
      networkType,
      online,
      ...(initial ? { initial: true } : {}),
      ...(online && typeof state.type === 'string' && state.type.length > 0 ? { connectionType: state.type } : {}),
      trigger: 'netinfo',
      timestamp: new Date().toISOString(),
    };
    // B1 (JS parity): while calls are up the change is call-scoped, one record
    // per call with an open V2 report; otherwise it is SDK-wide.
    let scoped = false;
    for (const call of Array.from(this.calls.values())) {
      if (typeof call.observeV2NetworkChanged === 'function' && call.observeV2NetworkChanged(input)) scoped = true;
    }
    // B2: the transition to offline is JS NETWORK_OFFLINE (48001), once per transition.
    const wentOffline = !online && this.v2LastOnline !== false;
    this.v2LastOnline = online;
    if (wentOffline) this.observeV2SessionError('48001');
    if (scoped) return;
    void owner.reportNetworkChanged(input).catch(() => log.warn('[CallReportV2] Network fact rejected'));
  }

  /**
   * B2: a coded session error (JS error registry) recorded on every call with an
   * open V2 report, so each call's errors[] carries it like the native Android
   * netloss contract. Without a live call nothing is reported: the bridge's
   * error fact is call-scoped.
   */
  private observeV2SessionError(code: V2SessionErrorCode): void {
    if (!this.options.callReportV2) return;
    for (const call of Array.from(this.calls.values())) {
      if (typeof call.observeV2SessionError === 'function') call.observeV2SessionError(code);
    }
  }

  /**
   * B2: an established signaling socket was lost (JS WEBSOCKET_ERROR, 45002):
   * reported once per connection, whether the socket failed on its own or the
   * network-loss teardown closed it.
   */
  private observeV2SocketLost(connection: object | null): void {
    if (!connection || this.v2LostConnection === connection) return;
    this.v2LostConnection = connection;
    this.observeV2SessionError('45002');
  }

  private onNetInfoStateChange = (state: NetInfoState) => {
    log.debug(`[TelnyxRTC] Network state changed:`, {
      isConnected: state.isConnected,
      isInternetReachable: state.isInternetReachable,
      type: state.type,
      details: state.details,
    });
    this.networkOnline = netInfoOnline(state);
    this.observeV2NetworkState(state, false);
    // Offline retry: the network is back, so the pending socket attempt runs now
    // (native #903: onNetworkAvailable cancels the pending attempt and connects at once).
    if (this.networkOnline === true) this.offlineRetryWake?.();

    // Handle complete network loss
    if (state.isInternetReachable === false || state.isConnected === false) {
      log.debug('[TelnyxRTC] Network completely unavailable');
      this.onNetworkUnavailable();
      return;
    }

    // Handle network type changes (WiFi <-> Cellular transitions)
    if (this.lastNetworkType && this.lastNetworkType !== state.type) {
      // Update last known network type
      this.lastNetworkType = state.type;
      log.debug(`[TelnyxRTC] Network type changed: ${this.lastNetworkType} -> ${state.type}`);
      this.onNetworkTypeChanged(state);

      return;
    }

    // Handle network becoming available after being unavailable
    if (state.isInternetReachable === true && this.reconnecting) {
      this.onNetworkAvailable();
    }
  };

  /**
   * Handles network type changes (WiFi <-> Cellular transitions)
   * These transitions can disrupt WebRTC connections even when internet remains reachable
   */
  private onNetworkTypeChanged(state: NetInfoState) {
    log.debug('[TelnyxRTC] Network type changed - checking connection stability');

    // Give the network transition a moment to stabilize before checking connection
    if (state.isInternetReachable && this.reconnecting) {
      log.debug('[TelnyxRTC] Network type change detected - triggering proactive reconnection');
      this.onNetworkAvailable();
    } else if (!state.isInternetReachable && !this.reconnecting) {
      log.debug(
        '[TelnyxRTC] Network type change led to loss of connectivity - starting reconnection process'
      );
      this.onNetworkUnavailable();
    } else if (state.isInternetReachable) {
      log.debug(
        '[TelnyxRTC] Network type change detected - simulating brief network loss for reconnection'
      );
      this.onNetworkUnavailable();
      setTimeout(() => {
        this.onNetworkAvailable();
      }, 1500); // 1.5 seconds delay
    }
  }

  /**
   * Handles network becoming unavailable
   * Matches Android SDK behavior: disconnect calls and start reconnection
   */
  private onNetworkUnavailable() {
    if (this.reconnecting) {
      log.debug('[TelnyxRTC] Already in reconnection process, ignoring network unavailable event');
      return;
    }

    // A connect still waiting for its first socket has nothing to tear down: its offline
    // retry owns the failure (JS: the socket fails and auto-reconnect retries). Cancelling it
    // here would leave a connect started offline without any session once the network returns.
    if (
      this.connectInFlightGeneration !== 0 &&
      this.connectInFlightGeneration === this.connectionGeneration &&
      !this.connection?.isConnected &&
      !this.hasActiveCalls
    ) {
      log.debug('[TelnyxRTC] Network unavailable before the socket opened - the connect retries');
      return;
    }

    log.debug('[TelnyxRTC] Network unavailable - starting reconnection process');
    this.reconnecting = true;

    // B2: the teardown below drops an established socket (45002), recorded before
    // the calls go recovering, like the Android drop (socket_closed + 45002).
    if (this.connection?.isConnected) this.observeV2SocketLost(this.connection);

    // Disconnect active calls (similar to Android SDK)
    // Update all active calls to dropped state due to network loss
    // Use Array.from to avoid mutation during iteration
    for (const call of Array.from(this.calls.values())) {
      if (call.state !== 'ended' && call.state !== 'dropped') {
        log.debug(`[TelnyxRTC] Updating call ${call.callId} state to dropped due to network loss`);
        call.setDropped();
      }
    }

    // Start reconnection timeout timer
    this.startReconnectionTimer();

    // Disconnect existing connection (this clears the connection and handlers).
    // The teardown is caused by connectivity loss, so the V2 socket_closed record
    // reports closed_by network rather than client.
    this.networkLossTeardown = true;
    try {
      this.disconnect(true);
    } finally {
      this.networkLossTeardown = false;
    }

    // Dispose peer connections for all tracked calls
    // Use Array.from to avoid mutation during iteration
    for (const call of Array.from(this.calls.values())) {
      call.disposePeer();
    }

    // JS parity (native #903 c069b635): while offline, keep making real connect attempts with
    // the JS backoff instead of waiting for NetInfo to report the network back.
    if (this.networkOnline === false) this.scheduleOfflineRecovery();
  }

  /**
   * Arms the offline recovery: after JS reconnectDelay(1) one connect runs while the
   * reconnection window is still open and the host still offline; its offline retry chain
   * continues the backoff. The network coming back first takes the normal reconnect path.
   */
  private scheduleOfflineRecovery() {
    if (this.offlineRecoveryHandle || this.offlineRecoveryActive) return;
    this.offlineRecoveryHandle = setTimeout(() => {
      this.offlineRecoveryHandle = null;
      void this.runOfflineRecovery();
    }, reconnectDelayMs(1));
  }

  private cancelOfflineRecovery() {
    if (this.offlineRecoveryHandle) {
      clearTimeout(this.offlineRecoveryHandle);
      this.offlineRecoveryHandle = null;
    }
  }

  private async runOfflineRecovery() {
    if (
      !this.reconnecting ||
      this.offlineRecoveryActive ||
      this.connectInFlightGeneration !== 0 ||
      this.explicitDisconnectRequested ||
      this.connection ||
      this.networkOnline !== false
    ) {
      return;
    }
    this.offlineRecoveryActive = true;
    try {
      log.debug('[TelnyxRTC] Offline - attempting reconnection with backoff');
      await this.connectWithOfflineRetry(1);
      log.debug('[TelnyxRTC] Offline recovery: reconnection and relogin successful');
      this.reconnecting = false;
      this.cancelReconnectionTimer();
    } catch (error) {
      log.debug('[TelnyxRTC] Offline recovery attempt ended:', error);
    } finally {
      this.offlineRecoveryActive = false;
    }
  }

  /** Waits `delayMs` of offline backoff, or less when the network returns or the connect is canceled. */
  private waitOfflineRetry(delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.offlineRetryWake === done) this.offlineRetryWake = null;
        resolve();
      };
      const timer = setTimeout(done, delayMs);
      this.offlineRetryWake = done;
    });
  }

  /**
   * Handles network becoming available
   * Triggers immediate reconnection attempt
   */
  private onNetworkAvailable() {
    log.debug('[TelnyxRTC] Network available - attempting immediate reconnection');
    this.attemptReconnection();
  }

  /**
   * Attempts to reconnect to the socket and relogin
   * disconnect -> connect -> login
   */
  private async attemptReconnection() {
    if (!this.reconnecting) {
      log.debug('[TelnyxRTC] Not in reconnection state, skipping reconnection attempt');
      return;
    }

    if (this.offlineRecoveryActive) {
      // The offline recovery connect owns this reconnect: its pending attempt runs now.
      log.debug('[TelnyxRTC] Network available - offline recovery connect continues');
      this.offlineRetryWake?.();
      return;
    }
    this.cancelOfflineRecovery();

    this.reconnecting = false;

    try {
      log.debug('[TelnyxRTC] Starting reconnection process...');

      // Connect (this will create new connection and login)
      await this.connect();

      log.debug('[TelnyxRTC] Reconnection and relogin successful');
      this.cancelReconnectionTimer();

      // If there was an active call, the attach message will be handled in onAttachReceived
      log.debug('[TelnyxRTC] Waiting for attach message to reestablish call...');
    } catch (error) {
      log.error('[TelnyxRTC] Reconnection attempt failed:', error);
    }
  }

  // --- Active-call ICE restart recovery (VSDK-679) ---

  /**
   * Recovery hooks injected into every call created by this client.
   * They let the per-call recovery coordinator see client reconnect state,
   * request the one reconnect/register/reattach fallback, and hand over the
   * one-shot relay override captured from the recovering call's stats.
   */
  private buildRecoveryHooks(): CallRecoveryHooks {
    return {
      isClientReconnecting: () => this.reconnecting || this.recoveryReattachActive,
      performReattachFallback: (callId: string) =>
        this.performReattachFallbackForRecovery(callId),
      captureCandidateEvidence: (evidence: CandidateEvidence) => {
        if (evidence.callId) {
          this.recoveryCandidateEvidenceByCallId.set(evidence.callId, evidence);
        }
      },
    };
  }

  /**
   * Consume the one-shot relay override captured during recovery. Returns
   * true only when the pre-failure candidate evidence explicitly reports a
   * VPN network; without evidence recovery fails closed (no override).
   */
  private consumeRelayOverride(callId: string): boolean {
    const evidence = this.recoveryCandidateEvidenceByCallId.get(callId);
    this.recoveryCandidateEvidenceByCallId.delete(callId);

    if (evidence?.localNetworkType === 'vpn' && evidence.localCandidateType !== 'relay') {
      log.debug(
        '[TelnyxRTC] Applying one-shot relay-only override to reattached call (VPN evidence)'
      );
      return true;
    }
    return false;
  }

  private failRecoveryReattach(callId: string, recoveringCall?: Call): void {
    const call = recoveringCall ?? this.calls.get(callId);
    if (!call) {
      return;
    }
    log.warn(`[TelnyxRTC] Recovery fallback exhausted for call ${callId}`);
    if (this.calls.get(callId) === call) {
      this.removeCall(callId);
    }
    call.endForReconnectionTimeout();
    this.emit('telnyx.client.error', new Error(`Recovery reattach failed for call ${callId}`));
  }

  /**
   * Client-owned fallback for a failed ICE restart recovery: one
   * reconnect/register/reattach cycle, mirroring onNetworkUnavailable's
   * teardown. Resolves `true` only when the backend attach for the
   * recovering call (`callId`) was received within the reconnection window
   * (replacement call initiated); an attach for any other call is ignored.
   */
  private performReattachFallbackForRecovery(callId: string): Promise<boolean> {
    if (this.recoveryReattachActive || this.reconnecting || this.explicitDisconnectRequested) {
      log.debug('[TelnyxRTC] Recovery fallback skipped: a reconnect flow is already running or disconnected');
      return Promise.resolve(false);
    }

    const recoveryGeneration = this.recoveryReattachGeneration;
    // Keep the original Call as the reporting owner. A successful ATTACH
    // replaces the entry in `calls`, while disposePeer() deliberately cancels
    // this Call's recovery monitor before the client-owned attempt settles.
    const recoveringCall = this.calls.get(callId);
    this.recoveryReattachActive = true;
    // Reuse the existing reconnect-flow guard semantics: keeps push flags and
    // listeners intact while the teardown runs, and signals reconnecting to
    // any other call's recovery coordinator for the duration of the window.
    this.reconnecting = true;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const isCurrent = () =>
        !this.explicitDisconnectRequested &&
        recoveryGeneration === this.recoveryReattachGeneration;
      // Only the recovering call's replacement attach settles the fallback:
      // in a multi-call session the first `telnyx.call.reattached` event may
      // belong to another call, and settling on it would report recovery for
      // a call that never received a replacement attach.
      const onReattach = (attachedCall: Call) => {
        if (!isCurrent()) {
          log.debug('[TelnyxRTC] Recovery fallback: ignoring stale reattach after cancellation');
          settle(false, { silent: true });
          return;
        }
        if (attachedCall?.callId !== callId) {
          log.debug(
            `[TelnyxRTC] Recovery fallback: ignoring reattach for call ${attachedCall?.callId}, waiting for ${callId}`
          );
          return;
        }
        settle(true);
      };
      const timer = setTimeout(() => {
        log.debug('[TelnyxRTC] Recovery fallback: reattach window expired');
        settle(false, { silent: !isCurrent() });
      }, TelnyxRTC.RECONNECT_TIMEOUT);
      const settle = (value: boolean, options: { silent?: boolean } = {}) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.removeListener('telnyx.call.reattached', onReattach);
        this.reconnecting = false;
        this.recoveryReattachActive = false;
        if (!options.silent) {
          recoveringCall?.reportRecoveryReattachOutcome(value);
        }
        if (!value && !options.silent) {
          this.failRecoveryReattach(callId, recoveringCall);
        }
        resolve(value);
      };
      this.addListener('telnyx.call.reattached', onReattach);

      void (async () => {
        log.debug('[TelnyxRTC] Recovery fallback: running one reconnect/register/reattach cycle');
        try {
          if (!isCurrent()) {
            log.debug('[TelnyxRTC] Recovery fallback: cancelled before reconnect teardown');
            settle(false, { silent: true });
            return;
          }
          await this.disconnect(true);
          // Mirror onNetworkUnavailable's peer teardown before the reconnect:
          // the attach creates replacement Call objects keyed by the same call
          // ids, so the old peers (with live microphone tracks) and their
          // per-call state listeners must be disposed first. Disposing the peer
          // also cancels the (now obsolete) per-call recovery coordinators;
          // recovering calls are replaced by the attach itself. Without this,
          // a stale old-call listener could remove the replacement call from
          // tracking when a consumer hangs up via the old Call reference.
          for (const [trackedCallId, call] of Array.from(this.calls.entries())) {
            const stateListener = this.callStateListeners.get(trackedCallId);
            if (stateListener) {
              call.off('telnyx.call.state', stateListener);
              this.callStateListeners.delete(trackedCallId);
            }
            call.disposePeer();
          }
          if (!isCurrent()) {
            log.debug('[TelnyxRTC] Recovery fallback: cancelled before reconnect');
            settle(false, { silent: true });
            return;
          }
          await this.connect();
          if (!isCurrent()) {
            log.debug('[TelnyxRTC] Recovery fallback: cancelled after reconnect');
            settle(false, { silent: true });
            return;
          }
          log.debug('[TelnyxRTC] Recovery fallback: reconnected, waiting for backend attach');
        } catch (error) {
          if (!isCurrent()) {
            log.debug('[TelnyxRTC] Recovery fallback: cancelled after async error');
            settle(false, { silent: true });
            return;
          }
          log.error('[TelnyxRTC] Recovery fallback: reconnect failed', error);
          settle(false);
        }
      })();
    });
  }

  /**
   * Starts the reconnection timeout timer
   */
  private startReconnectionTimer() {
    log.debug('[TelnyxRTC] Starting reconnection timeout timer');
    this.cancelReconnectionTimer();

    this.reconnectionTimeoutHandle = setTimeout(() => {
      if (this.reconnecting) {
        log.error('[TelnyxRTC] Reconnection timeout reached');
        this.reconnecting = false;

        // Calls still reconnecting now end (JS/Android parity: the recovery
        // give-up is network_lost RECOVERY_ON_TIMER_EXPIRE/102), and calls that
        // never saw a reattach during the window end the same way.
        for (const call of Array.from(this.calls.values())) {
          if (call.state === 'dropped') {
            call.endForReconnectionTimeout();
          } else if (call.state !== 'ended') {
            log.debug(`[TelnyxRTC] Call ${call.callId} failed due to reconnection timeout`);
            call.setDropped();
          }
        }
      }
    }, TelnyxRTC.RECONNECT_TIMEOUT);
  }

  /**
   * Cancels the reconnection timeout timer
   */
  private cancelReconnectionTimer() {
    if (this.reconnectionTimeoutHandle) {
      clearTimeout(this.reconnectionTimeoutHandle);
      this.reconnectionTimeoutHandle = null;
    }
  }

  /**
   * Set a call to connecting state (used for push notification calls when answered via CallKit)
   * @param callId The ID of the call to set to connecting state
   */
  public setCallConnecting(callId: string): void {
    const targetCall = this.getCall(callId);
    if (targetCall) {
      log.debug('[TelnyxRTC] Setting call to connecting state:', callId);
      targetCall.setConnecting();
    } else {
      log.warn('[TelnyxRTC] Could not find call to set connecting:', callId);
    }
  }

  /**
   * Disables push notifications for the current logged-in user.
   * Push notifications are enabled by default after login.
   * Sends a 'telnyx_rtc.disable_push_notification' message via the socket,
   * matching the Android SDK's disablePushNotification() behavior.
   */
  public disablePushNotification(): void {
    const storedConfig = this.credentialSessionConfig || this.tokenSessionConfig;
    if (!storedConfig) {
      log.warn('[TelnyxRTC] No stored session config, cannot disable push notifications');
      return;
    }

    if (!this.connection) {
      log.warn('[TelnyxRTC] No active connection, cannot disable push notifications');
      return;
    }

    const pushToken = this.options.pushNotificationDeviceToken || '';
    const userAgent = {
      push_device_token: pushToken,
      push_notification_provider: Platform.OS,
    };

    let params: any;
    if ('login_token' in storedConfig && storedConfig.login_token) {
      params = {
        login_token: storedConfig.login_token,
        'User-Agent': userAgent,
      };
    } else {
      params = {
        user: storedConfig.login,
        'User-Agent': userAgent,
      };
    }

    const disablePushMessage = {
      id: uuid(),
      jsonrpc: '2.0',
      method: TelnyxRTCMethod.DISABLE_PUSH_NOTIFICATION,
      params,
    };

    log.debug('[TelnyxRTC] Sending disable push notification message');
    this.connection.send(disablePushMessage);
  }

  private getCallReportConfig(): CallReportConfig {
    return {
      enableCallReports:
        this.options.enableCallReports ?? DEFAULT_CALL_REPORT_CONFIG.enableCallReports,
      callReportInterval:
        this.options.callReportInterval ?? DEFAULT_CALL_REPORT_CONFIG.callReportInterval,
      callReportLogLevel:
        this.options.callReportLogLevel ?? DEFAULT_CALL_REPORT_CONFIG.callReportLogLevel,
      callReportMaxLogEntries:
        this.options.callReportMaxLogEntries ?? DEFAULT_CALL_REPORT_CONFIG.callReportMaxLogEntries,
    };
  }
}
