/**
 * Type definitions for Telnyx React Native Voice SDK
 * This file provides type definitions without importing the actual SDK
 */

declare module '@telnyx/react-native-voice-sdk' {
  import { EventEmitter } from 'eventemitter3';

  export interface CallOptions {
    callerIdName?: string;
    callerIdNumber?: string;
    customHeaders?: { name: string; value: string }[];
    clientState?: string;
    destinationNumber?: string;
    audio?: boolean;
    video?: boolean;
    peerConnectionOptions?: {
      prefetchIceCandidates?: boolean;
      useTrickleIce?: boolean;
      iceServers?: any[];
      iceTransportPolicy?: string;
      bundlePolicy?: string;
      rtcpMuxPolicy?: string;
    };
  }

  /** A STUN/TURN server for WebRTC peer connections (core `TelnyxIceServer`). */
  export interface TelnyxIceServer {
    urls: string;
    username?: string;
    credential?: string;
  }

  /** Resolves the signaling host for a telemetry environment. */
  export function resolveSignalingHost(environment?: 'production' | 'development'): string;

  export interface ClientOptions {
    environment?: 'production' | 'development';
    login?: string;
    password?: string;
    token?: string;
    login_token?: string;
    ringtoneFile?: string;
    ringbackFile?: string;
    debug?: boolean;
    logLevel?: string;
    pushNotificationDeviceToken?: string;
    pushWhenActive?: boolean;
    enableMissedCallNotifications?: boolean;
    useTrickleIce?: boolean;
    enableCallReports?: boolean;
    enableQualityMetrics?: boolean;
    callReportInterval?: number;
    callReportLogLevel?: string;
    callReportMaxLogEntries?: number;
    /** Custom ICE servers (STUN/TURN) for WebRTC peer connections */
    iceServers?: TelnyxIceServer[];
    sdkName?: string;
    sdkVersion?: string;
    /** Explicit Call Report V2 reporting owner; omitted preserves V1-only hosts. */
    callReportV2?: CallReportV2Client | null;
  }

  /** Correlation for one push delivery across the observations it produces. */
  export interface V2PushContext {
    pushId?: string;
    providerMessageId?: string;
    provider?: string;
    channel?: string;
    messageKind?: string;
  }

  export interface V2NotificationInstrumentation {
    receipt?: string;
    presentation?: string;
    actions?: string;
    dismissal?: string;
  }

  export interface V2PushNotificationObservation {
    stage: 'received' | 'processing_started' | 'processing_result';
    observationSource: string;
    push?: V2PushContext;
    outcome?: string;
    reason?: string;
    durationMs?: number;
    appState?: string;
    observationId?: string;
    extra?: Record<string, unknown>;
    timestamp?: string;
  }

  export interface V2CallNotificationObservation {
    stage:
      | 'configured'
      | 'presentation_requested'
      | 'presentation_result'
      | 'action'
      | 'dismissed'
      | 'removal_requested'
      | 'capabilities_changed';
    observationSource: string;
    push?: V2PushContext;
    surface?: string;
    uiOwner?: string;
    customUi?: boolean;
    action?: string;
    actionId?: string;
    outcome?: string;
    reason?: string;
    durationMs?: number;
    instrumentation?: V2NotificationInstrumentation;
    observationId?: string;
    extra?: Record<string, unknown>;
    timestamp?: string;
  }

  export interface V2PushAttachmentObservation {
    stage: 'started' | 'result';
    observationSource: string;
    push?: V2PushContext;
    outcome?: string;
    reason?: string;
    durationMs?: number;
    errorCode?: string;
    attemptId?: string;
    observationId?: string;
    extra?: Record<string, unknown>;
    timestamp?: string;
  }

  export interface V2CallActionObservation {
    action: string;
    observationSource: string;
    push?: V2PushContext;
    interactionSource?: string;
    observationId?: string;
    extra?: Record<string, unknown>;
    timestamp?: string;
  }

  export interface V2PushRegistrationObservation {
    state: string;
    observationSource: string;
    provider?: string;
    outcome?: string;
    reason?: string;
    errorCode?: string;
    observationId?: string;
    extra?: Record<string, unknown>;
    timestamp?: string;
  }

