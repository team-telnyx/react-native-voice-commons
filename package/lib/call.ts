import { v2LocalCandidateServer, v2ServerCandidateKey } from './call-report-v2-ice';
import type { V2IceCandidateInput } from './call-report-v2';
import { v2AddPairTotals, v2AudioDetails, v2AudioTransceiver, v2CodecDetails, v2Defined, v2PeerState, v2Read } from './call-report-v2-media';
import { DEFAULT_PROD_ICE_SERVERS } from './ice-servers';
import { v2EndReason, v2ObservationNow, V2MediaTracker } from './call-report-v2';
import { V2TimingMarks, v2CallTimingsPayload, v2IceServerInfos, type V2JsonObject, type V2TimingMark } from './v2-host-events';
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
import type { CandidateEvidence, RecoveryWarning } from './signaling-health-monitor';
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
import { QualityWarningMonitor, type TelnyxQualityWarning } from './quality-warning-monitor';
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

/** Coded SDK error vocabulary mirrored from the JS/Flutter error registries. */
export const V2_SDK_ERROR_CODES = {
  SDP_CREATE_ANSWER_FAILED: '40002',
  SDP_SET_REMOTE_DESCRIPTION_FAILED: '40004',
  MEDIA_MICROPHONE_PERMISSION_DENIED: '42001',
  MEDIA_DEVICE_NOT_FOUND: '42002',
  MEDIA_GET_USER_MEDIA_FAILED: '42003',
  ICE_RESTART_FAILED: '47001',
  WEBSOCKET_ERROR: '45002',
  RECONNECTION_EXHAUSTED: '45003',
  NETWORK_OFFLINE: '48001',
} as const;

/**
 * B2: the JS error-registry entries (constants-errors.ts) of the session errors a
 * network loss raises. They are recorded on every call with an open V2 report so
 * the call's errors[] carries them, like the native Android netloss contract.
 */
export const V2_SESSION_ERRORS = {
  '45002': { name: 'WEBSOCKET_ERROR', message: 'Connection to server lost', fatal: false },
  '45003': { name: 'RECONNECTION_EXHAUSTED', message: 'Unable to reconnect to server', fatal: true },
  '48001': { name: 'NETWORK_OFFLINE', message: 'Device is offline', fatal: false },
} as const;
export type V2SessionErrorCode = keyof typeof V2_SESSION_ERRORS;

/**
 * getUserMedia rejections are not always `Error`s: react-native-webrtc rejects
 * with its own MediaStreamError, a plain `{ name, message, constraintName }`
 * class (W3C MediaStreamError shape). Read name/message from any such object.
 */
function mediaErrorFields(error: unknown): { name?: string; message?: string } {
  if (typeof error !== 'object' || error === null) return {};
  const { name, message } = error as { name?: unknown; message?: unknown };
  return {
    ...(typeof name === 'string' && name ? { name } : {}),
    ...(typeof message === 'string' ? { message } : {}),
  };
}

/**
 * JS-parity getUserMedia classification (js-errors registry): the permission
 * denial is 42001, a missing/overconstrained device is 42002, and every other
 * getUserMedia failure keeps 42003.
 */
function classifyGetUserMediaError(error: unknown): { code: string; name: string } {
  const errorName = mediaErrorFields(error).name;
  if (errorName === 'NotAllowedError' || errorName === 'SecurityError' || errorName === 'PermissionDeniedError') {
    return { code: V2_SDK_ERROR_CODES.MEDIA_MICROPHONE_PERMISSION_DENIED, name: 'MEDIA_MICROPHONE_PERMISSION_DENIED' };
  }
  if (errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError' || errorName === 'OverconstrainedError') {
    return { code: V2_SDK_ERROR_CODES.MEDIA_DEVICE_NOT_FOUND, name: 'MEDIA_DEVICE_NOT_FOUND' };
  }
  return { code: V2_SDK_ERROR_CODES.MEDIA_GET_USER_MEDIA_FAILED, name: 'MEDIA_GET_USER_MEDIA_FAILED' };
}

const GET_USER_MEDIA_ERROR_NAMES = new Set([
  'NotAllowedError',
  'NotFoundError',
  'NotReadableError',
  'OverconstrainedError',
  'AbortError',
  'SecurityError',
  'DOMException',
]);

