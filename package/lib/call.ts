import { EventEmitter } from 'eventemitter3';
import log from 'loglevel';
import uuid from 'uuid-random';
import type { CallOptions } from './call-options';
import { Connection } from './connection';
import type { AnswerEvent, ByeEvent, RingingEvent } from './messages/call';
import {
  createAnswerMessage,
  createCandidateMessage,
  createDTMFRequest,
  createEndOfCandidatesMessage,
  createHangupRequest,
  createInviteMessage,
  createModifyCallRequest,
  createUpdateMediaRequest,
  isAnswerEvent,
  isByeEvent,
  isDTMFResponse,
  isInviteACKMessage,
  isJsonRpcErrorMessage,
  isModifyCallAnswer,
  isRingingEvent,
  isUpdateMediaAnswer,
} from './messages/call';
import { TelnyxRTCMethod } from './messages/methods';
import { SignalingHealthMonitor } from './signaling-health-monitor';
import type { CandidateEvidence } from './signaling-health-monitor';
import { createAttachMessage } from './messages/attach';
import { Peer } from './peer';
import type { TrickleIceCandidate } from './peer';
import {
  prepareTrickleSdp,
  normalizeRemoteCandidateString,
  cleanCandidateString,
} from './sdp-utils';
import { WebRTCReporter } from './webrtc-reporter';
import { CallReportCollector } from './call-report-collector';
import type { CallReportConfig, CallReportSummary } from './call-report-models';
import { DEFAULT_CALL_REPORT_CONFIG } from './call-report-models';
import { QualityMetricsCollector } from './quality-metrics-collector';
import { OutboundAudioMonitor, readAudioPacketCounts } from './outbound-audio-monitor';
import type { OutboundAudioStall } from './outbound-audio-monitor';
import type { CallQualityMetrics } from './quality-metrics';
import { CALL_REPORT_ID, VOICE_SDK_ID } from './global';
import { DEFAULT_SDK_IDENTITY, type SDKIdentity } from './env';

type CallEvents = {
  'telnyx.call.state': (call: Call, state: CallState) => void;
  'telnyx.call.qualityMetrics': (metrics: CallQualityMetrics) => void;
  'telnyx.call.outboundAudioStalled': (call: Call, stall: OutboundAudioStall) => void;
};

/**
 * Possible states a call can be in.
 * - 'new': Initial state when a call object is first created, before any signaling.
 * - 'ringing': The call is ringing on the remote side, waiting for the callee to answer.
 * - 'connecting': The call is being set up (SDP negotiation / ICE gathering in progress).
 * - 'active': The call is fully established with media flowing between peers.
 * - 'held': The call has been placed on hold by either party.
 * - 'dropped': The call lost network connectivity but is NOT terminated.
 *   A dropped call remains tracked because it may be reattached when
 *   the network recovers via the reconnection flow.
 * - 'ended': The call is fully terminated and will be removed from tracking.
 */
export type CallState = 'new' | 'ringing' | 'connecting' | 'active' | 'ended' | 'held' | 'dropped';

type CallConstructorParams = {
  connection: Connection;
  options: CallOptions;
  sessionId: string;
  direction: CallDirection;
  telnyxSessionId: string | null;
  telnyxLegId: string | null;
  telnyxCallControlId?: string | null;
  callId: string | null;
  callState?: CallState;
  debug?: boolean;
  /** Deliver call quality metrics while active (also enabled by `debug`). */
  enableQualityMetrics?: boolean;
  callReportConfig?: CallReportConfig;
  pushWhenActive?: boolean;
  pushDeviceToken?: string;
  sdkIdentity?: SDKIdentity;
  recoveryHooks?: CallRecoveryHooks;
};

export type CallDirection = 'inbound' | 'outbound';

/**
 * Client-provided hooks for active-call ICE restart recovery (VSDK-679).
 *
 * The recovery coordinator runs per-call inside `Call`, but the final
 * fallback (one reconnect/register/reattach) and the client reconnect state
 * are owned by the `TelnyxRTC` client. The client injects these hooks when
 * creating calls; when they are absent the coordinator degrades safely:
 * episodes still attempt ICE restart, and the reattach fallback resolves
 * `false` so recovery gives up after one attempt.
 */
export type CallRecoveryHooks = {
  /** True while the client reconnect/recovery flow owns recovery. */
  isClientReconnecting(): boolean;
  /**
   * Run the client-owned fallback: one reconnect/register/reattach.
   * Resolves `true` when the backend attach for the recovering call
   * (`callId`) was received (replacement call initiated) or `false` when the
   * attempt failed. The call id correlates the reattach event so another
   * call's attach cannot settle this fallback.
   */
  performReattachFallback(callId: string): Promise<boolean>;
  /**
   * Invoked with the latest selected candidate pair evidence before the
   * fallback so the client can carry a one-shot relay override into the
   * replacement call (fail closed when evidence is absent).
   */
  captureCandidateEvidence?(evidence: CandidateEvidence): void;
};

export type CreateInboundCall = {
  connection: Connection;
  options: CallOptions;
  sessionId: string;
  telnyxSessionId: string;
  telnyxLegId: string;
  telnyxCallControlId?: string | null;
  remoteSDP: string;
  callId: string;
  inviteCustomHeaders?: { name: string; value: string }[] | null;
  initialState?: CallState;
  debug?: boolean;
  /** Deliver call quality metrics while active (also enabled by `debug`). */
  enableQualityMetrics?: boolean;
  callReportConfig?: CallReportConfig;
  pushWhenActive?: boolean;
  pushDeviceToken?: string;
  sdkIdentity?: SDKIdentity;
  recoveryHooks?: CallRecoveryHooks;
};

// TODO persist customHeaders and clientState
export class Call extends EventEmitter<CallEvents> {
  public direction: CallDirection;
  public callId: string;
  public telnyxSessionId: string | null;
  public telnyxCallControlId: string | null;
  public telnyxLegId: string | null;
  public state: CallState;

  /**
   * Custom headers received from the WebRTC INVITE message.
   * These headers are passed during call initiation and can contain application-specific information.
   * Format should be [{"name": "X-Header-Name", "value": "Value"}] where header names must start with "X-".
   */
  public inviteCustomHeaders: { name: string; value: string }[] | null = null;

  /**
   * Custom headers received from the WebRTC ANSWER message.
   * These headers are passed during call acceptance and can contain application-specific information.
   * Format should be [{"name": "X-Header-Name", "value": "Value"}] where header names must start with "X-".
   */
  public answerCustomHeaders: { name: string; value: string }[] | null = null;
  private answerPromise: Promise<void> | null = null;