  export interface V2PushDiagnosticObservation {
    diagnosticKind: string;
    observationSource: string;
    outcome?: string;
    reason?: string;
    durationMs?: number;
    errorCode?: string;
    action?: string;
    push?: V2PushContext;
    observationId?: string;
    extra?: Record<string, unknown>;
    timestamp?: string;
  }

  /**
   * Local-candidate Call Report V2 facade. Only present in a host that opted in;
   * every reporting method only carries genuinely observed fields.
   */
  export class CallReportV2Client {
    readonly sdkInstanceId: string;
    constructor(configuration: {
      nativeClientKey: string;
      sdkInstanceId: string;
      environment?: 'production' | 'development';
      signalingHost?: string;
      loginType: 'sip_credentials' | 'gencred' | 'token' | 'anonymous';
      captureOnly?: boolean;
      enabled?: boolean;
    });
    submit(facts: readonly unknown[]): Promise<void>;
    reportPushRegistration(input: Omit<V2PushRegistrationObservation, 'kind'>): Promise<void>;
    reportPushNotificationReceived(
      input: Omit<V2PushNotificationObservation, 'kind' | 'stage'>
    ): Promise<void>;
    reportPushNotificationProcessingStarted(
      input: Omit<V2PushNotificationObservation, 'kind' | 'stage' | 'outcome' | 'durationMs'>
    ): Promise<void>;
    reportPushNotificationProcessingResult(
      input: Omit<V2PushNotificationObservation, 'kind' | 'stage'>
    ): Promise<void>;
    reportCallNotification(input: Omit<V2CallNotificationObservation, 'kind'>): Promise<void>;
    reportLogEntry(input: {
      level: 'trace' | 'debug' | 'info' | 'warn' | 'error';
      message: string;
      timestamp?: string;
    }): Promise<void>;
    /** JS `media_permission`: one answer to a microphone/camera access request. */
    reportMediaPermission(input: {
      callHandle?: string;
      kind: 'microphone' | 'camera';
      granted: boolean;
      afterRecovery?: boolean;
      error?: { name?: string; message?: string; code?: string };
      timestamp?: string;
    }): Promise<void>;
    /**
     * Opens the native call lease for a call id the SDK owns no call object
     * for (for example a missed call closed from its push), for reports that
     * name the same call handle.
     */
    beginCall(callId: string): Promise<string>;
    reportCallEndedWithCause(input: {
      callHandle: string;
      reason: string;
      lastState: string;
      answered: boolean;
      durationMs: number;
      cause?: string;
      causeCode?: number;
      sipCode?: number;
      sipReason?: string;
      initiator?: string;
      timestamp?: string;
    }): Promise<void>;
    reportPushAttachmentStarted(
      input: Omit<V2PushAttachmentObservation, 'kind' | 'stage' | 'outcome' | 'durationMs'>
    ): Promise<string>;
    reportPushAttachmentResult(
      input: Omit<V2PushAttachmentObservation, 'kind' | 'stage'> & { attemptId: string }
    ): Promise<void>;
    reportCallAction(input: Omit<V2CallActionObservation, 'kind'>): Promise<void>;
    reportPushDiagnostic(input: Omit<V2PushDiagnosticObservation, 'kind'>): Promise<void>;
    /**
     * Resolves once every operation already issued through this owner has settled in
     * the native bridge (records handed to the shared runtime). Best effort: it is not
     * a server acknowledgement — the transport-ws protocol has no per-frame acks.
     */
    awaitNativeHandoff(): Promise<void>;
    /**
     * Registers the host's push-delivery correlation. Observations that name a call
     * id borrow that delivery's push context; unknown stays absent.
     */
    setNativePushContextProvider(
      provider: ((callId?: string | null) => V2PushContext | undefined) | null
    ): void;
    suspendTelemetry(): Promise<void>;
    resumeTelemetry(): Promise<void>;
    shutdown(): Promise<void>;
  }

  export enum CallState {
    NEW = 'new',
    CONNECTING = 'connecting',
    RINGING = 'ringing',
    ACTIVE = 'active',
    HELD = 'held',
    HANGUP = 'hangup',
    DESTROY = 'destroy',
    PURGE = 'purge',
  }