const isGetUserMediaError = (error: unknown): boolean =>
  GET_USER_MEDIA_ERROR_NAMES.has(mediaErrorFields(error).name ?? '');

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
  isReattach?: boolean;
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
  isReattach?: boolean;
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
    isReattach = false,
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
      isReattach,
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
    call.noteV2PeerCreated();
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
  private v2Handle?: Promise<import('./call-report-v2').V2CallHandle>;
  private v2Chain: Promise<void> = Promise.resolve();
  private v2Queued = 0;
  private v2Timer?: ReturnType<typeof setInterval>;
  private v2StatsInFlight?: Promise<void>;
  private v2Finished = false;
  private v2Answered = false;
  private v2LocalEnd = false;
  private v2Cause?: string;
  private v2CauseCode?: number;
  private v2SipCode?: number;
  private v2SipReason?: string;
  private v2LastState: import('./call-report-v2').V2CallState = 'new';
  private v2StartedAt = 0;
  private v2LastSampleAt = 0;
  private readonly v2MediaTracker = new V2MediaTracker();
  private v2SelectedPairId?: string;
  private v2PairChanges = 0;
  private v2IceStatsTimer?: ReturnType<typeof setTimeout>;
  private readonly v2PendingLocalIce = new Map<Omit<V2IceCandidateInput, 'callHandle'>, {
    key: NonNullable<ReturnType<typeof v2ServerCandidateKey>>;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private v2RemoteCandidateLine?: string;
  private readonly v2QualityMonitor: QualityWarningMonitor | null;
  private v2QualitySampleCounter = 0;
  private v2TerminalInitiator?: string;
  private v2TerminalRecovering = false;
  // Gap #3: a reattach leg reports `recovering` (not `requesting`) until it is active.
  private v2Reattaching = false;
  private v2TerminalFlush?: Promise<void>;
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
    isReattach = false,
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
    this.v2QualityMonitor = connection.callReportV2
      ? new QualityWarningMonitor(this.callId, (warning) => this.observeV2QualityWarning(warning))
      : null;
    if (connection.callReportV2) {
      this.v2StartedAt = this.v2LastSampleAt = v2ObservationNow();
      this.v2Handle = connection.callReportV2.beginCall(this.callId);
      // Mark a rejected setup handled immediately, before a later lifecycle callback.
      this.v2Handle.catch(() => log.warn('[CallReportV2] Call ownership rejected'));
    }
    this.direction = direction;
    this.state = callState;
    this.v2LastState = callState === 'connecting' ? 'requesting' : callState === 'dropped' ? 'recovering' : callState === 'ended' ? 'hangup' : callState;
    this.v2Answered = callState === 'active';
    const initialTimestamp = new Date().toISOString();
    // Gap #3 (JS BaseCall: a call built with recoveredCallId starts in State.Recovering).
    // JS never records `recovering` as last_state, so the reattach leg's stays `new`.
    this.v2Reattaching = isReattach && callState !== 'active';
    if (this.v2Reattaching) this.v2LastState = 'new';
    const initialV2State = this.v2Reattaching ? 'recovering' : this.v2LastState;
    const customIceServers = !!options.peerConnectionOptions?.iceServers?.length;
    const iceServersCount = customIceServers ? options.peerConnectionOptions!.iceServers!.length : DEFAULT_PROD_ICE_SERVERS.length;
    // JS _startedOptions: the remote party's number/name inbound, the app's caller id outbound.
    const v2Text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);
    const callerNumber = v2Text(direction === 'inbound' ? options.remoteCallerIdNumber : options.callerIdNumber);
    const callerName = v2Text(direction === 'inbound' ? options.remoteCallerIdName : options.callerIdName);
    const destinationNumber = v2Text(options.destinationNumber);
    const customHeaderNames = (options.customHeaders ?? []).map((header) => header?.name).filter((name): name is string => !!v2Text(name));
    // Native #903 / JS: raw_call_options is the app's own call options (credential-free: names
    // only for headers); extra carries the ICE servers the peer will use and reachability.
    const rawCallOptions: V2JsonObject = {
      ...(callerName !== undefined && { caller_name: callerName }),
      ...(callerNumber !== undefined && { caller_number: callerNumber }),
      ...(customHeaderNames.length > 0 && { custom_header_names: customHeaderNames }),
      ...(destinationNumber !== undefined && { destination_number: destinationNumber }),
    };
    const online = connection.v2Online?.();
    const startedExtra: V2JsonObject = {
      ice_servers: v2IceServerInfos(customIceServers ? options.peerConnectionOptions!.iceServers! : DEFAULT_PROD_ICE_SERVERS),
      ...(online !== undefined && { online }),
    };
    this.queueV2(async (owner, callHandle) => owner.submit([
      { kind: 'callStarted', callHandle, direction,
        ...(Object.keys(rawCallOptions).length > 0 && { payload_fields: { raw_call_options: rawCallOptions } }),
        payload_extra: startedExtra, trickleIce: options.peerConnectionOptions?.useTrickleIce === true,
        forceRelay: options.peerConnectionOptions?.iceTransportPolicy === 'relay', isReattach,
        audioEnabled: options.audio !== false, videoEnabled: false, iceServersCount, customIceServers,
        ...(callerNumber !== undefined && { callerNumber }), ...(callerName !== undefined && { callerName }),
        ...(destinationNumber !== undefined && { destinationNumber }), customHeaderNames,
        timestamp: initialTimestamp },
      // JS BaseCall: an inbound leg is created `new`, then the INVITE makes it `ringing`.
      ...(direction === 'inbound' && initialV2State === 'ringing'
        ? [{ kind: 'callState' as const, callHandle, state: 'new' as const, timestamp: initialTimestamp }] : []),
      { kind: 'callState', callHandle, state: initialV2State, timestamp: initialTimestamp },
    ]));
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
          this.observeV2CodedError(V2_SDK_ERROR_CODES.ICE_RESTART_FAILED, 'ICE_RESTART_FAILED', error);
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
          this.observeV2CodedError(V2_SDK_ERROR_CODES.SDP_SET_REMOTE_DESCRIPTION_FAILED, 'SDP_SET_REMOTE_DESCRIPTION_FAILED', error);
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
      onWarning: (warning) => this.observeV2RecoveryWarning(warning),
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

    this.markV2Timing('answer-called');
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

    let attachedPeer;
    try {
      attachedPeer = await this.peer.attachLocalStream({ audio: true, video: false });
    } catch (error) {
      if (isGetUserMediaError(error)) {
        this.observeV2MediaFailure(error);
      }
      throw error;
    }
    this.observeV2MediaGranted();
    try {
      await attachedPeer.createAnswer();
    } catch (error) {
      this.observeV2CodedError(V2_SDK_ERROR_CODES.SDP_CREATE_ANSWER_FAILED, 'SDP_CREATE_ANSWER_FAILED', error);
      throw error;
    }

    if (!this.isTrickleIceEnabled()) {
      await this.peer.waitForIceGatheringComplete();
    }

    const pushAnswerParams = this.pushWhenActive
      ? {
          pushWhenActive: true,
          pushDeviceToken: this.pushDeviceToken,
        }
      : {};

    this.markV2Timing('send-sdp');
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
      let attachedPeer;
      try {
        attachedPeer = await this.peer.attachLocalStream({ audio: true, video: false });
      } catch (error) {
        if (isGetUserMediaError(error)) {
          this.observeV2MediaFailure(error);
        }
        throw error;
      }
      this.observeV2MediaGranted();
      try {
        await attachedPeer.createAnswer();
      } catch (error) {
        this.observeV2CodedError(V2_SDK_ERROR_CODES.SDP_CREATE_ANSWER_FAILED, 'SDP_CREATE_ANSWER_FAILED', error);
        throw error;
      }
      log.debug('[Call] Local stream attached, creating answer');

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
    this.v2LocalEnd = true;
    // State-dependent default cause code (backport of JS SDK PR #528).
    // USER_BUSY/17 for pre-answer (declined) calls — matches JS SDK PR #528
    // to prevent the platform from retrying the INVITE.
    const isPreAnswer =
      this.state === 'new' || this.state === 'ringing' || this.state === 'connecting';
    const defaultCause = isPreAnswer ? 'USER_BUSY' : 'NORMAL_CLEARING';
    const defaultCauseCode = isPreAnswer ? 17 : 16;
    this.v2Cause = defaultCause;
    this.v2CauseCode = defaultCauseCode;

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
    let reportedPeer: Peer | undefined;
    try {
      this.peer = await Peer.createOffer(this.options, this.v2Handle ? (peer) => {
        this.peer = reportedPeer = peer;
        this.noteV2PeerCreated();
      } : undefined);
    } catch (error) {
      if (isGetUserMediaError(error)) {
        this.observeV2MediaFailure(error);
      }
      throw error;
    }
    if (this.peer !== reportedPeer) this.noteV2PeerCreated();
    this.observeV2MediaGranted();
    this.setupTrickleIceCallbacks();
    this.wireIceRecovery();

    // Initialize WebRTC reporter if debug mode is enabled
    if (this.debugEnabled) {
      this.initializeReporter();
    }

    // Store the custom headers we're sending with the invite
    this.inviteCustomHeaders = this.options.customHeaders || null;

    // JS E1 parity: the outbound path is new -> requesting -> trying -> hangup ->
    // destroy. `requesting` is emitted when the invite is about to be sent and
    // `trying` on the CALL CREATED reply; the public call state stays untouched.
    this.observeV2State('requesting');
    try {
      this.markV2Timing('send-sdp');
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
      this.observeV2State('trying');

      if (this.isTrickleIceEnabled()) {
        this.peer.flushPendingLocalCandidates();
      }
    } catch (error) {
      this.peer.clearPendingLocalCandidates();
      throw error;
    }
  };

  /**
   * Emits one V2 `call_state` without changing the public call state. Used for
   * the JS-parity dialing states (`requesting`, `trying`) that the RN public
   * state machine has no member for.
   */
  private observeV2State = (state: import('./call-report-v2').V2CallState) => {
    const observedAt = new Date().toISOString();
    // JS: last_state never records hangup/destroy/purge/recovering.
    if (!['hangup', 'destroy', 'purge', 'recovering'].includes(state)) this.v2LastState = state;
    const context = this.v2ContextFacts();
    this.queueV2(async (owner, callHandle) => owner.submit([...context(callHandle), { kind: 'callState', callHandle, state, timestamp: observedAt }]));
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
    const observedAt = new Date().toISOString();
    // JS: answering an inbound leg is `answering`; an outbound leg's setup is `requesting`.
    const mapped: import('./call-report-v2').V2CallState = state === 'connecting'
      ? (this.direction === 'inbound' ? 'answering' : 'requesting')
      : state === 'dropped' ? 'recovering' : state === 'ended' ? 'hangup' : state;
    // Gap #3 (JS parity): JS keeps a leg `active` while offline and moves it to `recovering`
    // only when the reattach replaces it (endV2ForAttachRecovery) or recovery gives up, so
    // `dropped` emits no V2 state. A reattach leg stays `recovering` (no `requesting`) until
    // active. A recovery give-up (JS hangup({isRecovering})) ends from `recovering` with no
    // Hangup call_state.
    const v2Silent = state === 'dropped' || (state === 'connecting' && this.v2Reattaching)
      || (state === 'ended' && this.v2TerminalRecovering);
    if (state === 'active') this.v2Reattaching = false;
    if (state !== 'ended' && !v2Silent) this.v2LastState = mapped;
    if (state === 'active') { this.v2Answered = true; this.startV2Stats(); this.markV2Timing('call-active'); this.maybeSendV2Timings(); }
    if (!v2Silent) {
      const context = this.v2ContextFacts();
      this.queueV2(async (owner, callHandle) => owner.submit([...context(callHandle), { kind: 'callState', callHandle, state: mapped, timestamp: observedAt }]));
    }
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
   * @internal
   * Ends a call whose reconnection has given up (the client reconnection
   * timeout, or the reattach fallback exhausting). JS/Android parity: the
   * recovering state is not terminal on its own, and the give-up terminal is
   * `network_lost` with Q.850 102 (RECOVERY_ON_TIMER_EXPIRE) and
   * `sdk:reconnection-timeout`. No BYE is sent — the session is already lost.
   */
  public endForReconnectionTimeout = (): void => {
    if (this.state === 'ended') {
      return;
    }
    log.debug(`[Call] Ending call ${this.callId}: reconnection gave up`);
    // B2: the give-up is the JS RECONNECTION_EXHAUSTED (45003, fatal), recorded on
    // the call before its terminal so the call's errors[] carries it.
    this.observeV2SessionError(V2_SDK_ERROR_CODES.RECONNECTION_EXHAUSTED);
    this.v2Cause = 'RECOVERY_ON_TIMER_EXPIRE';
    this.v2CauseCode = 102;
    this.v2TerminalInitiator = 'sdk:reconnection-timeout';
    this.v2TerminalRecovering = true;
    // Gap #3: the drop itself left the report `active`; the give-up ends it from `recovering`.
    if (!this.v2Finished) this.observeV2State('recovering');
    this.stopDebugStats();
    this.stopQualityMetrics();
    this.closePeerAfterCallReport('done');
    this.setState('ended');
  };

  /**
   * @internal
   * Gap #3: the backend attach replaced this leg. JS (VertoHandler attach recovery:
   * `matchedCall.hangup({isRecovering: true, initiator: 'sdk:attach-recovery'})`) moves the
   * old leg `active -> recovering` and ends it network_lost with no BYE and no
   * hangup/destroy. Only the V2 report ends here: the public state, the peer and the v1
   * report are untouched. Resolves once the terminal batch reached the owner, so the
   * replacement leg's beginCall (which retires same-id handles) is ordered after it.
   */
  public endV2ForAttachRecovery = (): Promise<void> => {
    if (!this.v2Handle || this.v2Finished) return this.v2TerminalFlush ?? Promise.resolve();
    this.v2TerminalInitiator = 'sdk:attach-recovery';
    this.v2TerminalRecovering = true;
    this.observeV2State('recovering');
    return this.finishV2Report(this.peer);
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
      clearInterval(this.v2Timer); this.v2Timer = undefined;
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
      this.v2QualityMonitor?.onIceConnectionStateChanged(state);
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
      this.v2QualityMonitor?.onPeerConnectionStateChanged(state);
      this.signalingHealthMonitor?.notifyPeerConnectionStateChange(state);
      // The peer connection is connected only once DTLS is (JS dtls-connected mark).
      // Native #903: call_timings go out from the stats sample that sees DTLS connected, so
      // that sample's first packet sent/received and ICE state are part of them.
      if (state === 'connected') { this.v2DtlsConnected = true; this.sendV2TimingsAfterSample(); }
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
      this.observeV2CodedError(V2_SDK_ERROR_CODES.ICE_RESTART_FAILED, 'ICE_RESTART_FAILED', error);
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
    this.markV2Timing('ringing');
    // The ids first, so the `ringing` call_state (and its listeners) already see them (JS _telnyxIds).
    this.telnyxLegId = msg.params.telnyx_leg_id;
    this.telnyxSessionId = msg.params.telnyx_session_id;
    this.setState('ringing');
  };

  private handleHangupEvent = (msg: ByeEvent) => {
    log.debug('[Call] Hangup event received', msg);

    const params = (msg.params ?? {}) as Partial<ByeEvent['params']>;
    this.v2Cause = this.v2OptionalCause(params.cause);
    this.v2CauseCode = this.v2OptionalCode(params.causeCode);
    this.v2SipCode = this.v2OptionalCode(params.sipCode);
    this.v2SipReason = this.v2OptionalCause(params.sipReason);
    this.v2SipCallId = this.v2OptionalCause((params as { sip_call_id?: unknown }).sip_call_id) ?? undefined;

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

  /**
   * KMP 0.2.12 C1/C2 context for the next call_state / call_ended, read NOW (JS readPeerStates at
   * setState time, _telnyxIds): the peer's four states and the provider ids when they changed.
   * Absent states stay absent; ids are sent only once per value (they are sticky in the bridge).
   */
  private v2ContextFacts(): (handle: import('./call-report-v2').V2CallHandle) => import('./call-report-v2').V2Fact[] {
    type V2PeerStateView = { signalingState?: unknown; iceConnectionState?: unknown; iceGatheringState?: unknown; connectionState?: unknown };
    const pc = ((): V2PeerStateView | null => {
      try { return (this.peer?.getPeerConnection?.() as V2PeerStateView | undefined) ?? null; } catch { return null; }
    })();
    const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);
    const states = pc ? {
      ...(text(pc.signalingState) && { signaling_state: text(pc.signalingState) }),
      ...(text(pc.iceConnectionState) && { ice_connection_state: text(pc.iceConnectionState) }),
      ...(text(pc.iceGatheringState) && { ice_gathering_state: text(pc.iceGatheringState) }),
      ...(text(pc.connectionState) && { connection_state: text(pc.connectionState) }),
    } : {};
    const ids = {
      ...(text(this.telnyxLegId) && { telnyx_leg_id: text(this.telnyxLegId) }),
      ...(text(this.telnyxSessionId) && { telnyx_session_id: text(this.telnyxSessionId) }),
      ...(text(this.v2SipCallId) && { sip_call_id: text(this.v2SipCallId) }),
    };
    const idsKey = JSON.stringify(ids);
    const sendIds = Object.keys(ids).length > 0 && idsKey !== this.v2SentIdsKey;
    if (sendIds) this.v2SentIdsKey = idsKey;
    return (call_handle) => [
      ...(sendIds ? [{ kind: 'callIdentifiers' as const, call_handle, ...ids }] : []),
      ...(Object.keys(states).length > 0 ? [{ kind: 'peerStates' as const, call_handle, ...states }] : []),
    ];
  }
  private v2SentIdsKey = '';
  private v2StatsFailures = 0;
  private v2FinalStatsUsed = false;
  private v2SipCallId: string | undefined;
  private queueV2(operation: (owner: import('./call-report-v2').CallReportV2Client, handle: import('./call-report-v2').V2CallHandle) => Promise<void>, terminal = false): void {
    const owner = this.connection.callReportV2, handle = this.v2Handle;
    if (!owner || !handle) return;
    if (!terminal && this.v2Queued >= 64) { log.warn('[CallReportV2] Call ingress dropped'); return; }
    this.v2Queued++;
    this.v2Chain = this.v2Chain.then(async () => operation(owner, await handle))
      .catch(() => { log.warn('[CallReportV2] Native fact rejected'); if (terminal) void owner.shutdown?.().catch(() => {}); })
      .finally(() => { this.v2Queued--; });
  }
  /**
   * JS call_timings (CallTelemetry._marks/_sendTimings): the call's own marks; the peer keeps
   * the WebRTC ones (Peer.v2Marks) and both merge when the one call_timings goes out, as soon
   * as the call is active and DTLS connected (complete), else at the end (complete: false).
   */
  private readonly v2TimingMarks = new V2TimingMarks();
  private v2TimingsSent = false;
  private v2DtlsConnected = false;
  /** JS `_firstPacketPerf` / `_firstPacketSentPerf`: the first stats sample with packets. */
  private v2FirstPacketReceivedAt: number | null = null;
  private v2FirstPacketSentAt: number | null = null;
  public markV2Timing(suffix: V2TimingMark): void {
    if (this.connection.callReportV2) this.v2TimingMarks.mark(suffix);
  }
  private maybeSendV2Timings(): void {
    if (this.v2TimingsSent || this.v2Finished) return;
    if (!this.v2DtlsConnected || this.v2TimingMarks.marks['call-active'] === undefined) return;
    const payload = this.takeV2Timings(true, this.peer);
    if (!payload) return;
    const timestamp = new Date().toISOString();
    this.queueV2(async (owner, callHandle) => owner.reportHostEvent('call_timings', payload, callHandle, timestamp));
  }
  private sendV2TimingsAfterSample(): void {
    const peer = this.peer;
    if (!peer || this.v2TimingsSent || this.v2Finished) { this.maybeSendV2Timings(); return; }
    void this.sampleV2(peer, true).finally(() => this.maybeSendV2Timings());
  }
  /** JS `_tick`: the first sample with received/sent packets dates the first packet marks. */
  private noteV2FirstPackets(numbers: Record<string, number>, at: number): void {
    if ((numbers['in.packetsReceived'] ?? 0) > 0) this.v2FirstPacketReceivedAt ??= at;
    if ((numbers['out.packetsSent'] ?? 0) > 0) this.v2FirstPacketSentAt ??= at;
  }
  /** The one call_timings payload (null once taken): the call's marks merged with the peer's. */
  private takeV2Timings(complete: boolean, peer: Peer | null): import('./v2-host-events').V2JsonObject | null {
    if (this.v2TimingsSent || !this.connection.callReportV2) return null;
    this.v2TimingsSent = true;
    const marks = new V2TimingMarks();
    marks.merge(this.v2TimingMarks);
    marks.merge(peer?.v2Marks);
    return v2CallTimingsPayload(this.v2StartedAt, marks, complete, this.v2FirstPacketReceivedAt, this.v2FirstPacketSentAt);
  }
  private noteV2PeerCreated(): void {
    this.v2LastSampleAt = v2ObservationNow();
    this.v2MediaTracker.reset();
    this.v2SelectedPairId = undefined;
    this.v2RemoteCandidateLine = undefined;
    this.flushV2LocalIce();
    const peer = this.peer;
    if (peer && this.v2Handle) {
      peer.onV2LocalCandidate = (candidate) => {
        if (this.peer === peer) this.reportV2LocalIceCandidate(candidate, peer);
      };
      peer.onV2PeerStateChange = () => {
        if (this.peer === peer) this.reportV2PeerStateTransition(peer);
      };
    }
    const timestamp = new Date().toISOString();
    this.queueV2(async (owner, callHandle) => owner.submit([{ kind: 'peerCreated', callHandle, timestamp }]));
  }
  /**
   * Native #903 reports call_peer_state_changed from the peer's state callbacks, so a transition
   * (checking -> connected, connected -> disconnected ...) carries previous_ice_state /
   * previous_peer_connection_state. The 1 s stats sample only sees the settled state, so each
   * ICE / peer connection state event also feeds the peer-state group: the live RTCPeerConnection
   * states over the last stats-derived content (DTLS details stay those last read from stats).
   */
  private reportV2PeerStateTransition(peer: Peer): void {
    if (!this.v2Handle || this.v2Finished) return;
    const pc = v2Read(() => peer.getPeerConnection());
    if (!pc) return;
    const live = v2PeerState(pc, undefined, []);
    if (!live) return;
    const last = this.v2MediaTracker.last('peer_state');
    const { extra: liveExtra, ...liveStates } = live as Record<string, unknown>;
    const lastExtra = last?.extra as Record<string, unknown> | undefined;
    const mergedExtra = { ...lastExtra, ...(liveExtra as Record<string, unknown> | undefined) };
    const peerState = {
      ...last,
      ...liveStates,
      ...(Object.keys(mergedExtra).length ? { extra: mergedExtra } : {}),
    };
    const snapshots = this.v2MediaTracker.next({
      sending: this.v2SendingState(this.v2LocalAudioTrack()),
      configuration: peer.v2MediaConfiguration,
      peerState,
    });
    for (const payload of snapshots) {
      this.queueV2(async (owner, callHandle) => owner.reportMediaSnapshot({ callHandle, payload }));
    }
  }
  private startV2Stats(): void {
    if (!this.v2Handle || this.v2Timer || this.v2Finished) return;
    this.v2LastSampleAt = v2ObservationNow();
    this.emitV2InitialMediaSnapshot();
    this.v2Timer = setInterval(() => { if (this.peer && !this.v2Finished) void this.sampleV2(this.peer); }, 1000);
  }
  private emitV2InitialMediaSnapshot(): void {
    // Rule 2: the call's first media snapshot must carry `sending` when it is
    // measurable, so the initial record is emitted when the sampling loop arms.
    for (const payload of this.v2MediaTracker.next({
      sending: this.v2SendingState(this.v2LocalAudioTrack()), configuration: this.peer?.v2MediaConfiguration,
    })) {
      this.queueV2(async (owner, callHandle) => owner.reportMediaSnapshot({ callHandle, payload }));
    }
  }
  private sampleV2(peer: Peer, fresh = false): Promise<void> {
    if (this.v2StatsInFlight) return fresh ? this.v2StatsInFlight.then(() => this.sampleV2(peer)) : this.v2StatsInFlight;
    const pendingIce = [...this.v2PendingLocalIce.keys()];
    let pc: ReturnType<Peer['getPeerConnection']>;
    let stats: Promise<any>;
    try {
      pc = peer.getPeerConnection();
      if (!pc) return Promise.resolve();
      stats = Promise.resolve(pc.getStats());
    } catch {
      log.warn('[CallReportV2] Native stats unavailable');
      return Promise.resolve();
    }
    let timeout: ReturnType<typeof setTimeout>;
    const sample = Promise.race([stats, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('V2 stats timeout')), 500);
    })    ]).then((report: any) => {
      if (peer !== this.peer) return; // Late replaced-peer callbacks cannot contaminate the current baseline.
      const rows: any[] = []; report.forEach((row: any) => rows.push(row));
      if (fresh) this.v2FinalStatsUsed = rows.length > 0;
      this.flushV2LocalIce(rows, pendingIce);
      const audio = (type: string) => rows.find((row) => row.type === type && (row.kind ?? row.mediaType) === 'audio');
      const inRow = audio('inbound-rtp');
      const outRow = audio('outbound-rtp');
      const transport = rows.find((row) => row.type === 'transport' && row.selectedCandidatePairId) ??
        rows.find((row) => row.type === 'transport');
      const pairId = transport?.selectedCandidatePairId;
      const pair = this.v2StatsReportFor(rows, pairId);
      if (typeof pairId === 'string' && pairId.length > 0 && pairId !== this.v2SelectedPairId) {
        this.v2SelectedPairId = pairId;
        this.v2PairChanges++;
      }
      const numbers: Record<string, number> = {};
      for (const [prefix, row] of [['in', inRow], ['out', outRow],
        ['rin', audio('remote-inbound-rtp')], ['rout', audio('remote-outbound-rtp')],
        ['src', audio('media-source')], ['play', rows.find((row) => row.type === 'media-playout')],
        ['pair', pair], ['tr', transport]] as const) {
        if (row) for (const [key, value] of Object.entries(row)) if (typeof value === 'number' && Number.isFinite(value)) numbers[prefix + '.' + key] = value;
      }
      v2AddPairTotals(numbers, rows);
      const now = v2ObservationNow(), intervalMs = Math.max(1, now - this.v2LastSampleAt);
      this.noteV2FirstPackets(numbers, now);
      // The ICE transport state in the stats is an observation of ICE connected too (the
      // react-native-webrtc legacy iceconnectionstatechange can trail the DTLS one).
      if (transport?.iceState === 'connected' || transport?.iceState === 'completed' ||
        (pair?.state === 'succeeded' && pair?.nominated === true)) peer.v2Marks.mark('ice-connected');
      this.v2LastSampleAt = now;
      const timestamp = new Date().toISOString();
      // Media-snapshot groups follow the protobuf rule 2 via the pure tracker:
      // the codec and candidate objects are decoded from the same stats rows.
      const localCandidateRow = this.v2StatsReportFor(rows, pair?.localCandidateId);
      const remoteCandidateRow = this.v2StatsReportFor(rows, pair?.remoteCandidateId);
      const localCandidate = this.v2CandidateObjectFor(localCandidateRow, true);
      const remoteCandidate = this.v2CandidateObjectFor(remoteCandidateRow);
      const codecIn = this.v2CodecObjectFor(inRow?.codecId, rows);
      const codecOut = this.v2CodecObjectFor(outRow?.codecId, rows);
      const transceiver = v2AudioTransceiver(pc);
      const inputTrack = v2Read(() => transceiver?.sender?.track) ?? this.v2LocalAudioTrack();
      const codecDetails = v2CodecDetails(transceiver, inRow, outRow);
      const snapshots = this.v2MediaTracker.next({
        sending: this.v2SendingState(inputTrack),
        audioDetails: v2AudioDetails(transceiver, inputTrack),
        peerState: v2PeerState(pc, transport, rows),
        configuration: peer.v2MediaConfiguration,
        codec: codecIn || codecOut || codecDetails.target_bitrate_bps != null
          ? { ...v2Defined({ codec_in: codecIn, codec_out: codecOut }), ...codecDetails }
          : undefined,
        candidatePair: localCandidate && remoteCandidate
          ? {
              local_candidate: localCandidate, remote_candidate: remoteCandidate,
              pair_changes: this.v2PairChanges,
              ...this.v2PairDetails(pair),
            }
          : undefined,
      });
      const sinceGatheringStartedMs = peer.sinceIceGatheringStartedMs ?? undefined;
      const iceGatheringState = peer.iceGatheringStateName ?? undefined;
      this.reportV2RemoteIceCandidate(this.v2CandidateSdpLine(remoteCandidateRow), sinceGatheringStartedMs, iceGatheringState);
      this.feedV2QualityMonitor(inRow, outRow, pair);
      this.queueV2(async (owner, callHandle) => owner.submit([{ kind: 'stats', callHandle, numbers, intervalMs, candidatePairId: pair?.id, timestamp }]));
      for (const payload of snapshots) {
        this.queueV2(async (owner, callHandle) => owner.reportMediaSnapshot({ callHandle, payload }));
      }
    }).catch(() => {
      // JS _statsFailures: a failed or timed-out getStats() loses this interval only.
      this.v2StatsFailures++;
      log.warn('[CallReportV2] Native stats unavailable');
    }).finally(() => { clearTimeout(timeout!); this.v2StatsInFlight = undefined; });
    this.v2StatsInFlight = sample;
    return sample;
  }
  private v2OptionalCause(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private v2OptionalCode(value: unknown): number | undefined {
    const code = Number(value);
    // Same normalization as the JS SDK telemetry: zero and non-numbers are absent.
    return Number.isFinite(code) && code > 0 ? code : undefined;
  }

  private reportV2LocalIceCandidate(candidate: TrickleIceCandidate, peer: Peer): void {
    if (this.v2Finished) return;
    const line = candidate?.candidate;
    if (typeof line !== 'string' || line.length === 0) return;
    const input: Omit<V2IceCandidateInput, 'callHandle'> = {
      candidateLine: line,
      side: 'local',
      signaled: true,
      timestamp: new Date().toISOString(),
      sinceGatheringStartedMs: peer.sinceIceGatheringStartedMs ?? undefined,
      sdpMid: candidate.sdpMid || undefined,
      sdpMLineIndex: candidate.sdpMLineIndex != null && candidate.sdpMLineIndex >= 0
        ? candidate.sdpMLineIndex : undefined,
      iceGatheringState: peer.iceGatheringStateName || undefined,
    };
    const key = v2ServerCandidateKey(line);
    if (!key) {
      this.queueV2(async (owner, callHandle) => owner.reportIceCandidate({ ...input, callHandle }));
      return;
    }

    const timeout = setTimeout(() => this.flushV2LocalIce([], [input]), 1500);
    this.v2PendingLocalIce.set(input, { key, timeout });
    if (!this.v2Timer && !this.v2IceStatsTimer) {
      // Gathering can finish before the call answers and arms regular media sampling.
      this.v2IceStatsTimer = setTimeout(() => {
        this.v2IceStatsTimer = undefined;
        if (this.peer === peer && !this.v2Finished) void this.sampleV2LocalIce(peer);
      }, 750);
    }
  }

  private async sampleV2LocalIce(peer: Peer): Promise<void> {
    const pending = [...this.v2PendingLocalIce.keys()];
    try {
      const report = await peer.getPeerConnection()?.getStats();
      if (!report || this.peer !== peer || this.v2Finished) return;
      const rows: any[] = [];
      report.forEach((row: any) => rows.push(row));
      this.flushV2LocalIce(rows, pending);
    } catch {
      // The per-candidate timeout reports the original observation if stats fail.
    }
  }

  private flushV2LocalIce(rows: any[] = [], inputs = [...this.v2PendingLocalIce.keys()]): void {
    for (const input of inputs) {
      const pending = this.v2PendingLocalIce.get(input);
      if (!pending) continue;
      clearTimeout(pending.timeout);
      this.v2PendingLocalIce.delete(input);
      const server = v2LocalCandidateServer(pending.key, rows);
      this.queueV2(async (owner, callHandle) => owner.reportIceCandidate({ ...input, ...server, callHandle }));
    }
    if (!this.v2PendingLocalIce.size) {
      clearTimeout(this.v2IceStatsTimer);
      this.v2IceStatsTimer = undefined;
    }
  }

  private reportV2RemoteIceCandidate(line: string | null, sinceGatheringStartedMs?: number, gatheringState?: string): void {
    if (!line || line === this.v2RemoteCandidateLine || this.v2Finished) return;
    this.v2RemoteCandidateLine = line;
    this.queueV2(async (owner, callHandle) => owner.reportIceCandidate({
      callHandle,
      candidateLine: line,
      side: 'remote',
      ...(sinceGatheringStartedMs != null && { sinceGatheringStartedMs }),
      ...(gatheringState != null && gatheringState.length > 0 && { iceGatheringState: gatheringState }),
    }));
  }

  /**
   * B1: a network change while this call's V2 report is open is attributed to
   * the call, like JS (`network_changed` goes to every active call, one record
   * each). Queued on the call's own chain so it stays ordered with the call's
   * state changes. Returns false when the call has no open V2 report.
   */
  public observeV2NetworkChanged(input: Omit<import('./call-report-v2').V2NetworkChangedInput, 'callHandle'>): boolean {
    if (!this.v2Handle || this.v2Finished) return false;
    this.queueV2(async (owner, callHandle) => owner.reportNetworkChanged({ ...input, callHandle }));
    return true;
  }

  /**
   * B3: JS media_permission (Peer onMediaAccess -> session.mediaAccess) for this
   * call's own getUserMedia answer: microphone, granted unless it failed; a refusal
   * carries the platform error with its JS error-registry code (42001 denial,
   * 42002 missing device, 42003 otherwise). Emitted before the coded error.
   */
  private observeV2MediaPermission(error?: unknown): void {
    if (this.v2Finished) return;
    const timestamp = new Date().toISOString();
    if (error === undefined) {
      this.queueV2(async (owner, callHandle) =>
        owner.reportMediaPermission({ callHandle, kind: 'microphone', granted: true, timestamp }));
      return;
    }
    const classified = classifyGetUserMediaError(error);
    const fields = mediaErrorFields(error);
    const name = fields.name ?? classified.name;
    const message = fields.message ?? String(error);
    this.queueV2(async (owner, callHandle) => owner.reportMediaPermission({
      callHandle, kind: 'microphone', granted: false, timestamp,
      error: { name, message: message || classified.name, code: classified.code },
    }));
  }

  /**
   * Answer gate: the host refused RECORD_AUDIO before answering this call, so getUserMedia never
   * ran. Records exactly what JS records when answer()'s getUserMedia is denied: this call's
   * media_permission (granted false, NotAllowedError) and the fatal 42001 error. The host then
   * declines the call itself; reporting never changes the call flow.
   */
  public observeV2MicrophoneDenied(): void {
    const error = Object.assign(new Error('Microphone permission denied'), { name: 'NotAllowedError' });
    const classified = classifyGetUserMediaError(error);
    this.observeV2MediaPermission(error);
    this.observeV2CodedError(classified.code, classified.name, error, true);
  }

  /** B3: the granted media_permission, only when this call's peer itself ran getUserMedia. */
  private observeV2MediaGranted(): void {
    if (this.peer?.takeV2MediaGranted?.()) this.observeV2MediaPermission();
  }

  /** B2: one coded session error (45002/45003/48001) recorded on this call's V2 report. */
  public observeV2SessionError(code: V2SessionErrorCode): void {
    const entry = V2_SESSION_ERRORS[code];
    this.observeV2CodedError(code, entry.name, new Error(entry.message), entry.fatal);
  }

  /**
   * JS SignalingHealthMonitor recovery warnings (36003 with reason/source, 36004 with reason):
   * the JS telemetry observer sends every telnyx.warning as a `warning` event whose other
   * fields land in `extra`; native #903 reports them through `emitWarning(code, token, extra)`.
   */
  private observeV2RecoveryWarning(warning: RecoveryWarning): void {
    if (this.v2Finished) return;
    this.queueV2(async (owner, callHandle) => owner.reportCallWarning({
      callHandle,
      code: warning.code,
      name: warning.name,
      message: warning.message,
      extra: warning.extra,
    }));
  }

  private observeV2QualityWarning(warning: TelnyxQualityWarning): void {
    if (this.v2Finished) return;
    this.queueV2(async (owner, callHandle) => owner.reportCallWarning({
      callHandle,
      code: warning.code,
      ...(warning.name ? { name: warning.name } : {}),
      ...(warning.metric != null && { metric: warning.metric }),
      ...(warning.value != null && { value: warning.value }),
      ...(warning.threshold != null && { threshold: warning.threshold }),
      ...(warning.message ? { message: warning.message } : {}),
    }));
  }

  /** One coded SDK error, attributed to this call. SDK-wide errors have no call lease and stay absent. */
  private observeV2CodedError(code: string, name: string, error: unknown, isFatal = false): void {
    if (this.v2Finished) return;
    const message = mediaErrorFields(error).message ?? String(error);
    this.queueV2(async (owner, callHandle) => owner.reportError({
      callHandle,
      ...(name ? { name } : {}),
      message: message.length > 0 ? message : name,
      code,
      isFatal,
    }));
  }

  /**
   * JS-parity media failure handling (E5): the failure is recorded on this
   * call's V2 report with the JS-vocabulary code (42001 for a permission
   * denial, 42002 for a missing device, 42003 otherwise) and the call ends
   * cleanly with end_reason `failed` (JS `_onMediaError` ->
   * `hangup({ initiator: 'sdk:media-error' }, false)`). The rejection the
   * caller already receives is unchanged and the failure is not pushed to any
   * app-facing error event, mirroring the Android E5 lesson.
   */
  private observeV2MediaFailure(error: unknown): void {
    const classified = classifyGetUserMediaError(error);
    this.observeV2MediaPermission(error);
    this.observeV2CodedError(classified.code, classified.name, error, true);
    if (this.state === 'ended') return;
    this.v2Cause = this.state === 'new' || this.state === 'ringing' || this.state === 'connecting' ? 'USER_BUSY' : 'NORMAL_CLEARING';
    this.v2CauseCode = this.v2Cause === 'USER_BUSY' ? 17 : 16;
    this.v2TerminalInitiator = 'sdk:media-error';
    this.stopDebugStats();
    this.stopQualityMetrics();
    this.closePeerAfterCallReport('done');
    this.setState('ended');
  }

  /**
   * Feeds the per-interval quality-warning monitor from the V2 stats sampler.
   * The V1 collector cadence (default 5s) is preserved so the Flutter-validated
   * breach/silence counters keep their wall-clock meaning.
   */
  private feedV2QualityMonitor(inRow: any, outRow: any, pair: any): void {
    const monitor = this.v2QualityMonitor;
    if (!monitor) return;
    const intervalSeconds = Math.max(1, this.callReportConfig.callReportInterval || 5);
    this.v2QualitySampleCounter++;
    if (this.v2QualitySampleCounter % intervalSeconds !== 0) return;
    const numberOr = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    monitor.checkStats({
      intervalStartUtc: '',
      intervalEndUtc: '',
      audio: {
        outbound: outRow ? {
          packetsSent: outRow.packetsSent ?? 0,
          bytesSent: outRow.bytesSent ?? 0,
          audioLevelAvg: numberOr(outRow.audioLevel),
          bitrateAvg: null,
        } : null,
        inbound: inRow ? {
          packetsReceived: inRow.packetsReceived ?? 0,
          bytesReceived: inRow.bytesReceived ?? 0,
          packetsLost: inRow.packetsLost ?? 0,
          packetsDiscarded: inRow.packetsDiscarded ?? 0,
          jitterBufferDelay: null,
          jitterBufferEmittedCount: null,
          totalSamplesReceived: null,
          concealedSamples: null,
          concealmentEvents: null,
          audioLevelAvg: numberOr(inRow.audioLevel),
          jitterAvg: typeof inRow.jitter === 'number' && Number.isFinite(inRow.jitter) ? inRow.jitter * 1000 : null,
          bitrateAvg: null,
        } : null,
      },
      connection: {
        roundTripTimeAvg: numberOr(pair?.currentRoundTripTime),
        packetsSent: pair?.packetsSent ?? 0,
        packetsReceived: pair?.packetsReceived ?? 0,
        bytesSent: pair?.bytesSent ?? 0,
        bytesReceived: pair?.bytesReceived ?? 0,
      },
      ...(pair?.id ? { ice: { id: pair.id } } : {}),
    });
  }

  private v2LocalAudioTrack() {
    return v2Read(() => this.options.localStream?.getTracks?.().find((track) => track?.kind === 'audio'));
  }

  private v2SendingState(track?: { enabled: boolean }): boolean | undefined {
    return v2Read(() => typeof track?.enabled === 'boolean' ? track.enabled : undefined);
  }

  private v2StatsReportFor(rows: any[], reportId: unknown): any | null {
    if (typeof reportId !== 'string' || reportId.length === 0) return null;
    return rows.find((row) => row.id === reportId) ?? null;
  }

  /** Builds the contract-shaped codec object; null when the row is incomplete. */
  private v2CodecObjectFor(codecId: unknown, rows: any[]): Record<string, unknown> | null {
    if (typeof codecId !== 'string' || codecId.length === 0) return null;
    const row = rows.find((candidate) => candidate.type === 'codec' && candidate.id === codecId);
    if (!row) return null;
    const mimeType = row.mimeType ?? row.mime_type;
    const clockRate = row.clockRate ?? row.clock_rate;
    const payloadType = row.payloadType ?? row.payload_type;
    if (
      typeof mimeType !== 'string' ||
      typeof clockRate !== 'number' ||
      typeof payloadType !== 'number' ||
      typeof row.channels !== 'number'
    ) {
      return null;
    }
    return {
      mime_type: mimeType,
      clock_rate: clockRate,
      channels: row.channels,
      payload_type: payloadType,
      ...(typeof row.sdpFmtpLine === 'string' && { sdp_fmtp_line: row.sdpFmtpLine }),
    };
  }

  private v2PairDetails(pair: any): Record<string, unknown> {
    const extra = v2Defined({
      pair_state: typeof pair?.state === 'string' ? pair.state : undefined,
      pair_nominated: typeof pair?.nominated === 'boolean' ? pair.nominated : undefined,
    });
    return Object.keys(extra).length ? { extra } : {};
  }

  /** Builds the contract-shaped candidate object; null when undecodable. */
  private v2CandidateObjectFor(report: any, local = false): Record<string, unknown> | null {
    if (!report || typeof report !== 'object') return null;
    const type = report.candidateType ?? report.candidate_type;
    const protocol = report.protocol;
    if (
      typeof type !== 'string' ||
      typeof protocol !== 'string' ||
      type.length === 0 ||
      protocol.length === 0
    ) {
      return null;
    }
    if (!['host', 'srflx', 'prflx', 'relay'].includes(type)) return null;
    if (!['udp', 'tcp'].includes(protocol)) return null;
    const networkType = report.networkType ?? report.network_type;
    const relayProtocol = typeof report.relayProtocol === 'string' ? report.relayProtocol.toLowerCase() : undefined;
    return {
      candidate_type: type,
      protocol,
      ...(local && typeof report.url === 'string' && report.url.length > 0 && { url: report.url }),
      ...(relayProtocol && ['udp', 'tcp', 'tls'].includes(relayProtocol) && { relay_protocol: relayProtocol }),
      ...(typeof (report.ip ?? report.address) === 'string' && { address: report.ip ?? report.address }),
      ...(typeof report.port === 'number' && { port: report.port }),
      ...(typeof report.foundation === 'string' && { foundation: report.foundation }),
      ...(typeof report.priority === 'number' && { priority: report.priority }),
      ...(typeof networkType === 'string' &&
        ['ethernet', 'wifi', 'cellular', 'vpn', 'unknown'].includes(networkType) && {
        network_type: networkType,
      }),
    };
  }

  /** Builds an SDP candidate line from a stats report; null when incomplete. */
  private v2CandidateSdpLine(report: any): string | null {
    if (!report || typeof report !== 'object') return null;
    const existing = report.candidate;
    if (typeof existing === 'string' && existing.length > 0) return existing;
    const type = report.candidateType ?? report.candidate_type;
    const protocol = report.protocol;
    const address = report.ip ?? report.address;
    const port = report.port;
    if (
      typeof type !== 'string' ||
      typeof protocol !== 'string' ||
      type.length === 0 ||
      protocol.length === 0 ||
      typeof address !== 'string' ||
      address.length === 0 ||
      typeof port !== 'number'
    ) {
      return null;
    }
    const foundation = report.foundation;
    const priority = report.priority;
    return (
      `candidate:${typeof foundation === 'string' && foundation.length > 0 ? foundation : '0'}` +
      ` 1 ${protocol} ${typeof priority === 'number' ? Math.round(priority) : 0}` +
      ` ${address} ${Math.round(port)} typ ${type}`
    );
  }

  private closePeerAfterCallReport(finalState: 'done' | 'dropped'): void {
    const endingPeer = this.peer;
    const v1 = this.callReportCollector ? this.stopAndPostCallReport(finalState).catch((err) => {
      log.error('[Call] Failed to stop and post call report:', err);
    }) : Promise.resolve();
    if (!this.v2Handle) { if (this.callReportCollector) void v1.finally(() => endingPeer?.close()); else endingPeer?.close(); return; }
    if (this.v2Finished) return;
    const boundedV2 = this.finishV2Report(endingPeer);
    void Promise.allSettled([v1, boundedV2]).finally(() => endingPeer?.close());
  }

  /** Emits the V2 terminal batch once; resolves when it reached the owner (or the deadline). */
  private finishV2Report(endingPeer: Peer | null): Promise<void> {
    // JS end(): a call_timings never sent goes out (complete: false) after the final
    // getStats, right before call_ended; its own batch, and its failure never blocks the end.
    const timings = this.takeV2Timings(false, endingPeer ?? this.peer);
    this.v2Finished = true;
    this.v2QualityMonitor?.close();
    clearInterval(this.v2Timer); this.v2Timer = undefined;
    const durationMs = Math.max(0, v2ObservationNow() - this.v2StartedAt), timestamp = new Date().toISOString();
    const v2 = (endingPeer ? this.sampleV2(endingPeer, true) : Promise.resolve()).then(() => {
      this.flushV2LocalIce();
      // 0.2.7 bridge fact: the raw BYE/hangup cause evidence travels with the
      // classified reason, and `initiator` carries the JS-vocabulary hangup
      // initiator (app:call.hangup for local ends, remote:telnyx_rtc.bye for the
      // server BYE, sdk:* for SDK-initiated terminals; dropped calls are tracked
      // for reattach instead of ending). JS also emits the `destroy` call_state
      // before call_ended (setState(Destroy) -> _finalize), and a recovery
      // give-up is classified through `recovering` -> network_lost.
      const initiator = this.v2TerminalInitiator ?? (this.v2LocalEnd ? 'app:call.hangup' : 'remote:telnyx_rtc.bye');
      const context = this.v2ContextFacts();
      this.queueV2(async (owner, callHandle) => {
        // JS emits the `destroy` call_state before call_ended (setState(Destroy) ->
        // _finalize) except on a recovery give-up, where the call stays `recovering`
        // with no hangup/destroy state between the drop and call_ended.
        const terminalBatch = [
          ...context(callHandle),
          ...(this.v2TerminalRecovering ? [] : [{ kind: 'callState' as const, callHandle, state: 'destroy' as const, timestamp }]),
          { kind: 'callEndedWithCause' as const, call_handle: callHandle,
          reason: v2EndReason({
            initiator,
            execute: true,
            recovering: this.v2TerminalRecovering,
            answered: this.v2Answered,
            direction: this.direction,
            cause: this.v2Cause,
            sipCode: this.v2SipCode,
          }),
          last_state: this.v2LastState,
          answered: this.v2Answered, duration_ms: durationMs,
          ...(this.v2Cause != null && { cause: this.v2Cause }),
          ...(this.v2CauseCode != null && { cause_code: this.v2CauseCode }),
          ...(this.v2SipCode != null && { sip_code: this.v2SipCode }),
          ...(this.v2SipReason != null && { sip_reason: this.v2SipReason }),
          initiator,
          // JS/native #903 extra: whether the final getStats (before the peer closes) fed the
          // totals, the failed sample count, and where the totals came from.
          payload_extra: {
            final_stats: this.v2FinalStatsUsed,
            stats_failures: this.v2StatsFailures,
            final_stats_source: this.v2FinalStatsUsed ? 'before_peer_disposal'
              : this.v2TerminalRecovering ? 'last_observed_snapshot' : 'last_observed_snapshot_timeout',
          },
          timestamp },
        ];
        if (timings) {
          try {
            await owner.reportHostEvent('call_timings', timings, callHandle, timestamp);
          } catch {
            log.warn('[CallReportV2] call_timings rejected');
          }
        }
        await owner.submit(terminalBatch);
      }, true);
      return this.v2Chain;
    });
    let bridgeDeadline: ReturnType<typeof setTimeout>;
    const boundedV2 = Promise.race([v2, new Promise<void>((resolve) => {
      bridgeDeadline = setTimeout(() => { log.warn('[CallReportV2] Final observation deadline exceeded'); void this.connection.callReportV2?.shutdown?.().catch(() => {}); resolve(); }, 2000);
    })]).finally(() => clearTimeout(bridgeDeadline!));
    this.v2TerminalFlush = boundedV2;
    return boundedV2;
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