  static async createInboundCall({
    connection,
    options,
    remoteSDP,
    sessionId,
    telnyxLegId,
    telnyxSessionId,
    telnyxCallControlId,
    callId,
    inviteCustomHeaders = null,
    initialState = 'ringing',
    debug = false,
    enableQualityMetrics = false,
    callReportConfig,
    pushWhenActive = false,
    pushDeviceToken,
    sdkIdentity,
    recoveryHooks,
  }: CreateInboundCall) {
    const call = new Call({
      connection,
      options,
      sessionId,
      direction: 'inbound',
      telnyxLegId,
      telnyxSessionId,
      telnyxCallControlId,
      callId,
      callState: initialState,
      debug,
      enableQualityMetrics,
      callReportConfig,
      pushWhenActive,
      pushDeviceToken,
      sdkIdentity,
      recoveryHooks,
    });

    // Store the custom headers from the INVITE message
    call.inviteCustomHeaders = inviteCustomHeaders;

    // Check if the connection has a reference to the client with stored push notification CallKit UUID
    // The client should store the UUID when CallKitHandler processes the push notification
    const connectionClient = (connection as any)._client;
    if (connectionClient && typeof connectionClient.getPushNotificationCallKitUUID === 'function') {
      const storedCallKitUUID = connectionClient.getPushNotificationCallKitUUID();
      // A UUID that belongs to another live call can't identify this INVITE, for example when a
      // push is processed again for a call that's already connected. Assigning it would hide this
      // call from CallKit and misroute actions for the call that owns the UUID.
      const isOwnedByAnotherCall =
        !!storedCallKitUUID &&
        connectionClient.isCallKitUUIDOwnedByAnotherCall?.(storedCallKitUUID, callId) === true;
      if (isOwnedByAnotherCall) {
        log.warn('[Call] Not assigning a CallKit UUID owned by another live call:', {
          callId,
          storedCallKitUUID,
        });
        connectionClient.setPushNotificationCallKitUUID(null);
      } else if (storedCallKitUUID) {
        log.debug('[Call] Automatically assigning stored CallKit UUID to new inbound call:', {
          callId,
          storedCallKitUUID,
        });

        // Set multiple CallKit UUID properties on the call object during creation
        (call as any)._callKitUUID = storedCallKitUUID;
        (call as any)._isPushNotificationCall = true;
        (call as any)._pushCallKitUUID = storedCallKitUUID;
        (call as any)._originalCallKitUUID = storedCallKitUUID;

        // Make these properties non-configurable to prevent accidental deletion
        try {
          Object.defineProperty(call, '_callKitUUID', {
            value: storedCallKitUUID,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(call, '_isPushNotificationCall', {
            value: true,
            writable: false,
            enumerable: false,
            configurable: false,
          });
        } catch (error) {
          log.warn('[Call] Could not make UUID properties non-configurable:', error);
        }

        // Clear the stored UUID since we've used it
        connectionClient.setPushNotificationCallKitUUID(null);

        log.debug('[Call] CallKit UUID properties set during call creation:', {
          _callKitUUID: (call as any)._callKitUUID,
          _isPushNotificationCall: (call as any)._isPushNotificationCall,
          _pushCallKitUUID: (call as any)._pushCallKitUUID,
          _originalCallKitUUID: (call as any)._originalCallKitUUID,
        });
      }
    }

    call.peer = new Peer(options);
    call.setupTrickleIceCallbacks();
    call.wireIceRecovery();
    call.peer.createPeerConnection();
    call.peer.setRemoteDescription({ type: 'offer', sdp: remoteSDP });

    // Initialize WebRTC reporter if debug mode is enabled
    if (debug) {
      call.initializeReporter();
    }

    call.setState(initialState);

    return call;
  }

  private connection: Connection;
  private options: CallOptions;
  private peer: Peer | null;
  private sessionId: string;
  private reporter: WebRTCReporter | null = null;
  private debugEnabled: boolean = false;
  private callReportCollector: CallReportCollector | null = null;
  private callReportConfig: CallReportConfig;
  private callReportPostingStarted = false;
  private callStartTimestamp: string;
  private qualityMetricsCollector: QualityMetricsCollector | null = null;
  private latestQualityMetrics: CallQualityMetrics | null = null;
  private readonly qualityMetricsEnabled: boolean;

  /**
   * Callback invoked with the latest quality metrics snapshot on each sample
   * while quality metrics collection is active (iOS `onCallQualityChange`).
   * Each snapshot is also emitted as `telnyx.call.qualityMetrics`, so several
   * listeners can subscribe without replacing this callback.
   */
  public onQualityMetrics: ((metrics: CallQualityMetrics) => void) | null = null;
  private readonly pushWhenActive: boolean;
  private readonly pushDeviceToken?: string;
  private readonly sdkIdentity: SDKIdentity;
  private recoveryHooks?: CallRecoveryHooks;
  private signalingHealthMonitor: SignalingHealthMonitor | null = null;
  private outboundAudioMonitor: OutboundAudioMonitor | null = null;

  constructor({
    connection,
    options,
    sessionId,
    direction,
    callId,
    telnyxLegId,
    telnyxSessionId,
    telnyxCallControlId = null,
    callState = 'new',
    debug = false,
    enableQualityMetrics = false,
    callReportConfig,
    pushWhenActive = false,
    pushDeviceToken,
    sdkIdentity = DEFAULT_SDK_IDENTITY,
    recoveryHooks,
  }: CallConstructorParams) {
    super();

    this.connection = connection;
    this.options = options;
    this.sessionId = sessionId;
    this.callId = callId ?? uuid();
    this.direction = direction;
    this.state = callState;
    this.telnyxLegId = telnyxLegId;
    this.telnyxSessionId = telnyxSessionId;
    this.telnyxCallControlId = telnyxCallControlId;
    this.peer = null;
    this.debugEnabled = debug;
    // iOS parity: quality metrics are delivered when debug or
    // enableQualityMetrics is set, and are off by default.
    this.qualityMetricsEnabled = debug || enableQualityMetrics;
    this.callReportConfig = callReportConfig ?? DEFAULT_CALL_REPORT_CONFIG;
    this.pushWhenActive = pushWhenActive;
    this.pushDeviceToken = pushDeviceToken;
    this.sdkIdentity = sdkIdentity;
    this.callStartTimestamp = new Date().toISOString();

    // Initialize call report collector if enabled
    if (this.callReportConfig.enableCallReports) {
      this.callReportCollector = new CallReportCollector(this.callReportConfig);
      this.callReportCollector.log('info', 'Call started', {
        callId: this.callId,
        direction: this.direction,
      });
    }

    // Active-call signaling health and ICE restart recovery (VSDK-679). The
    // monitor is inert until the call is active and either ICE reports a
    // failure or the client's periodic signaling health check finds the
    // socket stale; all client-owned behavior arrives through optional hooks.
    this.recoveryHooks = recoveryHooks;
    this.signalingHealthMonitor = new SignalingHealthMonitor({
      callId: this.callId,
      callState: () => this.state,
      isSignalingAvailable: () => this.connection.isConnected,
      inboundSignalingIdleMs: () => this.connection.inboundIdleMs,
      confirmedOutboundIdleMs: () => this.connection.confirmedOutboundIdleMs,
      isClientReconnecting: () => this.recoveryHooks?.isClientReconnecting() ?? false,
      sendSignalingProbe: () => this.sendRecoverySignalingProbe(),
      restartIce: async () => {
        if (!this.peer) {
          this.recordRecoveryEvent('error', 'ICE restart failed - missing required parameters');
          throw new Error('[Call] Recovery: no peer connection for ICE restart');
        }
        this.recordRecoveryEvent('info', 'ICE restart: initiated');
        try {
          return await this.peer.restartIce();
        } catch (error) {
          this.recordRecoveryEvent('error', 'ICE restart offer creation failed', {
            error: this.describeRecoveryError(error),
          });
          throw error;
        }
      },
      sendUpdateMedia: (offerSdp) => this.sendUpdateMediaForRecovery(offerSdp),
      applyRemoteAnswer: async (answerSdp) => {
        if (!this.peer) {
          this.recordRecoveryEvent('error', 'ICE restart failed - missing required parameters');
          throw new Error('[Call] Recovery: no peer connection for recovery answer');
        }
        try {
          await this.peer.setRemoteDescriptionStrict({ type: 'answer', sdp: answerSdp });
        } catch (error) {
          this.recordRecoveryEvent('error', 'ICE restart remote SDP apply failed', {
            error: this.describeRecoveryError(error),
          });
          throw error;
        }
        this.peer.finishIceRestart();
        this.recordRecoveryEvent('info', 'ICE restart remote SDP applied');
      },
      getInboundAudioPackets: () => this.getRecoveryInboundAudioPackets(),
      getPeerIceState: () => this.peer?.getIceConnectionState() ?? null,
      getPeerConnectionState: () => this.peer?.getConnectionState() ?? null,
      getSelectedCandidateEvidence: () => this.getRecoverySelectedCandidateEvidence(),
      performReattachFallback: () =>
        this.recoveryHooks?.performReattachFallback(this.callId) ?? Promise.resolve(false),
      onCandidateEvidenceCaptured: (evidence: CandidateEvidence) => {
        this.callReportCollector?.log('info', 'Recovery candidate evidence captured', {
          localNetworkType: evidence.localNetworkType ?? null,
          localCandidateType: evidence.localCandidateType ?? null,
        });
        this.recoveryHooks?.captureCandidateEvidence?.(evidence);
      },
      onRecovered: (outcome) => {
        if (outcome === 'iceRestart') {
          this.recordRecoveryEvent('info', 'ICE restart recovery succeeded');
        }
      },
      onRecoveryFailed: () => {
        this.recordRecoveryEvent('warn', 'Recovery failed after one reattach attempt');
      },
    });

    this.connection.addListener('telnyx.socket.message', this.onSocketMessage);
  }

  /**
   * Initialize the WebRTC reporter for debug stats collection
   */
  private initializeReporter(): void {
    if (!this.peer || !this.debugEnabled) {
      return;
    }

    const peerConnection = this.peer.getPeerConnection();
    if (!peerConnection) {
      log.warn('[Call] Cannot initialize reporter: no peer connection');
      return;
    }

    log.debug('[Call] Initializing WebRTC reporter for debug stats');

    this.reporter = new WebRTCReporter({
      connection: this.connection,
      peerId: this.callId,
      connectionId: this.telnyxLegId || this.callId,
      peerConnection: peerConnection as any,
      iceServers: this.peer.getIceServers() as any,
    });

    // Set the reporter on the peer for event forwarding
    this.peer.setReporter(this.reporter);

    // Start stats collection
    this.reporter.startStats();
  }

  /**
   * Start debug stats collection manually
   * This can be called after the call is established if debug mode was not enabled initially
   */
  public startDebugStats(): void {
    if (this.reporter) {
      log.debug('[Call] Debug stats already started');
      return;
    }

    if (!this.peer) {
      log.warn('[Call] Cannot start debug stats: no peer connection');
      return;
    }

    this.debugEnabled = true;
    this.initializeReporter();
  }

  /**
   * Stop debug stats collection
   */
  public stopDebugStats(): void {
    if (this.reporter) {
      log.debug('[Call] Stopping debug stats collection');
      this.reporter.stopStats();
      this.reporter = null;
    }

    if (this.peer && typeof this.peer.setReporter === 'function') {
      this.peer.setReporter(null);
    }
  }

  /**
   * Check if debug stats collection is active
   */
  public isDebugStatsActive(): boolean {
    return this.reporter?.isActive() ?? false;
  }

  /**
   * Get the debug stats ID
   */
  public getDebugStatsId(): string | null {
    return this.reporter?.getDebugStatsId() ?? null;
  }

  // ── Quality Metrics ───────────────────────────────────────────────────────

  /**
   * Start periodic call quality metrics collection.
   *
   * The collector samples the peer connection's `getStats()` immediately and
   * then every `intervalMs` (default 200 ms, as on iOS), delivering each
   * snapshot through `onQualityMetrics` and the `telnyx.call.qualityMetrics`
   * event.
   *
   * It starts automatically when the call becomes active if the client was
   * created with `debug` or `enableQualityMetrics`; call it manually to collect
   * metrics otherwise or with a custom interval.
   *
   * @param intervalMs Polling interval in milliseconds. Default: 200.
   */
  public startQualityMetrics(intervalMs?: number): void {
    if (this.qualityMetricsCollector) {
      log.debug('[Call] Quality metrics already started');
      return;
    }

    const pc =
      this.peer && typeof this.peer.getPeerConnection === 'function'
        ? this.peer.getPeerConnection()
        : null;
    if (!pc) {
      log.warn('[Call] Cannot start quality metrics: no peer connection');
      return;
    }

    this.qualityMetricsCollector = new QualityMetricsCollector({
      peerConnection: pc as any,
      callId: this.callId,
      intervalMs,
    });

    this.qualityMetricsCollector.onMetrics = (metrics) => {
      this.latestQualityMetrics = metrics;
      this.onQualityMetrics?.(metrics);
      this.emit('telnyx.call.qualityMetrics', metrics);
    };

    this.qualityMetricsCollector.start();
  }

  /**
   * Stop call quality metrics collection.
   */
  public stopQualityMetrics(): void {
    if (this.qualityMetricsCollector) {
      this.qualityMetricsCollector.stop();
      this.qualityMetricsCollector = null;
    }
  }

  /**
   * Check if quality metrics collection is active.
   */
  public isQualityMetricsActive(): boolean {
    return this.qualityMetricsCollector?.isActive() ?? false;
  }

  /**
   * Get the most recently collected quality metrics snapshot, or null if
   * no metrics have been collected yet.
   */
  public getQualityMetrics(): CallQualityMetrics | null {
    return this.latestQualityMetrics;
  }

  public get remoteStream() {
    return this.options.remoteStream;
  }

  public get localStream() {
    return this.options.localStream;
  }

  /**
   * Accept an incoming call
   * This method will attach the local audio stream, create an answer,
   * and send the answer message to the Telnyx platform.
   * It will also set the call state to 'active'.
   * @param customHeaders Optional custom headers to include with the answer
   * @throws {Error} If the peer connection is not created
   * @returns {Promise<void>} A promise that resolves when the call is accepted
   */
  public answer = (customHeaders?: { name: string; value: string }[]): Promise<void> => {
    if (this.state === 'active') {
      return Promise.resolve();
    }
    if (this.answerPromise) {
      return this.answerPromise;
    }

    this.answerPromise = this.performAnswer(customHeaders).finally(() => {
      this.answerPromise = null;
    });
    return this.answerPromise;
  };

  private performAnswer = async (customHeaders?: { name: string; value: string }[]) => {
    if (!this.peer) {
      throw new Error('[Call] Peer is not created');
    }

    // Set state to connecting when starting the answer process
    log.debug('[Call] Setting state to connecting before answering');
    this.setState('connecting');

    await this.peer
      .attachLocalStream({ audio: true, video: false })
      .then((peer) => peer.createAnswer());

    if (!this.isTrickleIceEnabled()) {
      await this.peer.waitForIceGatheringComplete();
    }

    const pushAnswerParams = this.pushWhenActive
      ? {
          pushWhenActive: true,
          pushDeviceToken: this.pushDeviceToken,
        }
      : {};

    await this.connection.sendAndWait(
      createAnswerMessage(
        {
          callId: this.callId,
          dialogParams: {},
          sdp: this.getLocalSdpForSignaling(),
          telnyxLegId: this.telnyxLegId!,
          telnyxSessionId: this.telnyxSessionId!,
          sessionId: this.sessionId,
          customHeaders,
          ...pushAnswerParams,
        },
        this.sdkIdentity
      )
    );

    if (this.isTrickleIceEnabled()) {
      this.peer.flushPendingLocalCandidates();
    }

    this.setState('active');
  };

  /**
   * Accept an incoming call for attachment
   * This method will attach the local audio stream, create an answer,
   * and send the answer message to the Telnyx platform for call reattachment.
   * It will also set the call state to 'active'.
   * @throws {Error} If the peer connection is not created
   * @returns {Promise<void>} A promise that resolves when the call is attached
   */
  public answerAttach = async () => {
    log.debug('[Call] Starting answerAttach process');

    if (!this.peer) {
      log.error('[Call] No peer connection available for answerAttach');
      throw new Error('[Call] Peer is not created');
    }

    try {
      log.debug('[Call] Attaching local stream and creating answer for reattachment');
      await this.peer.attachLocalStream({ audio: true, video: false }).then((peer) => {
        log.debug('[Call] Local stream attached, creating answer');
        return peer.createAnswer();
      });

      if (!this.isTrickleIceEnabled()) {
        log.debug('[Call] Answer created, waiting for ICE gathering');
        await this.peer.waitForIceGatheringComplete();
      }

      log.debug('[Call] Preparing answer attach message');

      if (!this.peer.localDescription?.sdp) {
        log.error('[Call] No local SDP available for answer message');
        throw new Error('[Call] Local SDP not available');
      }

      const attachMessage = createAttachMessage(
        {
          callId: this.callId,
          sessionId: this.sessionId,
          sdp: this.getLocalSdpForSignaling(),
          customHeaders: this.inviteCustomHeaders || [],
          destinationNumber: this.options.destinationNumber || '',
          callerIdName: this.options.callerIdName || '',
          callerIdNumber: this.options.callerIdNumber || '',
          clientState: this.options.clientState || '',
          userVariables: [], // Not available in CallOptions, using empty array
        },
        this.sdkIdentity
      );

      log.debug('[Call] Sending attach message for reattachment:', {
        callId: this.callId,
        sessionId: this.sessionId,
        hasCustomHeaders: !!(this.inviteCustomHeaders && this.inviteCustomHeaders.length > 0),
      });

      // Send attach message for call reattachment (critical for WebRTC media flow)
      await this.connection.sendAndWait(attachMessage);

      if (this.isTrickleIceEnabled()) {
        this.peer.flushPendingLocalCandidates();
      }

      log.debug('[Call] Attach message sent successfully, setting call to active');
      this.setState('active');
      log.debug('[Call] answerAttach completed successfully');
    } catch (error) {
      log.error('[Call] answerAttach failed:', error);
      throw error;
    }
  };

  /**
   * Send a hangup request to the Telnyx platform,
   * close the peer connection, and set the call state to 'ended'.
   *
   * The cause code is state-dependent (backport of JS SDK PRs #506, #528):
   * - Pre-answer states (new, ringing, connecting) → USER_BUSY/17 (signals rejection, prevents TeXML retries)
   * - Post-answer states (active, held) → NORMAL_CLEARING/16 (normal call termination)
   *
   * This prevents the platform from retrying the INVITE when a user declines a ringing call,
   * while ensuring active calls end normally.
   *
   * @param customHeaders Optional custom headers to include with the hangup request
   */
  public hangup = (customHeaders?: { name: string; value: string }[]) => {
    // State-dependent default cause code (backport of JS SDK PR #528).
    // USER_BUSY/17 for pre-answer (declined) calls — matches JS SDK PR #528
    // to prevent the platform from retrying the INVITE.
    const isPreAnswer =
      this.state === 'new' || this.state === 'ringing' || this.state === 'connecting';
    const defaultCause = isPreAnswer ? 'USER_BUSY' : 'NORMAL_CLEARING';
    const defaultCauseCode = isPreAnswer ? 17 : 16;

    // Log local hangup to call report
    this.callReportCollector?.log('info', 'Call ended', {
      cause: defaultCause,
      causeCode: defaultCauseCode,
    });

    // Stop debug stats collection before ending the call
    this.stopDebugStats();
    this.stopQualityMetrics();

    this.connection.send(
      createHangupRequest({
        callId: this.callId,
        telnyxLegId: this.telnyxLegId!,
        telnyxSessionId: this.telnyxSessionId!,
        cause: defaultCause,
        causeCode: defaultCauseCode,
        sessionId: this.sessionId,
        customHeaders,
      })
    );

    this.closePeerAfterCallReport('done');
    this.setState('ended');
  };

  /**
   * Hold the call
   * This method will send a hold request to the Telnyx platform,
   * and set the call state to 'held'.
   * @throws {Error} If the hold action fails or if the response is invalid
   * @return {Promise<void>} A promise that resolves when the call is held
   */

  public hold = async () => {
    const holdRequest = createModifyCallRequest({
      action: 'hold',
      callId: this.callId,
      sessionId: this.sessionId,
    });

    const result = await this.connection.sendAndWait(holdRequest);
    if (!isModifyCallAnswer(result)) {
      throw new Error(`[Call] Invalid hold response received: ${JSON.stringify(result)}`);
    }
    if (result.result.action !== 'hold' || result.result.holdState !== 'held') {
      throw new Error(`[Call] Hold action failed: ${JSON.stringify(result)}`);
    }
    this.setState('held');
  };

  /**
   * Unhold the call
   * This method will send an unhold request to the Telnyx platform,
   * and set the call state to 'active'.
   * @throws {Error} If the unhold action fails or if the response is invalid
   * @return {Promise<void>} A promise that resolves when the call is unheld
   */
  public unhold = async () => {
    const unholdRequest = createModifyCallRequest({
      action: 'unhold',
      sessionId: this.sessionId,
      callId: this.callId,
    });
    const result = await this.connection.sendAndWait(unholdRequest);
    if (!isModifyCallAnswer(result)) {
      throw new Error(`[Call] Invalid unhold response received: ${JSON.stringify(result)}`);
    }
    if (
      result.result.action !== 'unhold' ||
      (result.result.holdState !== 'active' && result.result.holdState !== 'unheld')
    ) {
      throw new Error(`[Call] Unhold action failed: ${JSON.stringify(result)}`);
    }

    this.setState('active');
  };

  /**
   * Send DTMF tones on this call as a Verto `telnyx_rtc.info` message.
   *
   * @param digits One or more DTMF characters. Valid characters are `0-9`, `A-D`,
   *   `*`, and `#`; anything else is silently dropped by the platform.
   * @returns A promise that resolves with the gateway ack object (`{ sessid, message? }`)
   *   once the INFO request has been acknowledged.
   * @throws If the socket returns an error frame or a malformed response (no `result.sessid`).
   * @example
   * ```typescript
   * await call.dtmf('1234#');
   * ```
   */
  public dtmf = async (digits: string) => {
    const DTMFRequest = createDTMFRequest({
      digits,
      sessionId: this.sessionId,
      callId: this.callId,
      callerIdName: this.options.callerIdName,
      callerIdNumber: this.options.callerIdNumber,
      clientState: this.options.clientState,
      customHeaders: this.options.customHeaders,
      destinationNumber: this.options.destinationNumber,
      remoteCallerIdName: this.options.remoteCallerIdName,
    });

    const response = await this.connection.sendAndWait(DTMFRequest);
    if (!isDTMFResponse(response)) {
      throw new Error(`[Call] Invalid DTMF response received: ${JSON.stringify(response)}`);
    }
    return response.result;
  };

  /**
   * Mute the local audio stream
   * This method will set the local audio stream state to false,
   * effectively muting the audio.
   * @throws {Error} If the peer connection or local stream is not set
   * @returns {void}
   * @example
   * ```typescript
   * call.mute();
   * console.log('Call muted');
   * ```
   * @see {@link Call.unmute} for unmuting the call.
   * @see {@link Call.deaf} for deafening the call.
   * @see {@link Call.undeaf} for undeafening the call.
   *
   */

  public mute = () => {
    if (!this.peer) {
      throw new Error('[Call] Peer not created');
    }
    if (!this.options.localStream) {
      throw new Error('[Call] Local stream not set');
    }
    this.peer.setMediaStreamState(this.options.localStream, false);
  };

  /**
   * Unmute the local audio stream
   * This method will set the local audio stream state to true,
   * effectively unmuting the audio.
   * @throws {Error} If the peer connection or local stream is not set
   * @returns {void}
   * @example
   * ```typescript
   * call.unmute();
   * console.log('Call unmuted');
   * ```
   * @see {@link Call.mute} for muting the call.
   * @see {@link Call.deaf} for deafening the call.
   * @see {@link Call.undeaf} for undeafening the call.
   */
  public unmute = () => {
    if (!this.peer) {
      throw new Error('[Call] Peer not created');
    }
    if (!this.options.localStream) {
      throw new Error('[Call] Local stream not set');
    }
    this.peer.setMediaStreamState(this.options.localStream, true);
  };

  /**
   * Deafen the remote audio stream
   * This method will set the remote audio stream state to false,
   * effectively deafening the audio.
   * @throws {Error} If the peer connection or remote stream is not set
   * @returns {void}
   * @example
   * ```typescript
   * call.deaf();
   * console.log('Call deafened');
   * ```
   * @see {@link Call.undeaf} for undeafening the call.
   * @see {@link Call.mute} for muting the call.
   * @see {@link Call.unmute} for unmuting the call.
   *
   */
  public deaf = () => {
    if (!this.peer) {
      throw new Error('[Call] Peer not created');
    }
    if (!this.options.remoteStream) {
      throw new Error('[Call] Remote stream not set');
    }
    this.peer.setMediaStreamState(this.options.remoteStream, false);
  };

  /**
   * Undeafen the remote audio stream
   * This method will set the remote audio stream state to true,
   * effectively undeafening the audio.
   * @throws {Error} If the peer connection or remote stream is not set
   * @returns {void}
   * @example
   * ```typescript
   * call.undeaf();
   * console.log('Call undeafened');
   * ```
   * @see {@link Call.deaf} for deafening the call.
   * @see {@link Call.mute} for muting the call.
   *  @see {@link Call.unmute} for unmuting the call.
   *
   */
  public undeaf = () => {
    if (!this.peer) {
      throw new Error('[Call] Peer not created');
    }
    if (!this.options.remoteStream) {
      throw new Error('[Call] Remote stream not set');
    }
    this.peer.setMediaStreamState(this.options.remoteStream, true);
  };

  /**
   * Handle early media/ringback from media events with SDP
   * This method sets up early media playback for ringback tones or announcements
   * received before the call is answered.
   * @param sdp - The SDP from the media event for early media setup
   */
  public handleEarlyMedia = (sdp: string) => {
    log.debug('[Call] Handling early media with SDP');

    if (!this.peer) {
      log.warn('[Call] No peer connection available for early media setup');
      return;
    }

    try {
      // For outbound calls, the media SDP is an answer to our local offer
      // For inbound calls, the media SDP would be an offer (but inbound calls typically get SDP in invite)
      const sdpType = this.direction === 'outbound' ? 'answer' : 'offer';

      log.debug(`[Call] Setting early media SDP as ${sdpType} for ${this.direction} call`);
      this.peer.setRemoteDescription({ type: sdpType, sdp });
      log.debug('[Call] Early media SDP set successfully');
    } catch (error) {
      log.error('[Call] Failed to set early media SDP:', error);
    }
  };

  /**
   * Handle media update events (audio/video enable/disable)
   * @param mediaUpdate - Object containing audio/video states and target
   */
  public handleMediaUpdate = (mediaUpdate: {
    audio?: boolean;
    video?: boolean;
    target?: 'local' | 'remote';
  }) => {
    log.debug('[Call] Handling media update:', mediaUpdate);

    const { audio, video, target = 'remote' } = mediaUpdate;

    // Handle audio changes
    if (audio !== undefined) {
      try {
        if (target === 'local' && this.options.localStream) {
          this.peer?.setMediaStreamState(this.options.localStream, audio);
          log.debug(`[Call] ${audio ? 'Enabled' : 'Disabled'} local audio`);
        } else if (target === 'remote' && this.options.remoteStream) {
          this.peer?.setMediaStreamState(this.options.remoteStream, audio);
          log.debug(`[Call] ${audio ? 'Enabled' : 'Disabled'} remote audio`);
        }
      } catch (error) {
        log.error('[Call] Error handling audio media update:', error);
      }
    }

    // Handle video changes (if supported in the future)
    if (video !== undefined) {
      log.debug(
        `[Call] Video media update received but not yet implemented: ${target} video ${video ? 'enabled' : 'disabled'}`
      );
      // TODO: Implement video handling when video calling is supported
    }
  };

  /**
   * Get the Telnyx IDs associated with the call
   * This method returns an object containing the Telnyx session ID, leg ID, and call control ID.
   * @returns {Object} An object containing the Telnyx IDs
   */
  public get telnyxIds() {
    return {
      telnyxSessionId: this.telnyxSessionId,
      telnyxLegId: this.telnyxLegId,
      telnyxCallControlId: this.telnyxCallControlId,
    };
  }
  public invite = async () => {
    this.peer = await Peer.createOffer(this.options);
    this.setupTrickleIceCallbacks();
    this.wireIceRecovery();

    // Initialize WebRTC reporter if debug mode is enabled
    if (this.debugEnabled) {
      this.initializeReporter();
    }

    // Store the custom headers we're sending with the invite
    this.inviteCustomHeaders = this.options.customHeaders || null;

    try {
      const msg = await this.connection.sendAndWait(
        createInviteMessage(
          {
            attach: false,
            callOptions: this.options,
            sessionId: this.sessionId,
            callId: this.callId,
            sdp: this.getLocalSdpForSignaling(),
          },
          this.sdkIdentity
        )
      );

      if (!isInviteACKMessage(msg)) {
        throw new Error(`[Call] Invalid invite ACK message received: ${JSON.stringify(msg)}`);
      }
      this.callId = msg.result.callID;

      if (this.isTrickleIceEnabled()) {
        this.peer.flushPendingLocalCandidates();
      }
    } catch (error) {
      this.peer.clearPendingLocalCandidates();
      throw error;
    }
  };

  private isTrickleIceEnabled = () => Boolean(this.options.peerConnectionOptions?.useTrickleIce);

  private getLocalSdpForSignaling = () => {
    const sdp = this.peer?.localDescription?.sdp;
    if (!sdp) {
      throw new Error('[Call] Local SDP not available');
    }
    return this.isTrickleIceEnabled() ? prepareTrickleSdp(sdp) : sdp;
  };

  private setupTrickleIceCallbacks = () => {
    if (!this.peer || !this.isTrickleIceEnabled()) {
      return;
    }

    this.peer.onLocalCandidate = (candidate) => {
      this.sendLocalCandidate(candidate);
    };
    this.peer.onLocalEndOfCandidates = () => {
      this.sendLocalEndOfCandidates();
    };
  };

  private sendLocalCandidate = (candidate: TrickleIceCandidate) => {
    if (!this.isTrickleIceEnabled()) {
      return;
    }
    this.connection.send(
      createCandidateMessage({
        sessionId: this.sessionId,
        callId: this.callId,
        candidate: cleanCandidateString(candidate.candidate),
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
      })
    );
  };

  private sendLocalEndOfCandidates = () => {
    if (!this.isTrickleIceEnabled()) {
      return;
    }
    this.connection.send(
      createEndOfCandidatesMessage({
        sessionId: this.sessionId,
        callId: this.callId,
      })
    );
  };

  public handleRemoteCandidate = (candidate: TrickleIceCandidate) => {
    if (!this.peer) {
      log.warn('[Call] No peer connection available for remote ICE candidate');
      return;
    }
    this.peer.addRemoteCandidate({
      ...candidate,
      candidate: normalizeRemoteCandidateString(candidate.candidate),
    });
  };

  public handleRemoteEndOfCandidates = () => {
    if (!this.peer) {
      log.warn('[Call] No peer connection available for remote end-of-candidates');
      return;
    }
    this.peer.addRemoteEndOfCandidates();
  };

  private setState = (state: CallState) => {
    const prevState = this.state;
    this.state = state;

    // Log state change to call report collector
    this.callReportCollector?.log('info', 'Call state changed', {
      state,
      previousState: prevState,
    });

    // Recovery lifecycle (VSDK-679): any transition away from 'active'
    // cancels an in-flight ICE restart recovery episode — terminal states,
    // network-loss drops, and hold renegotiations must not race recovery.
    if (state !== 'active') {
      this.signalingHealthMonitor?.cancel(`call-state:${state}`);
      this.outboundAudioMonitor?.stop();
    } else {
      this.startOutboundAudioMonitor();
    }

    // Start stats collection when call becomes active
    if (state === 'active') {
      this.startCallReportCollector();
      if (this.qualityMetricsEnabled) {
        this.startQualityMetrics();
      }
    }

    if (state === 'dropped') {
      this.stopQualityMetrics();
      this.stopAndPostCallReport('dropped').catch((err) => {
        log.error('[Call] Failed to stop and post call report:', err);
      });
    }

    if (state === 'ended') {
      this.stopQualityMetrics();
    }

    this.emit('telnyx.call.state', this, state);
  };

  /**
   * Set the call to connecting state (used for push notification calls when answered via CallKit)
   */
  public setConnecting = () => {
    log.debug('[Call] Setting state to connecting');
    this.setState('connecting');
  };

  /**
   * Set the call to dropped state (used when network connection is lost).
   * A dropped call is NOT terminated — it remains tracked and may be
   * reattached when the network recovers via the reconnection flow.
   */
  public setDropped = () => {
    log.debug('[Call] Setting state to dropped due to network loss');
    this.setState('dropped');
  };

  /**
   * Set the call to active state (used when answer event is received)
   */
  public setActive = () => {
    log.debug('[Call] Setting state to active');
    this.setState('active');
  };

  /**
   * Handle remote answer SDP from answer events
   * @param sdp - The SDP from the answer event
   */
  public handleRemoteAnswer = (sdp: string) => {
    log.debug('[Call] Handling remote answer SDP');

    if (!this.peer) {
      log.warn('[Call] No peer connection available for remote answer SDP');
      return;
    }

    try {
      this.peer.setRemoteDescription({ type: 'answer', sdp });
      log.debug('[Call] Remote answer SDP set successfully');
    } catch (error) {
      log.error('[Call] Failed to set remote answer SDP:', error);
    }
  };

  /**
   * Dispose of the peer connection and clean up resources
   * This should be called before creating a new peer for the same call
   */
  public disposePeer = () => {
    if (this.peer) {
      log.debug('[Call] Disposing of existing peer connection');
      this.signalingHealthMonitor?.cancel('peer-disposed');
      // The collector is bound to this peer connection; a replacement peer
      // (e.g. after a reattach) gets its own collector when it becomes active.
      this.stopQualityMetrics();
      this.peer.close();
      this.peer = null;
      log.debug('[Call] Peer connection disposed successfully');
    } else {
      log.debug('[Call] No peer connection to dispose');
    }
  };

  // --- Active-call ICE restart recovery (VSDK-679) ---

  /**
   * Feed peer ICE and peer-connection state changes into the signaling health
   * monitor. They arrive through separate callbacks (iOS
   * `iceConnectionStateDidChange` / `peerConnectionStateDidChange`) so a
   * peer-connection failure still triggers recovery while ICE is connected.
   */
  private wireIceRecovery = (): void => {
    if (!this.peer) {
      return;
    }
    this.peer.onIceStateChange = (state: string) => {
      if (state === 'failed') {
        this.signalingHealthMonitor?.notifyIceFailure('failed');
      } else if (state === 'disconnected') {
        this.signalingHealthMonitor?.notifyIceFailure('disconnected');
      } else if (state === 'connected' || state === 'completed') {
        this.signalingHealthMonitor?.notifyIceConnected();
      }
      // 'closed' is terminal: recovery is cancelled via call-state and
      // disposePeer paths, so it is not re-triggered here.
    };
    this.peer.onPeerConnectionStateChange = (state: string) => {
      this.signalingHealthMonitor?.notifyPeerConnectionStateChange(state);
    };
  };

  /**
   * Send one uniquely correlated signaling probe (`telnyx_rtc.ping`).
   * The response is correlated by JSON-RPC id through the connection's
   * transaction registry, so unrelated socket traffic never satisfies it.
   * Like iOS, a correlated JSON-RPC error still proves the signaling path is
   * alive, so it counts as an answered probe; only a send failure or closed
   * socket is an error.
   */
  private sendRecoverySignalingProbe = async (): Promise<'ok' | 'timeout' | 'error'> => {
    try {
      const probe = {
        id: uuid(),
        jsonrpc: '2.0' as const,
        method: TelnyxRTCMethod.PING,
        params: {},
        voice_sdk_id: VOICE_SDK_ID,
      };
      const result = await this.connection.sendAndWait(probe);
      if (isJsonRpcErrorMessage(result)) {
        log.debug('[Call] Recovery signaling probe answered with an error response');
      }
      return 'ok';
    } catch (error) {
      log.debug('[Call] Recovery signaling probe failed', error);
      return 'error';
    }
  };

  /**
   * Send the ICE restart offer via `telnyx_rtc.modify` (action:
   * `updateMedia`) and return the answer SDP. Mirrors the hold/unhold
   * Modify pattern already used by this call object.
   */
  private sendUpdateMediaForRecovery = async (offerSdp: string): Promise<string> => {
    const trickle = this.isTrickleIceEnabled();
    this.recordRecoveryEvent(
      'info',
      `ICE restart: sending ${trickle ? 'trickle ' : ''}Modify with new offer SDP`,
      { trickle }
    );
    const request = createUpdateMediaRequest({
      sessionId: this.sessionId,
      callId: this.callId,
      sdp: offerSdp,
      trickleIce: trickle,
    });
    let result: unknown;
    try {
      result = await this.connection.sendAndWait(request);
    } catch (error) {
      this.recordRecoveryEvent('error', 'ICE restart Modify request failed', {
        error: this.describeRecoveryError(error),
      });
      throw error;
    }
    if (!isUpdateMediaAnswer(result)) {
      const response = result as { result?: { sdp?: unknown } } | null;
      this.recordRecoveryEvent(
        'error',
        typeof response?.result?.sdp === 'string'
          ? 'ICE restart Modify response invalid'
          : 'ICE restart Modify response missing SDP'
      );
      throw new Error('[Call] Invalid updateMedia response');
    }
    this.recordRecoveryEvent('info', 'ICE restart Modify response received');
    return result.result.sdp;
  };

  /** Record recovery lifecycle stages in the call report, including iOS ICE-restart parity. */
  private recordRecoveryEvent(
    level: 'info' | 'warn' | 'error',
    message: string,
    context: Record<string, unknown> = {}
  ): void {
    this.callReportCollector?.log(level, message, {
      ...context,
      callId: this.callId,
      sessionId: this.sessionId,
    });
  }

  private describeRecoveryError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Watches an active call for remote audio arriving while no local audio is sent, and emits
   * `telnyx.call.outboundAudioStalled` so the platform layer can restart audio capture.
   */
  private startOutboundAudioMonitor(): void {
    if (!this.outboundAudioMonitor) {
      this.outboundAudioMonitor = new OutboundAudioMonitor({
        readPacketCounts: () => readAudioPacketCounts(this.peer?.getPeerConnection() as any),
        isMuted: () => this.isLocalAudioMuted(),
        onStall: (stall) => {
          log.warn('[Call] Outbound audio stalled', { callId: this.callId, ...stall });
          this.callReportCollector?.log('warn', 'Outbound audio stalled', stall);
          this.emit('telnyx.call.outboundAudioStalled', this, stall);
        },
        onGiveUp: (counts) => {
          log.warn('[Call] Outbound audio still stalled; no more reports', {
            callId: this.callId,
            ...counts,
          });
          this.callReportCollector?.log('warn', 'Outbound audio still stalled', {
            packetsSent: counts.sent,
            packetsReceived: counts.received,
          });
        },
      });
    }
    this.outboundAudioMonitor.start();
  }

  private isLocalAudioMuted(): boolean {
    const tracks: any[] = (this.options.localStream as any)?.getAudioTracks?.() ?? [];
    return tracks.length === 0 || tracks.every((track) => track.enabled === false);
  }

  /**
   * Latest cumulative inbound audio packet counter for RTP verification.
   * Reads the live peer stats directly when call reports are disabled; the
   * collector path is used when report collection is enabled.
   */
  private getRecoveryInboundAudioPackets = async (): Promise<number | null> => {
    if (this.callReportCollector) {
      return this.callReportCollector.getLatestInboundAudioPackets();
    }
    const pc = this.peer?.getPeerConnection();
    if (!pc) {
      return null;
    }
    try {
      const stats = await (pc as any).getStats();
      let packets: number | null = null;
      stats.forEach((report: any) => {
        if (report && report.type === 'inbound-rtp' && report.kind === 'audio') {
          const value = typeof report.packetsReceived === 'number' ? report.packetsReceived : null;
          if (value != null && (packets == null || value > packets)) {
            packets = value;
          }
        }
      });
      return packets;
    } catch (error) {
      log.debug('[Call] Failed to read inbound audio packets for recovery', error);
      return null;
    }
  };

  private getRecoverySelectedCandidateEvidence = async (): Promise<CandidateEvidence | null> => {
    const pc = this.peer?.getPeerConnection();
    if (!pc) {
      return this.callReportCollector?.getSelectedCandidateEvidence() ?? null;
    }

    try {
      const stats = await (pc as any).getStats();
      const evidence = this.extractSelectedCandidateEvidence(stats);
      if (evidence) {
        return evidence;
      }
    } catch (error) {
      log.debug('[Call] Failed to read selected candidate evidence for recovery', error);
    }

    return this.callReportCollector?.getSelectedCandidateEvidence() ?? null;
  };

  private extractSelectedCandidateEvidence(stats: any): CandidateEvidence | null {
    let selectedPair: any = null;
    let transportSelectedPairId: string | null = null;

    stats.forEach((report: any) => {
      if (!report) {
        return;
      }
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        transportSelectedPairId = report.selectedCandidatePairId;
      }
    });

    stats.forEach((report: any) => {
      if (!report || report.type !== 'candidate-pair') {
        return;
      }
      if (transportSelectedPairId && report.id === transportSelectedPairId) {
        selectedPair = report;
        return;
      }
      if (!transportSelectedPairId && (report.selected || report.nominated)) {
        selectedPair = report;
      }
    });

    if (!selectedPair) {
      return null;
    }

    const localCandidate = this.resolveStatsCandidate(stats, selectedPair.localCandidateId);
    const remoteCandidate = this.resolveStatsCandidate(stats, selectedPair.remoteCandidateId);
    return {
      callId: this.callId,
      localCandidateType: localCandidate?.candidateType,
      remoteCandidateType: remoteCandidate?.candidateType,
      localNetworkType: localCandidate?.networkType,
      localAddress: localCandidate?.address,
      localProtocol: localCandidate?.protocol,
    };
  }

  private resolveStatsCandidate(stats: any, candidateId?: string): any | null {
    if (!candidateId) {
      return null;
    }
    let candidate: any | null = null;
    stats.forEach((report: any) => {
      if (report?.id === candidateId) {
        candidate = report;
      }
    });
    return candidate;
  }

  public cancelRecovery(reason: string): void {
    this.signalingHealthMonitor?.cancel(reason);
  }

  /**
   * Record the client-owned reattach outcome after the original peer and its
   * recovery monitor have been disposed. Successful reattach ends this
   * collector segment; the replacement Call owns subsequent reporting.
   * @internal
   */
  public reportRecoveryReattachOutcome(succeeded: boolean): void {
    this.recordRecoveryEvent(
      succeeded ? 'info' : 'warn',
      succeeded ? 'Recovery reattach succeeded' : 'Recovery failed after one reattach attempt'
    );

    if (succeeded) {
      this.stopAndPostCallReport('active').catch((err) => {
        log.error('[Call] Failed to post pre-reattach call report:', err);
      });
    }
  }

  /**
   * Inject an ICE failure into the active-call recovery flow for manual
   * testing. This is available only when the SDK client was created with
   * `debug: true` and does not alter production ICE event handling.
   *
   * @returns true when a recovery episode was started.
   */
  public simulateIceFailureForTesting = (): boolean => {
    if (!this.debugEnabled) {
      log.warn('[Call] Ignoring test ICE failure because debug mode is disabled');
      return false;
    }

    return this.signalingHealthMonitor?.simulateIceFailureForTesting() ?? false;
  };

  /**
   * Periodic active-call signaling health check, driven by the client's
   * health-check timer. Delegates to the per-call signaling health monitor.
   */
  public checkSignalingHealth = (): void => {
    this.signalingHealthMonitor?.checkSignalingHealth();
  };

  private onSocketMessage = (msg: unknown) => {
    if (isRingingEvent(msg) && msg.params.callID === this.callId) {
      return this.handleRingingEvent(msg);
    }

    // Answer events are now handled by the TelnyxRTC client to avoid duplication
    // The client will call handleRemoteAnswer() when needed

    if (isByeEvent(msg) && msg.params.callID === this.callId) {
      return this.handleHangupEvent(msg);
    }
  };

  private handleRingingEvent = (msg: RingingEvent) => {
    log.debug('[Call] Ringing event received', msg);
    this.setState('ringing');
    this.telnyxLegId = msg.params.telnyx_leg_id;
    this.telnyxSessionId = msg.params.telnyx_session_id;
  };

  private handleHangupEvent = (msg: ByeEvent) => {
    log.debug('[Call] Hangup event received', msg);

    // Log call end details to report collector
    this.callReportCollector?.log('info', 'Call ended', {
      cause: (msg.params as any)?.cause,
      causeCode: (msg.params as any)?.causeCode,
      sipCode: (msg.params as any)?.sipCode,
      sipReason: (msg.params as any)?.sipReason,
    });

    // Stop debug stats collection before ending the call
    this.stopDebugStats();
    this.stopQualityMetrics();

    this.closePeerAfterCallReport('done');
    this.setState('ended');
  };

  // --- Call Report Collector Integration ---

  private startCallReportCollector(): void {
    if (!this.callReportCollector) return;

    const pc = this.peer?.getPeerConnection();
    if (!pc) {
      log.warn('[Call] Cannot start call report collector: no peer connection');
      return;
    }

    // Wire up peer event logging to collector
    if (this.peer) {
      this.peer.onPeerEventLog = (event, context) => {
        this.callReportCollector?.log('info', event, context);
      };
    }

    this.callReportCollector.start(pc as any);

    // Set up intermediate flush for long calls
    this.callReportCollector.onFlushNeeded = () => {
      this.flushIntermediateReport();
    };
  }

  private closePeerAfterCallReport(finalState: 'done' | 'dropped'): void {
    if (!this.callReportCollector) {
      this.peer?.close();
      return;
    }

    this.stopAndPostCallReport(finalState)
      .catch((err) => {
        log.error('[Call] Failed to stop and post call report:', err);
      })
      .finally(() => {
        this.peer?.close();
      });
  }

  private async stopAndPostCallReport(finalState: 'active' | 'done' | 'dropped'): Promise<void> {
    if (!this.callReportCollector) return;
    if (this.callReportPostingStarted) return;
    this.callReportPostingStarted = true;

    await this.callReportCollector.stop();

    const callReportId = CALL_REPORT_ID;
    if (!callReportId) {
      log.warn('[Call] Cannot post call report: missing call_report_id');
      return;
    }

    const summary = this.buildReportSummary(finalState);
    const payload = this.callReportCollector.buildPayload(summary);

    this.callReportCollector
      .sendPayload(payload, callReportId, this.connection.host, VOICE_SDK_ID)
      .then(() => {
        log.debug('[Call] Posted call report');
      })
      .catch((err) => {
        log.error('[Call] Failed to send call report:', err);
      });
  }

  private flushIntermediateReport(): void {
    if (!this.callReportCollector) return;

    const callReportId = CALL_REPORT_ID;
    if (!callReportId) return;

    const summary = this.buildReportSummary('active');
    const payload = this.callReportCollector.flush(summary);

    this.callReportCollector
      .sendPayload(payload, callReportId, this.connection.host, VOICE_SDK_ID)
      .catch((err) => {
        log.error('[Call] Failed to send intermediate call report:', err);
      });

    log.debug(`[Call] Flushed intermediate call report segment ${payload.segment}`);
  }

  private buildReportSummary(state: 'active' | 'done' | 'dropped'): CallReportSummary {
    const endTimestamp = state === 'active' ? null : new Date().toISOString();
    let durationSeconds: number | null = null;
    if (endTimestamp) {
      durationSeconds =
        (new Date(endTimestamp).getTime() - new Date(this.callStartTimestamp).getTime()) / 1000;
      durationSeconds = Math.round(durationSeconds * 100) / 100;
    }

    return {
      callId: this.callId,
      destinationNumber: this.options.destinationNumber || null,
      callerNumber: this.options.callerIdNumber || null,
      direction: this.direction === 'inbound' ? 'INCOMING' : 'OUTGOING',
      state,
      durationSeconds,
      telnyxSessionId: this.telnyxSessionId,
      telnyxLegId: this.telnyxLegId,
      voiceSdkSessionId: this.sessionId,
      sdkVersion: this.sdkIdentity.version,
      startTimestamp: this.callStartTimestamp,
      endTimestamp,
    };
  }
}