  /**
   * Quality rating derived from the MOS score (same bands as iOS and Android).
   */
  export enum CallQualityLevel {
    EXCELLENT = 'excellent',
    GOOD = 'good',
    FAIR = 'fair',
    POOR = 'poor',
    BAD = 'bad',
    UNKNOWN = 'unknown',
  }

  /** A raw WebRTC stats report, copied as a plain object. */
  export type QualityStatsRecord = Record<string, unknown>;

  /**
   * Snapshot of call quality metrics at a single sampling point. Field names
   * and units match iOS `CallQualityMetrics`.
   */
  export interface CallQualityMetrics {
    /** The call identifier this metrics snapshot belongs to. */
    callId: string;
    /** ISO-8601 timestamp of when the metrics were collected. */
    timestamp: string;
    /** Jitter in seconds, or null when unavailable. */
    jitter: number | null;
    /** Round-trip time in seconds, or null when unavailable. */
    rtt: number | null;
    /** Mean Opinion Score (1.0–5.0), or null when it cannot be calculated. */
    mos: number | null;
    /** Quality rating derived from `mos`; UNKNOWN when `mos` is null. */
    quality: CallQualityLevel;
    /** Instantaneous inbound (remote) audio level, 0.0–1.0. */
    inboundAudioLevel: number;
    /** Instantaneous outbound (local) audio level, 0.0–1.0. */
    outboundAudioLevel: number;
    /** Raw `inbound-rtp` audio stats, or null when unavailable. */
    inboundAudio: QualityStatsRecord | null;
    /** Raw `outbound-rtp` audio stats, or null when unavailable. */
    outboundAudio: QualityStatsRecord | null;
    /** Raw `remote-inbound-rtp` audio stats, or null when unavailable. */
    remoteInboundAudio: QualityStatsRecord | null;
    /** Raw `remote-outbound-rtp` audio stats, or null when unavailable. */
    remoteOutboundAudio: QualityStatsRecord | null;
  }

  /** Payload of `telnyx.call.outboundAudioStalled`: remote audio arrives but none is sent. */
  export interface OutboundAudioStall {
    attempt: number;
    packetsSent: number;
    packetsReceived: number;
  }

  export class Call extends EventEmitter {
    callId: string;
    state: CallState;
    direction: 'inbound' | 'outbound';
    remoteCallerIdName?: string;
    remoteCallerIdNumber?: string;
    localCallerIdName?: string;
    localCallerIdNumber?: string;

    /**
     * Custom headers received from the WebRTC INVITE message.
     * These headers are passed during call initiation and can contain application-specific information.
     * Format: `[{"name": "X-Header-Name", "value": "Value"}]`; header names must start with `X-`.
     */
    inviteCustomHeaders: { name: string; value: string }[] | null;

    /**
     * Custom headers received from the WebRTC ANSWER message.
     * These headers are passed during call acceptance and can contain application-specific information.
     * Format: `[{"name": "X-Header-Name", "value": "Value"}]`; header names must start with `X-`.
     */
    answerCustomHeaders: { name: string; value: string }[] | null;

    /**
     * Callback invoked with each call quality metrics snapshot (every 200 ms by
     * default) while collection is active. Snapshots are also emitted as the
     * `telnyx.call.qualityMetrics` event.
     */
    onQualityMetrics: ((metrics: CallQualityMetrics) => void) | null;

    constructor(options: any);

    answer(customHeaders?: { name: string; value: string }[]): Promise<void>;
    hangup(customHeaders?: { name: string; value: string }[]): Promise<void>;
    hold(): Promise<void>;
    unhold(): Promise<void>;
    mute(): Promise<void>;
    unmute(): Promise<void>;
    dtmf(digits: string): Promise<void>;

    on(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: any[]): boolean;
  }

  export class TelnyxRTC extends EventEmitter {
    constructor(options: ClientOptions);

    connect(): Promise<void>;
    disconnect(): void;
    newCall(options: CallOptions): Promise<Call>;
    disablePushNotification(): void;

    on(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: any[]): boolean;
  }

  export { TelnyxRTC as default };
}
