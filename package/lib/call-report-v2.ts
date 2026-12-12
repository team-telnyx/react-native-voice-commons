import { Platform } from 'react-native';
import { v2HostEventsSupported, type V2HostEventName, type V2JsonObject } from './v2-host-events';
import { version as sdkVersion } from '../package.json';
import uuid from 'uuid-random';
import log from 'loglevel';

export type V2CallHandle = string & { readonly __v2CallHandle: unique symbol };
export type V2CallState = 'new' | 'requesting' | 'trying' | 'recovering' | 'ringing' | 'answering' | 'early' | 'active' | 'held' | 'hangup' | 'destroy' | 'purge';
export type V2EndReason = 'local_hangup' | 'remote_hangup' | 'rejected' | 'busy' | 'no_answer' | 'cancelled' | 'failed' | 'network_lost' | 'unknown';

/**
 * JS-parity `mapEndReason` (telemetry-pkg/call.ts). Inputs are the raw
 * terminal evidence; on the 0.2.7 bridge the terminal fact also carries the
 * `cause`/`cause_code`/`sip_code`/`sip_reason` fields through
 * `callEndedWithCause`, and `reason` stays the host's own classification.
 */
export function v2EndReason(input: {
  initiator?: string;
  execute?: boolean;
  recovering?: boolean;
  answered: boolean;
  direction: 'inbound' | 'outbound';
  cause?: string;
  sipCode?: number;
}): V2EndReason {
  const cause = input.cause;
  const sipCode = input.sipCode;
  if (input.recovering) return 'network_lost';
  // A terminal without an initiator: the SDK lost the session.
  if (!input.initiator) return input.execute ? 'unknown' : 'network_lost';
  if (input.initiator.startsWith('remote:')) {
    if (input.answered) return 'remote_hangup';
    if (cause === 'USER_BUSY' || cause === 'CALL_REJECTED_BUSY') return 'busy';
    if (sipCode === 486 || sipCode === 600) return 'busy';
    if (cause === 'NO_ANSWER' || cause === 'NO_USER_RESPONSE' || cause === 'ORIGINATOR_CANCEL_TIMEOUT') return 'no_answer';
    return sipCode === 480 || sipCode === 408 ? 'no_answer' : 'remote_hangup';
  }
  if (input.initiator === 'sdk:server-disconnect') return 'network_lost';
  if (input.initiator.startsWith('app:') || input.initiator === 'sdk:beforeunload' || input.initiator === 'sdk:screenshare-track-ended') {
    if (input.answered) return 'local_hangup';
    return input.direction === 'inbound' ? 'rejected' : 'cancelled';
  }
  return input.initiator.startsWith('sdk:') ? 'failed' : 'unknown';
}
export type V2LoginType = 'sip_credentials' | 'gencred' | 'token' | 'anonymous';
export type V2LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';
export type V2Fact = (
  | { kind: 'sdkCreated'; durationMs: number }
  | { kind: 'socketStarting' | 'socketOpened'; url: string }
  | { kind: 'socketClosed'; code: number | null; reason: string | null; failed: boolean; byClient: boolean }
  /** JS socket_failed: a socket that never opened (SessionTelemetry.socketEnded). */
  | { kind: 'socketFailed'; attempt: number; will_retry: boolean; close_code?: number; error_name: string; error_message: string; error_code: string; close_reason?: string; was_clean?: boolean; elapsed_ms?: number; online?: boolean }
  | { kind: 'signalingFrame'; text: string; outbound: boolean }
  | { kind: 'clientReady' }
  | { kind: 'gateway'; state: string }
  | { kind: 'appState'; state: 'foreground' | 'background' | 'visible' | 'hidden' }
  | { kind: 'callStarted'; callHandle: V2CallHandle; direction: 'inbound' | 'outbound'; trickleIce: boolean; forceRelay: boolean; isReattach: boolean; audioEnabled: boolean; videoEnabled: boolean; iceServersCount: number; customIceServers: boolean; callerNumber?: string; callerName?: string; destinationNumber?: string; customHeaderNames?: string[] }
  | { kind: 'peerCreated'; callHandle: V2CallHandle }
  | { kind: 'callState'; callHandle: V2CallHandle; state: V2CallState }
  | { kind: 'stats'; callHandle: V2CallHandle; numbers: Readonly<Record<string, number>>; intervalMs: number; candidatePairId?: string }
  | { kind: 'callEnded'; callHandle: V2CallHandle; reason: V2EndReason; lastState: V2CallState; answered: boolean; durationMs: number }
  | { kind: 'callEndedWithCause'; call_handle: V2CallHandle; reason: V2EndReason; last_state: V2CallState; answered: boolean; duration_ms: number; cause?: string; cause_code?: number; sip_code?: number; sip_reason?: string; initiator?: string }
  | { kind: 'callWarning'; call_handle: V2CallHandle; code: number; name?: string; metric?: string; value?: number; threshold?: number; message?: string }
  | { kind: 'iceCandidate'; call_handle: V2CallHandle; candidate_line: string; side: 'local' | 'remote'; relay_protocol?: string; url?: string; signaled?: boolean; since_gathering_started_ms?: number; sdp_mid?: string; sdp_m_line_index?: number; ice_gathering_state?: string }
  | { kind: 'mediaSnapshot'; call_handle: V2CallHandle; payload: string }
  | { kind: 'error'; call_handle: V2CallHandle; name?: string; message: string; code?: string; is_fatal?: boolean; details?: string }
  | { kind: 'logEntry'; level: V2LogLevel; message: string }
  | { kind: 'mediaPermission'; call_handle?: V2CallHandle; media_kind: V2MediaPermissionKind; granted: boolean; after_recovery: boolean; error_name?: string; error_message?: string; error_code?: string }
  | { kind: 'networkChanged'; call_handle?: V2CallHandle; network_type: string; online: boolean; initial?: boolean; effective_type?: string; downlink_mbps?: number; trigger?: string; connection_type?: string }
  /** A JS event the KMP bridge never synthesizes; Android decodes it with the strict contract codec. */
  | { kind: 'hostEvent'; event: V2HostEventName; call_handle?: V2CallHandle; payload: V2JsonObject }
  | V2PushNotificationFact
  | V2CallNotificationFact
  | V2PushAttachmentFact
  | V2CallActionFact
  | V2PushRegistrationFact
  | V2PushDiagnosticFact
  /** KMP 0.2.12 C1: sticky provider ids of one call (JS _telnyxIds); sip_call_id -> call_ended.extra. */
  | { kind: 'callIdentifiers'; call_handle: V2CallHandle; telnyx_leg_id?: string; telnyx_session_id?: string; sip_call_id?: string }
  /** KMP 0.2.12 C2: latest RTCPeerConnection states (JS readPeerStates) for call_state/call_ended extra.peer. */
  | { kind: 'peerStates'; call_handle: V2CallHandle; signaling_state?: string; ice_connection_state?: string; ice_gathering_state?: string; connection_state?: string }
) & {
  timestamp?: string;
  /**
   * KMP 0.2.12 B1 (withPayload): JS fields the host measured for the one event this fact produces.
   * Top-level keys only fill what the bridge left absent; `payload_extra` deep-merges into `extra`
   * (bridge-derived values win). A merge that does not decode drops only the additions.
   */
  payload_fields?: V2JsonObject;
  payload_extra?: V2JsonObject;
};

/** Stable key order for content comparison of snapshot groups. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

type MediaFields = Record<string, unknown>;

/** Tracks each group's content independently and emits the initial audio snapshot first. */
export class V2MediaTracker {
  private sent = false;
  private readonly previous = new Map<string, MediaFields>();

  next(input: {
    sending?: boolean | null;
    audioDetails?: MediaFields;
    codec?: MediaFields;
    candidatePair?: MediaFields;
    peerState?: MediaFields;
    configuration?: MediaFields;
  }): MediaFields[] {
    const snapshots: MediaFields[] = [];
    const audio = input.sending == null ? undefined : { sending: input.sending };
    if (!this.sent) {
      if (!audio) return snapshots;
      this.sent = true;
      this.previous.set('sending', audio);
      snapshots.push({ changed: ['initial'], ...audio });
    }
    if (input.configuration && !this.previous.has('configuration')) {
      this.previous.set('configuration', input.configuration);
      snapshots.push({ changed: [], extra: { changed: ['configuration'], peer_configuration: input.configuration } });
    }
    for (const [group, fields] of [
      ['codec', input.codec],
      ['candidate_pair', input.candidatePair],
      ['peer_state', input.peerState],
      ['sending', audio && { ...audio, ...input.audioDetails }],
    ] as const) {
      const previous = this.previous.get(group);
      if (!fields || stableJson(fields) === stableJson(previous)) continue;
      this.previous.set(group, fields);
      snapshots.push(group === 'peer_state'
        ? this.peerSnapshot(fields, previous)
        : group === 'candidate_pair'
          ? { changed: [group], ...fields, ...this.previousPair(fields, previous) }
          : { changed: [group], ...fields });
    }
    return snapshots;
  }

  /**
   * JS call_candidate_pair_changed and native #903 (AndroidV2Capture.observeMedia) carry the
   * previously selected pair when the selected pair switches; a snapshot of the same pair
   * (detail-only update) carries none.
   */
  private previousPair(fields: MediaFields, previous?: MediaFields): MediaFields {
    if (!previous?.local_candidate || !previous.remote_candidate) return {};
    if (stableJson(fields.local_candidate) === stableJson(previous.local_candidate) &&
      stableJson(fields.remote_candidate) === stableJson(previous.remote_candidate)) return {};
    return {
      previous_local_candidate: previous.local_candidate,
      previous_remote_candidate: previous.remote_candidate,
    };
  }

  private peerSnapshot(fields: MediaFields, previous?: MediaFields): MediaFields {
    const changed: string[] = [];
    const previousStates: MediaFields = {};
    for (const key of ['ice_state', 'dtls_state', 'peer_connection_state']) {
      if (fields[key] == null || fields[key] === previous?.[key]) continue;
      if (key !== 'peer_connection_state') changed.push(key);
      if (previous?.[key] != null) previousStates['previous_' + key] = previous[key];
    }
    if (changed.length === 0) {
      // The bridge uses this marker for peer snapshots without an ICE or DTLS transition.
      return { changed, ...fields, ...previousStates, extra: { ...fields.extra as MediaFields, changed: ['peer_state'] } };
    }
    return { changed, ...fields, ...previousStates };
  }

  /** The last emitted content of one group (peer-state transitions merge into it). */
  last(group: 'codec' | 'candidate_pair' | 'peer_state' | 'sending'): MediaFields | undefined {
    return this.previous.get(group);
  }

  reset(): void {
    this.sent = false;
    this.previous.clear();
  }
}

/** Correlation for one push delivery across every observation it produces. */
export interface V2PushContext {
  /** Integration-created identity for one push delivery; never an OS delivery proof. */
  pushId?: string;
  /** Only when the platform genuinely exposes an ID; never synthesized. */
  providerMessageId?: string;
  provider?: V2PushProvider;
  channel?: V2PushChannel;
  messageKind?: V2PushMessageKind;
}

export type V2PushProvider = 'fcm' | 'apns';
export type V2PushChannel = 'fcm_data' | 'fcm_notification' | 'apns_voip' | 'apns_alert';
export type V2PushMessageKind = 'incoming_call' | 'missed_call' | 'answered_elsewhere' | 'unknown';

/** Where the observation was made. Domains are open strings; these are the pinned values. */
export const V2_OBSERVATION_SOURCE = {
  osCallback: 'os_callback',
  sdkEntry: 'sdk_entry',
  sdkSignaling: 'sdk_signaling',
  notificationApi: 'notification_api',
  hostUi: 'host_ui',
  callkitApi: 'callkit_api',
  fcmCallback: 'fcm_callback',
} as const;

export interface V2NotificationInstrumentation {
  receipt?: string;
  presentation?: string;
  actions?: string;
  dismissal?: string;
}

/** `push_notification`: what happened to the push payload itself. */
export interface V2PushNotificationFact {
  kind: 'pushNotification';
  stage: 'received' | 'processing_started' | 'processing_result';
  observationSource: string;
  push?: V2PushContext;
  /** processing_result only. */
  outcome?: 'accepted' | 'rejected' | 'ignored' | string;
  reason?: string;
  durationMs?: number;
  appState?: string;
  observationId?: string;
  extra?: Record<string, unknown>;
}

/** `call_notification`: how a call notification was presented and what came of it. */
export interface V2CallNotificationFact {
  kind: 'callNotification';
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
  /** stage `action` only: answer, decline, end, open or custom. */
  action?: 'answer' | 'decline' | 'end' | 'open' | 'custom' | string;
  actionId?: string;
  /** stage `presentation_result` only. */
  outcome?: 'succeeded' | 'failed' | string;
  reason?: string;
  durationMs?: number;
  /** stage `configured` only. */
  instrumentation?: V2NotificationInstrumentation;
  observationId?: string;
  extra?: Record<string, unknown>;
}

/** `push_attachment`: the SDK attaching to the pushed call. */
export interface V2PushAttachmentFact {
  kind: 'pushAttachment';
  stage: 'started' | 'result';
  observationSource: string;
  push?: V2PushContext;
  outcome?: 'succeeded' | 'failed' | 'cancelled' | 'superseded' | string;
  reason?: string;
  durationMs?: number;
  errorCode?: string;
  /** Pairs started with result; one push can cause several attempts. */
  attemptId?: string;
  observationId?: string;
  extra?: Record<string, unknown>;
}

/** `call_action`: an answer, decline or end requested at the SDK boundary. */
export interface V2CallActionFact {
  kind: 'callAction';
  action: 'answer' | 'decline' | 'end' | string;
  observationSource: string;
  push?: V2PushContext;
  interactionSource?: 'sdk_api' | 'callkit_bridge' | 'host_ui' | 'unknown' | string;
  observationId?: string;
  extra?: Record<string, unknown>;
}

/** `push_registration`: push credential state as the SDK observes it. Never tokens. */
export interface V2PushRegistrationFact {
  kind: 'pushRegistration';
  state: 'token_available' | 'token_unavailable' | 'configured' | 'disabled' | 'failed' | string;
  observationSource: string;
  provider?: V2PushProvider | string;
  outcome?: string;
  reason?: string;
  errorCode?: string;
  observationId?: string;
  extra?: Record<string, unknown>;
}

/** `push_diagnostic`: only real observable push diagnostics. */
export interface V2PushDiagnosticFact {
  kind: 'pushDiagnostic';
  diagnosticKind: 'pushkit_handler_completed' | 'callkit_action_completed' | 'fcm_messages_deleted' | string;
  observationSource: string;
  outcome?: 'completed' | 'fulfilled' | 'failed' | string;
  reason?: string;
  durationMs?: number;
  errorCode?: string;
  action?: 'answer' | 'decline' | 'end' | string;
  push?: V2PushContext;
  observationId?: string;
  extra?: Record<string, unknown>;
}
export interface V2Configuration {
  /** Native key plus the identical immutable configuration tuple adopts a pre-JS owner. */
  nativeClientKey: string;
  sdkInstanceId: string;
  /** Explicit telemetry environment; only a non-default value wins over host derivation. */
  environment?: 'production' | 'development';
  /** Signaling host the default environment is derived from, like the Flutter owner. */
  signalingHost?: string;
  loginType: V2LoginType;
  captureOnly?: boolean;
  enabled?: boolean;
}

export type V2Environment = 'production' | 'development';

const V2_DEFAULT_ENVIRONMENT: V2Environment = 'production';

const V2_DEV_SIGNALING_HOSTNAME = 'rtcdev.telnyx.com';

/** Exact, lower-cased hostname of a signaling address (`wss://host:port/path`, `host:port` or `host`). */
export function v2SignalingHostname(host: string | null | undefined): string {
  const address = (host ?? '').trim().toLowerCase();
  const withoutScheme = address.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const authority = withoutScheme.split(/[/?#]/)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  return (hostPort.split(':')[0] ?? '').replace(/\.$/, '');
}

/**
 * Derives the telemetry environment from a signaling host: the DEV signaling
 * server (`rtcdev.telnyx.com`) reports `development`, every other host
 * `production`. Mirrors the validated Flutter owner (cf2c5ea).
 */
export function v2EnvironmentForSignalingHost(host: string | null | undefined): V2Environment {
  return v2SignalingHostname(host) === V2_DEV_SIGNALING_HOSTNAME ? 'development' : V2_DEFAULT_ENVIRONMENT;
}

function v2ResolvedEnvironment(configuration: V2Configuration): V2Environment {
  if (configuration.environment && configuration.environment !== V2_DEFAULT_ENVIRONMENT) {
    return configuration.environment;
  }
  return v2EnvironmentForSignalingHost(configuration.signalingHost);
}

/** Dart-parity inputs for the 0.2.7 bridge facts; the wire keys mirror the Dart JSON exactly. */
export interface V2CallEndedWithCauseInput {
  callHandle: V2CallHandle;
  reason: V2EndReason;
  lastState: V2CallState;
  answered: boolean;
  durationMs: number;
  cause?: string;
  causeCode?: number;
  sipCode?: number;
  sipReason?: string;
  initiator?: string;
  timestamp?: string;
}

export interface V2CallWarningInput {
  callHandle: V2CallHandle;
  code: number;
  name?: string;
  metric?: string;
  value?: number;
  threshold?: number;
  message?: string;
  /** JS warning event fields beyond the warning itself (e.g. 36003 reason/source), in `extra`. */
  extra?: Readonly<Record<string, string>>;
  timestamp?: string;
}

export interface V2IceCandidateInput {
  callHandle: V2CallHandle;
  candidateLine: string;
  side: 'local' | 'remote';
  relayProtocol?: string;
  url?: string;
  signaled?: boolean;
  sinceGatheringStartedMs?: number;
  sdpMid?: string;
  sdpMLineIndex?: number;
  iceGatheringState?: string;
  timestamp?: string;
}

export interface V2MediaSnapshotInput {
  callHandle: V2CallHandle;
  payload: Record<string, unknown>;
  timestamp?: string;
}

export interface V2ErrorInput {
  callHandle: V2CallHandle;
  name?: string;
  message: string;
  code?: string;
  isFatal?: boolean;
  details?: Record<string, unknown>;
  timestamp?: string;
}

export interface V2LogEntryInput {
  level: V2LogLevel;
  message: string;
  timestamp?: string;
}

export type V2MediaPermissionKind = 'microphone' | 'camera';

/** JS `media_permission` (SessionTelemetry.mediaPermission): one answer to a media access request. */
export interface V2MediaPermissionInput {
  /** The call whose own getUserMedia answered; without it the answer is SDK-wide. */
  callHandle?: V2CallHandle;
  kind: V2MediaPermissionKind;
  granted: boolean;
  /** The request is the SDK's own retry after a denial. */
  afterRecovery?: boolean;
  /** The platform error when not granted, with its JS error-registry code (42001 for a denial). */
  error?: { name?: string; message?: string; code?: string };
  timestamp?: string;
}

export interface V2NetworkChangedInput {
  /**
   * The live call this change is attributed to. JS stamps `network_changed` with
   * every active call (one record each); without a call it is SDK-wide.
   */
  callHandle?: V2CallHandle;
  networkType: string;
  online: boolean;
  initial?: boolean;
  effectiveType?: string;
  downlinkMbps?: number;
  trigger?: string;
  connectionType?: string;
  timestamp?: string;
}
interface NativeV2 { execute(inputJson: string): Promise<string> }

/** Native sender clocks stay in KMP; this is a host observation duration only. */
export function v2ObservationNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now() : Date.now();
}

export function v2Utf8Bytes(text: string): number {
  let size = 0;
  for (const char of text) { const cp = char.codePointAt(0)!; size += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4; }
  return size;
}

/** Mirrored SDK log lines are bounded well below the 16 KiB bridge limit. */
export const V2_LOG_MIRROR_MAX_CHARS = 4096;

const liveV2Clients = new Set<CallReportV2Client>();
let logMirrorInstalled = false;

/** Redacts mirrored log lines: only the first string argument and Error messages travel. */
function v2DescribeLogArgs(args: unknown[]): string | null {
  const first = args[0];
  let text: string | null = null;
  if (typeof first === 'string') text = first;
  else if (first instanceof Error) text = first.message || first.name;
  if (text == null) return null;
  const extras = args.slice(1)
    .map((arg) => (arg instanceof Error ? arg.message || arg.name : null))
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  const composed = extras.length > 0 ? `${text} ${extras.join(' ')}` : text;
  return composed.length > V2_LOG_MIRROR_MAX_CHARS ? composed.slice(0, V2_LOG_MIRROR_MAX_CHARS) : composed;
}

/**
 * JS `forwardSdkLog` forwards every SDK log line (trace..error). warn/error lines always
 * travel; the chatty levels (trace/debug/info) are capped per process so an app that logs
 * heavily cannot flood the report: a token bucket of V2_LOG_CHATTY_LINES_PER_S lines/s
 * (burst V2_LOG_CHATTY_BURST_LINES) and V2_LOG_CHATTY_BYTES_PER_S bytes/s (burst
 * V2_LOG_CHATTY_BURST_BYTES). A line over the budget is dropped (never queued) and each
 * line is truncated at V2_LOG_MIRROR_MAX_CHARS. The loglevel threshold still applies:
 * a level the app disabled never reaches the mirror.
 */
export const V2_LOG_CHATTY_LINES_PER_S = 20;
export const V2_LOG_CHATTY_BURST_LINES = 200;
export const V2_LOG_CHATTY_BYTES_PER_S = 16 * 1024;
export const V2_LOG_CHATTY_BURST_BYTES = 128 * 1024;
const V2_MIRRORED_LEVELS: readonly V2LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error'];

export class V2LogBudget {
  private lines = V2_LOG_CHATTY_BURST_LINES;
  private bytes = V2_LOG_CHATTY_BURST_BYTES;
  private at: number | null = null;
  constructor(private readonly now: () => number = () => Date.now()) {}
  /** Whether one chatty line of [size] bytes may travel now (and spends it). */
  take(size: number): boolean {
    const now = this.now();
    if (this.at != null) {
      const seconds = Math.max(0, now - this.at) / 1000;
      this.lines = Math.min(V2_LOG_CHATTY_BURST_LINES, this.lines + seconds * V2_LOG_CHATTY_LINES_PER_S);
      this.bytes = Math.min(V2_LOG_CHATTY_BURST_BYTES, this.bytes + seconds * V2_LOG_CHATTY_BYTES_PER_S);
    }
    this.at = now;
    if (this.lines < 1 || this.bytes < size) return false;
    this.lines -= 1; this.bytes -= size;
    return true;
  }
}
let v2ChattyLogBudget = new V2LogBudget();
/** Test hook: a fresh budget (optionally on a fake clock). */
export function v2ResetLogBudget(now?: () => number): void { v2ChattyLogBudget = new V2LogBudget(now); }

function v2MirrorLogCall(level: V2LogLevel, args: unknown[]): void {
  if (liveV2Clients.size === 0) return;
  const message = v2DescribeLogArgs(args);
  if (message == null) return;
  if (level !== 'warn' && level !== 'error' && !v2ChattyLogBudget.take(v2Utf8Bytes(message))) return;
  for (const client of Array.from(liveV2Clients)) {
    try {
      void client.reportLogEntry({ level, message }).catch(() => undefined);
    } catch { /* mirroring must never affect application logging */ }
  }
}

/** Installs the loglevel mirror once (every JS level), chaining any existing factory. */
function installV2LogMirror(): void {
  if (logMirrorInstalled) return;
  if (typeof log.methodFactory !== 'function') return; // loglevel replaced by a partial mock; skip mirroring
  logMirrorInstalled = true;
  const previousFactory = log.methodFactory;
  log.methodFactory = function (methodName, level, loggerName) {
    const original = previousFactory.call(log, methodName, level, loggerName);
    if (!V2_MIRRORED_LEVELS.includes(methodName as V2LogLevel)) return original;
    return function mirrored(...args: unknown[]) {
      try {
        (original as (...a: unknown[]) => void)(...args);
      } catch { /* the mirrored call keeps original console behaviour */ }
      v2MirrorLogCall(methodName as V2LogLevel, args);
    };
  };
  log.setLevel(log.getLevel()); // rebuild the bound methods through the new factory
}

/**
 * The KMP 0.2.12 bridge additions (callIdentifiers, peerStates, withPayload, nextLogin) are wired
 * in the Android module only; the iOS module stays on its TelnyxSharedModule pod and rejects
 * unknown kinds, so they are dropped (kinds) or stripped (payload additions) there.
 */
const V2_BRIDGE_0_2_12 = Platform.OS === 'android';
function v2ForNativeBridge(fact: V2Fact): V2Fact | null {
  if (V2_BRIDGE_0_2_12) return fact;
  if (fact.kind === 'callIdentifiers' || fact.kind === 'peerStates') return null;
  if (fact.payload_fields === undefined && fact.payload_extra === undefined) return fact;
  const { payload_fields: _fields, payload_extra: _extra, ...base } = fact;
  return base as V2Fact;
}

/** Thin typed bridge; schema, sequencing, metrics, identity, and transport live only in KMP. */
export class CallReportV2Client {
  private readonly native: NativeV2;
  private readonly ready: Promise<string>;
  private stopped = false;
  private nativeTail: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private dataInFlight = 0;
  private shutdownInFlight = 0;
  private readonly callBirths = new Map<string, { birth: number; handle?: V2CallHandle }>();
  private nextBirth = 0;
  readonly sdkInstanceId: string;
  constructor(configuration: V2Configuration) {
    this.sdkInstanceId = configuration.sdkInstanceId;
    // Lazy loading preserves existing V1-only hosts. Local companion installation is explicit.
    const { NitroModules } = require('react-native-nitro-modules');
    this.native = NitroModules.createHybridObject('TelnyxCallReportV2') as NativeV2;
    const { signalingHost: _ignored, ...wireConfiguration } = configuration;
    this.ready = this.send<string>('configure', { configuration: {
      ...wireConfiguration, sdkVersion, osVersion: String(Platform.Version), flavor: 'react-native',
      environment: v2ResolvedEnvironment(configuration), captureOnly: configuration.captureOnly ?? false,
      enabled: configuration.enabled ?? true,
    } }, false);
    this.ready.catch(() => {}); // An optional rejected native setup must not become an unhandled rejection.
    // SDK warn/error log lines mirror into this owner's V2 log family once the
    // construction risk (native bridge) has passed.
    installV2LogMirror();
    liveV2Clients.add(this);
  }
  private send<T>(operation: string, values: Record<string, unknown> = {}, adopt = true): Promise<T> {
    const control = ['configure', 'sip', 'token', 'context', 'suspend', 'resume', 'shutdown'].includes(operation);
    const shutdown = operation === 'shutdown';
    if (this.stopped && !shutdown) return Promise.reject(new Error('V2 owner is shut down'));
    if (shutdown) this.stopped = true;
    if (shutdown ? this.shutdownInFlight >= 64 : (this.inFlight >= 64 || (!control && this.dataInFlight >= 60))) return Promise.reject(new Error('V2 JS ingress limit exceeded'));
    if (shutdown) this.shutdownInFlight++; else { this.inFlight++; if (!control) this.dataInFlight++; }
    const ready = adopt ? this.ready : Promise.resolve(undefined);
    // Native tasks run on concurrent dispatchers. Preserve JS invocation order for identity,
    // credentials and observations; shutdown bypasses a stalled ordinary command.
    const previous = shutdown ? Promise.resolve() : this.nativeTail;
    const result = previous.then(() => ready).then(async (sessionHandle) => {
      if (this.stopped && !shutdown) throw new Error('V2 owner is shut down');
      const input = JSON.stringify({ operation, ...values, ...(adopt ? { sessionHandle } : {}) });
      if (v2Utf8Bytes(input) > 256 * 1024) throw new Error('V2 bridge envelope exceeds UTF-8 limit');
      const execution = this.native.execute(input);
      let configureExpired = false;
      if (operation === 'configure') {
        // A Kotlin configure already in flight cannot be cancelled by a JS timeout.
        // Reclaim its eventual registry handle even though ready has rejected.
        void execution.then(output => {
          if (!configureExpired) return;
          try {
            const sessionHandle = JSON.parse(output);
            if (typeof sessionHandle === 'string') void this.native.execute(JSON.stringify({ operation: 'shutdown', sessionHandle })).catch(() => {});
          } catch { /* malformed native results cannot identify a registry owner */ }
        }, () => {});
      }
      try { return JSON.parse(await this.deadline(execution)) as T; }
      catch (error) {
        configureExpired = operation === 'configure';
        if (['sip', 'token', 'context'].includes(operation)) this.stopped = true;
        throw error;
      }
    }).catch(error => {
      if (['sip', 'token', 'context'].includes(operation)) this.stopped = true;
      throw error;
    }).finally(() => { if (shutdown) this.shutdownInFlight--; else { this.inFlight--; if (!control) this.dataInFlight--; } });
    if (!shutdown) this.nativeTail = result.then(() => {}, () => {});
    return result;
  }
  private deadline<T>(promise: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('V2 native operation timed out')), 3000);
      promise.then(resolve, reject).finally(() => clearTimeout(timeout));
    });
  }
  private failClosed(operation: Promise<void>): Promise<void> {
    return operation.catch(async (error) => { await this.shutdown().catch(() => {}); throw error; });
  }
  configureSip(login: string, password: string): Promise<void> { return this.failClosed(this.send('sip', { login, password, timestamp: new Date().toISOString() })); }
  configureToken(token: string): Promise<void> { return this.failClosed(this.send('token', { token, timestamp: new Date().toISOString() })); }
  updateSignalingContext(generation: number | null, voiceSdkId: string | null, serverSessionId: string | null, loginType: V2LoginType): Promise<void> {
    return this.failClosed(this.send('context', { generation, voiceSdkId, serverSessionId, loginType }));
  }
  beginCall(callId: string): Promise<V2CallHandle> {
    if (!this.callBirths.has(callId) && this.callBirths.size >= 256) return Promise.reject(new Error('V2 call identity limit exceeded'));
    const replace = this.callBirths.has(callId), birth = ++this.nextBirth;
    this.callBirths.set(callId, { birth });
    return this.send<V2CallHandle>('beginCall', { callId, replace }).then(handle => {
      if (this.callBirths.get(callId)?.birth === birth) this.callBirths.set(callId, { birth, handle });
      return handle;
    }).catch((error) => {
      if (this.callBirths.get(callId)?.birth === birth) this.callBirths.delete(callId);
      throw error;
    });
  }
  submit(facts: readonly V2Fact[]): Promise<void> {
    if (facts.length > 100) return Promise.reject(new Error('V2 bridge batch exceeds 100 facts'));
    const wire = facts
      .map(fact => (NATIVE_PUSH_FAMILY[fact.kind] !== undefined ? recordNativePushFact(fact) : v2ForNativeBridge(fact)))
      .filter((record): record is V2Fact | NativePushRecord => record !== null);
    // Only skip the bridge when every supplied fact was filtered out; an empty batch keeps
    // the original ingress/backpressure path.
    if (facts.length > 0 && wire.length === 0) return Promise.resolve();
    return this.send<void>('submit', { facts: wire }).then(() => {
      const ended = new Set(facts
        .filter(f => f.kind === 'callEnded' || f.kind === 'callEndedWithCause')
        .map(f => f.kind === 'callEnded' ? f.callHandle : f.call_handle));
      for (const [id, active] of this.callBirths) if (active.handle && ended.has(active.handle)) this.callBirths.delete(id);
    });
  }
  capturedFrames(): Promise<string[]> { return this.send('capturedFrames'); }
  suspendTelemetry(): Promise<void> { return this.send('suspend'); }
  resumeTelemetry(): Promise<void> { return this.send('resume'); }
  /**
   * KMP 0.2.12 C3: the next login_started carries resume_session_id and extra.rpc_id (JS
   * loginStarted(type, resumeSessionId, rpcId)). Sent before the login frame is mirrored; the
   * ordered native tail keeps it ahead of that frame.
   */
  nextLogin(resumeSessionId: string | null | undefined, rpcId: string | null | undefined): Promise<void> {
    if (!V2_BRIDGE_0_2_12) return Promise.resolve();
    const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);
    return this.send('nextLogin', { ...(text(resumeSessionId) && { resumeSessionId }), ...(text(rpcId) && { rpcId }) });
  }

  /**
   * Resolves once every operation already issued through this owner has settled in the
   * native bridge (records handed to the shared runtime). Best effort: never rejects, and
   * it is not a server acknowledgement — the transport-ws protocol has no per-frame acks,
   * so callers that must keep a transport alive pair this with their own linger.
   */
  async awaitNativeHandoff(): Promise<void> {
    // send() registers each operation into nativeTail synchronously, so awaiting the
    // tail repeatedly until inFlight returns to zero drains everything enqueued so far.
    for (let round = 0; round < 128; round++) {
      await this.nativeTail;
      if (this.inFlight === 0) return;
    }
  }

  // ---- 0.2.7 host facts (callEndedWithCause, callWarning, iceCandidate, ----
  // ---- mediaSnapshot, error, logEntry, networkChanged)                 ----
  // Each method validates exactly like the Dart facade factory and emits the
  // identical JSON shape; call-site wiring is intentionally left out (RN-2).

  /**
   * JS events the bridge never synthesizes (sdk_creation_started, session_timings,
   * gateway_check_*, call_timings). Android only: iOS has no host-event entry point, so
   * this resolves without submitting there. Always its own batch, so a rejection never
   * takes a sibling fact down.
   */
  reportHostEvent(event: V2HostEventName, payload: V2JsonObject, callHandle?: V2CallHandle, timestamp = new Date().toISOString()): Promise<void> {
    if (!v2HostEventsSupported()) return Promise.resolve();
    return this.submit([{ kind: 'hostEvent', event, payload, ...(callHandle != null && { call_handle: callHandle }), timestamp }]);
  }

  reportCallEndedWithCause(input: V2CallEndedWithCauseInput): Promise<void> {
    return this.submit([v2CallEndedWithCauseFact(input)]);
  }

  reportCallWarning(input: V2CallWarningInput): Promise<void> {
    return this.submit([v2CallWarningFact(input)]);
  }

  reportIceCandidate(input: V2IceCandidateInput): Promise<void> {
    return this.submit([v2IceCandidateFact(input)]);
  }

  reportMediaSnapshot(input: V2MediaSnapshotInput): Promise<void> {
    return this.submit([v2MediaSnapshotFact(input)]);
  }

  reportError(input: V2ErrorInput): Promise<void> {
    return this.submit([v2ErrorFact(input)]);
  }

  reportLogEntry(input: V2LogEntryInput): Promise<void> {
    return this.submit([v2LogEntryFact(input)]);
  }

  reportNetworkChanged(input: V2NetworkChangedInput): Promise<void> {
    return this.submit([v2NetworkChangedFact(input)]);
  }

  reportMediaPermission(input: V2MediaPermissionInput): Promise<void> {
    return this.submit([v2MediaPermissionFact(input)]);
  }

  /** Explicit client shutdown; never call this merely because a React engine/component detaches. */
  shutdown(): Promise<void> {
    liveV2Clients.delete(this);
    return this.send('shutdown');
  }

  // ---- Six native push families (pinned contract extension) ----
  // Only genuinely observed fields are carried; a stage or surface the code cannot
  // observe is never emitted, and no value is ever invented. Each observation gets
  // one identity (the caller's when supplied, otherwise a fresh one).

  reportPushRegistration(input: Omit<V2PushRegistrationFact, 'kind'>): Promise<void> {
    return this.observePush({ ...input, kind: 'pushRegistration' });
  }

  reportPushNotificationReceived(input: Omit<V2PushNotificationFact, 'kind' | 'stage'>): Promise<void> {
    return this.observePush({ ...input, kind: 'pushNotification', stage: 'received' });
  }

  reportPushNotificationProcessingStarted(input: Omit<V2PushNotificationFact, 'kind' | 'stage' | 'outcome' | 'durationMs'>): Promise<void> {
    return this.observePush({ ...input, kind: 'pushNotification', stage: 'processing_started' });
  }

  reportPushNotificationProcessingResult(
    input: Omit<V2PushNotificationFact, 'kind' | 'stage'> & { outcome: V2PushNotificationFact['outcome'] },
  ): Promise<void> {
    return this.observePush({ ...input, kind: 'pushNotification', stage: 'processing_result' });
  }

  reportCallNotification(
    input: Omit<V2CallNotificationFact, 'kind'> & { callId?: string },
  ): Promise<void> {
    const { callId, ...fact } = input;
    return this.observePush({
      ...fact,
      kind: 'callNotification',
      push: input.push ?? (callId ? this.pushContextProvider?.(callId) : undefined),
    });
  }

  reportPushAttachmentStarted(input: Omit<V2PushAttachmentFact, 'kind' | 'stage' | 'outcome' | 'durationMs'>): Promise<string> {
    const attemptId = input.attemptId ?? v2ObservationId();
    void this.observePush({ ...input, kind: 'pushAttachment', stage: 'started', attemptId });
    return Promise.resolve(attemptId);
  }

  reportPushAttachmentResult(
    input: Omit<V2PushAttachmentFact, 'kind' | 'stage'> & { attemptId: string },
  ): Promise<void> {
    return this.observePush({ ...input, kind: 'pushAttachment', stage: 'result' });
  }

  reportCallAction(
    input: Omit<V2CallActionFact, 'kind'> & { callId?: string },
  ): Promise<void> {
    const { callId, ...fact } = input;
    return this.observePush({
      ...fact,
      kind: 'callAction',
      push: input.push ?? (callId ? this.pushContextProvider?.(callId) : undefined),
    });
  }

  reportPushDiagnostic(input: Omit<V2PushDiagnosticFact, 'kind'>): Promise<void> {
    return this.observePush({ ...input, kind: 'pushDiagnostic' });
  }

  /**
   * Registers the integration's push-delivery correlation. Observations that name a
   * call id borrow that delivery's push context instead of inventing one; unknown
   * stays absent.
   */
  setNativePushContextProvider(
    provider: ((callId?: string | null) => V2PushContext | undefined) | null,
  ): void {
    this.pushContextProvider = provider ?? undefined;
  }

  private pushContextProvider?: (callId?: string | null) => V2PushContext | undefined;

  private pushProcessingBeganAt?: { pushId: string; at: number };
  private attachBeganAt = new Map<string, number>();

  private observePush(fact: V2Fact): Promise<void> {
    // Stage duration pairing uses this facade's own clock, exactly like the Android
    // capture: a started boundary captured here pairs with its result, and an
    // explicitly supplied duration always wins.
    const startedAt = v2ObservationNow();
    if (fact.kind === 'pushNotification' && fact.stage === 'processing_started') {
      const pushId = fact.push?.pushId;
      this.pushProcessingBeganAt = pushId != null ? { pushId, at: startedAt } : undefined;
    } else if (fact.kind === 'pushNotification' && fact.stage === 'processing_result') {
      const pushId = fact.push?.pushId;
      const began = this.pushProcessingBeganAt;
      this.pushProcessingBeganAt = undefined;
      if (fact.durationMs == null && pushId != null && began?.pushId === pushId) {
        fact = { ...fact, durationMs: Math.max(0, startedAt - began.at) };
      }
    } else if (fact.kind === 'pushAttachment' && fact.stage === 'started') {
      if (fact.attemptId != null) {
        if (this.attachBeganAt.size >= 8) this.attachBeganAt.delete(this.attachBeganAt.keys().next().value!);
        this.attachBeganAt.set(fact.attemptId, startedAt);
      }
    } else if (fact.kind === 'pushAttachment' && fact.stage === 'result') {
      const attemptId = fact.attemptId;
      const began = attemptId != null ? this.attachBeganAt.get(attemptId) : undefined;
      if (attemptId != null) this.attachBeganAt.delete(attemptId);
      if (fact.durationMs == null && began !== undefined) {
        fact = { ...fact, durationMs: Math.max(0, startedAt - began) };
      }
    }
    const record = recordNativePushFact(fact);
    if (!record) {
      // The observation would be rejected by the shared contract decoder; dropping it
      // here keeps the whole batch alive instead of failing every fact.
      log.warn(`[CallReportV2] Native push observation dropped: ${describePushDrop(fact)}`);
      return Promise.resolve();
    }
    return this.send<void>('submit', { facts: [record] }).catch(error => {
      log.warn('[CallReportV2] Native push observation rejected', error);
    });
  }
}

/** One push observation crossing the bridge, already shaped as the shared contract expects. */
export interface NativePushRecord {
  kind: 'nativePush';
  family: string;
  payload: Record<string, unknown>;
  timestamp?: string;
}

/** Validation mirrors the Dart 0.2.7 facade factories; failures are synchronous. */
function v2BoundedText(label: string, value: string | null | undefined, max: number, requireNonEmpty = false): void {
  if (value == null) return;
  if (value === '' && requireNonEmpty) throw new Error(`${label} is empty`);
  if (v2Utf8Bytes(value) > max) throw new Error(`${label} exceeds the ${max} byte limit`);
}

function v2FiniteNumber(label: string, value: number | null | undefined): void {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
}

function v2WireFact(built: V2Fact, timestamp: string | undefined): V2Fact {
  return { ...built, timestamp: timestamp ?? new Date().toISOString() };
}

function v2CallEndedWithCauseFact(input: V2CallEndedWithCauseInput): V2Fact {
  v2BoundedText('call_ended.cause', input.cause, 1024);
  v2BoundedText('call_ended.sip_reason', input.sipReason, 1024);
  v2BoundedText('call_ended.initiator', input.initiator, 1024);
  for (const [label, code] of [['call_ended.cause_code', input.causeCode], ['call_ended.sip_code', input.sipCode]] as const) {
    if (code != null && (!Number.isInteger(code) || code < 0 || code > 65535)) throw new Error(`${label} is out of range`);
  }
  v2FiniteNumber('call_ended.duration_ms', input.durationMs);
  if (input.durationMs < 0) throw new Error('call_ended.duration_ms must be a nonnegative number');
  return v2WireFact({
    kind: 'callEndedWithCause',
    call_handle: input.callHandle,
    reason: input.reason,
    last_state: input.lastState,
    answered: input.answered,
    duration_ms: input.durationMs,
    ...(input.cause != null && { cause: input.cause }),
    ...(input.causeCode != null && { cause_code: input.causeCode }),
    ...(input.sipCode != null && { sip_code: input.sipCode }),
    ...(input.sipReason != null && { sip_reason: input.sipReason }),
    ...(input.initiator != null && input.initiator !== '' && { initiator: input.initiator }),
  }, input.timestamp);
}

function v2CallWarningFact(input: V2CallWarningInput): V2Fact {
  v2BoundedText('call_warning.metric', input.metric, 256, true);
  v2BoundedText('call_warning.name', input.name, 1024);
  v2BoundedText('call_warning.message', input.message, 4096);
  v2FiniteNumber('call_warning.value', input.value);
  v2FiniteNumber('call_warning.threshold', input.threshold);
  return v2WireFact({
    kind: 'callWarning',
    call_handle: input.callHandle,
    code: input.code,
    ...(input.name != null && input.name !== '' && { name: input.name }),
    ...(input.metric != null && { metric: input.metric }),
    ...(input.value != null && { value: input.value }),
    ...(input.threshold != null && { threshold: input.threshold }),
    ...(input.message != null && input.message !== '' && { message: input.message }),
    ...(input.extra && Object.keys(input.extra).length > 0 && { payload_extra: { ...input.extra } }),
  }, input.timestamp);
}

function v2IceCandidateFact(input: V2IceCandidateInput): V2Fact {
  v2BoundedText('ice_candidate.candidate_line', input.candidateLine, 4096, true);
  if (input.side !== 'local' && input.side !== 'remote') throw new Error('ice_candidate.side must be local or remote');
  for (const [label, value] of [['ice_candidate.relay_protocol', input.relayProtocol], ['ice_candidate.url', input.url],
    ['ice_candidate.sdp_mid', input.sdpMid], ['ice_candidate.ice_gathering_state', input.iceGatheringState]] as const) {
    v2BoundedText(label, value, 4096, true);
  }
  v2FiniteNumber('ice_candidate.since_gathering_started_ms', input.sinceGatheringStartedMs);
  return v2WireFact({
    kind: 'iceCandidate',
    call_handle: input.callHandle,
    candidate_line: input.candidateLine,
    side: input.side,
    ...(input.relayProtocol != null && { relay_protocol: input.relayProtocol }),
    ...(input.url != null && { url: input.url }),
    ...(input.signaled != null && { signaled: input.signaled }),
    ...(input.sinceGatheringStartedMs != null && { since_gathering_started_ms: input.sinceGatheringStartedMs }),
    ...(input.sdpMid != null && { sdp_mid: input.sdpMid }),
    ...(input.sdpMLineIndex != null && input.sdpMLineIndex >= 0 && { sdp_m_line_index: input.sdpMLineIndex }),
    ...(input.iceGatheringState != null && { ice_gathering_state: input.iceGatheringState }),
  }, input.timestamp);
}

function v2MediaSnapshotFact(input: V2MediaSnapshotInput): V2Fact {
  if (!isPlainObject(input.payload)) throw new Error('media_snapshot payload must be an object');
  if (Object.keys(input.payload).length === 0) throw new Error('media_snapshot payload is empty');
  const changed = input.payload['changed'];
  const extra = input.payload['extra'];
  const marker = isPlainObject(extra) && Array.isArray(extra.changed) && extra.changed.length === 1
    ? extra.changed[0]
    : undefined;
  if (!Array.isArray(changed) || (changed.length === 0 && marker !== 'configuration' && marker !== 'peer_state')) {
    throw new Error('media_snapshot.changed must be a non-empty list unless extra identifies the peer group');
  }
  const json = JSON.stringify(input.payload);
  if (v2Utf8Bytes(json) > 16 * 1024) throw new Error('media_snapshot payload exceeds 16 KiB');
  return v2WireFact({
    kind: 'mediaSnapshot',
    call_handle: input.callHandle,
    payload: json,
  }, input.timestamp);
}

function v2ErrorFact(input: V2ErrorInput): V2Fact {
  v2BoundedText('error.message', input.message, 16 * 1024);
  v2BoundedText('error.code', input.code, 64, true);
  let details: string | undefined;
  if (input.details !== undefined) {
    if (!isPlainObject(input.details)) throw new Error('error.details must be an object');
    details = JSON.stringify(input.details);
    if (v2Utf8Bytes(details) > 16 * 1024) throw new Error('error.details exceeds the 16 KiB limit');
  }
  return v2WireFact({
    kind: 'error',
    call_handle: input.callHandle,
    ...(input.name != null && input.name !== '' && { name: input.name }),
    message: input.message,
    ...(input.code != null && { code: input.code }),
    is_fatal: input.isFatal ?? false,
    ...(details !== undefined && { details }),
  }, input.timestamp);
}

function v2LogEntryFact(input: V2LogEntryInput): V2Fact {
  v2BoundedText('log_entry.message', input.message, 16 * 1024);
  return v2WireFact({
    kind: 'logEntry',
    level: input.level,
    message: input.message,
  }, input.timestamp);
}

const V2_EFFECTIVE_TYPES = new Set(['slow-2g', '2g', '3g', '4g', '5g']);

function v2NetworkChangedFact(input: V2NetworkChangedInput): V2Fact {
  v2BoundedText('network_changed.network_type', input.networkType, 256, true);
  if (input.effectiveType != null && input.effectiveType !== '' && !V2_EFFECTIVE_TYPES.has(input.effectiveType)) {
    throw new Error('network_changed.effective_type is not a known value');
  }
  v2FiniteNumber('network_changed.downlink_mbps', input.downlinkMbps);
  return v2WireFact({
    kind: 'networkChanged',
    ...(input.callHandle != null && { call_handle: input.callHandle }),
    network_type: input.networkType,
    online: input.online,
    initial: input.initial ?? false,
    ...(input.effectiveType != null && input.effectiveType !== '' && { effective_type: input.effectiveType }),
    ...(input.downlinkMbps != null && { downlink_mbps: input.downlinkMbps }),
    ...(input.trigger != null && input.trigger !== '' && { trigger: input.trigger }),
    ...(input.connectionType != null && input.connectionType !== '' && { connection_type: input.connectionType }),
  }, input.timestamp);
}

function v2MediaPermissionFact(input: V2MediaPermissionInput): V2Fact {
  if (input.kind !== 'microphone' && input.kind !== 'camera') throw new Error('media_permission.kind must be microphone or camera');
  // Like JS: the error travels only with a refusal.
  const error = input.granted ? undefined : input.error;
  v2BoundedText('media_permission.error.name', error?.name, 1024);
  v2BoundedText('media_permission.error.message', error?.message, 4096);
  v2BoundedText('media_permission.error.code', error?.code, 64, true);
  return v2WireFact({
    kind: 'mediaPermission',
    ...(input.callHandle != null && { call_handle: input.callHandle }),
    media_kind: input.kind,
    granted: input.granted,
    after_recovery: input.afterRecovery === true,
    ...(error?.name != null && error.name !== '' && { error_name: error.name }),
    ...(error?.message != null && error.message !== '' && { error_message: error.message }),
    ...(error?.code != null && { error_code: error.code }),
  }, input.timestamp);
}

const NATIVE_PUSH_FAMILY: Record<string, string> = {
  pushNotification: 'push_notification',
  callNotification: 'call_notification',
  pushAttachment: 'push_attachment',
  callAction: 'call_action',
  pushRegistration: 'push_registration',
  pushDiagnostic: 'push_diagnostic',
};

/** Sources that are not OS delivery callbacks; `received` must never use them. */
const NON_OS_CALLBACK_SOURCES = new Set([
  V2_OBSERVATION_SOURCE.sdkEntry,
  V2_OBSERVATION_SOURCE.sdkSignaling,
  V2_OBSERVATION_SOURCE.notificationApi,
  V2_OBSERVATION_SOURCE.hostUi,
  V2_OBSERVATION_SOURCE.callkitApi,
]);

/** Produces a fresh lower-case observation identity for one boundary observation. */
export function v2ObservationId(): string {
  const id = uuid();
  return typeof id === 'string' ? id.toLowerCase() : String(id).toLowerCase();
}

/** Builds the exact pinned wire payload for one observation, or null when the contract rejects it. */
export function recordNativePushFact(fact: V2Fact): NativePushRecord | null {
  const family = NATIVE_PUSH_FAMILY[fact.kind];
  if (!family) return null;
  const observation = fact as V2Fact & NativePushObservationFields;
  const timestamp = observation.timestamp ?? new Date().toISOString();
  const payload: Record<string, unknown> = {};
  const put = (key: string, value: unknown): void => {
    if (value !== undefined && value !== null) payload[key] = value;
  };
  const observationId = v2ObservationId();
  const push = pushWireContext(observation.push);
  if (push) payload['push'] = push;
  if (fact.kind === 'pushNotification') {
    payload['stage'] = fact.stage;
    payload['observation_source'] = fact.observationSource;
    if (fact.stage === 'processing_result') {
      put('outcome', fact.outcome);
      put('duration_ms', finiteDuration(fact.durationMs));
    }
    put('reason', fact.reason);
    put('app_state', fact.appState);
  } else if (fact.kind === 'callNotification') {
    payload['stage'] = fact.stage;
    payload['observation_source'] = fact.observationSource;
    put('surface', fact.surface);
    put('ui_owner', fact.uiOwner);
    if (fact.customUi === true || fact.customUi === false) payload['custom_ui'] = fact.customUi;
    if (fact.stage === 'action') {
      put('action', fact.action);
      put('action_id', fact.actionId);
    }
    if (fact.stage === 'presentation_result') {
      put('outcome', fact.outcome);
      put('duration_ms', finiteDuration(fact.durationMs));
    }
    put('reason', fact.reason);
    if (fact.stage === 'configured' && fact.instrumentation) payload['instrumentation'] = instrumentationWirePayload(fact.instrumentation);
  } else if (fact.kind === 'pushAttachment') {
    payload['stage'] = fact.stage;
    payload['observation_source'] = fact.observationSource;
    put('attempt_id', fact.attemptId);
    if (fact.stage === 'result') {
      put('outcome', fact.outcome);
      put('reason', fact.reason);
      put('error_code', fact.errorCode);
      put('duration_ms', finiteDuration(fact.durationMs));
    }
  } else if (fact.kind === 'callAction') {
    payload['action'] = fact.action;
    payload['observation_source'] = fact.observationSource;
    put('interaction_source', fact.interactionSource);
  } else if (fact.kind === 'pushRegistration') {
    payload['state'] = fact.state;
    payload['observation_source'] = fact.observationSource;
    put('provider', fact.provider);
    put('outcome', fact.outcome);
    put('reason', fact.reason);
    put('error_code', fact.errorCode);
  } else if (fact.kind === 'pushDiagnostic') {
    payload['kind'] = fact.diagnosticKind;
    payload['observation_source'] = fact.observationSource;
    put('outcome', fact.outcome);
    put('reason', fact.reason);
    put('duration_ms', finiteDuration(fact.durationMs));
    put('error_code', fact.errorCode);
    put('action', fact.action);
  }
  if (observation.extra !== undefined && !isPlainObject(observation.extra)) {
    log.warn('[CallReportV2] Native push extra ignored: not a JSON object');
  } else if (observation.extra !== undefined) {
    payload['extra'] = observation.extra;
  }
  payload['observation_id'] = observation.observationId ?? observationId;
  const rejected = contractRejection(fact);
  if (rejected) return null;
  return { kind: 'nativePush', family, payload, timestamp };
}

/** Fields shared by every native push fact. */
interface NativePushObservationFields {
  push?: V2PushContext;
  observationId?: string;
  extra?: Record<string, unknown>;
}

/** The shared decoder rejects these input shapes; dropping here keeps batches intact. */
function contractRejection(fact: V2Fact): string | null {
  if (fact.kind === 'pushNotification' && fact.stage === 'received' &&
      NON_OS_CALLBACK_SOURCES.has(fact.observationSource)) {
    return `push_notification.received requires an OS delivery callback observation_source, not ${fact.observationSource}`;
  }
  if (fact.kind === 'callNotification' && fact.stage === 'dismissed' && fact.surface === 'ios_callkit') {
    return 'call_notification.dismissed cannot be observed on ios_callkit: CallKit has no generic dismissal callback';
  }
  return null;
}

function finiteDuration(durationMs: number | undefined): number | undefined {
  if (durationMs == null) return undefined;
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    log.warn('[CallReportV2] Native push duration_ms ignored: not a nonnegative number');
    return undefined;
  }
  return durationMs;
}

function pushWireContext(push: V2PushContext | undefined): Record<string, unknown> | undefined {
  if (!push) return undefined;
  const wire: Record<string, unknown> = {};
  if (push.pushId != null && push.pushId !== '') wire['push_id'] = push.pushId;
  if (push.providerMessageId != null && push.providerMessageId !== '') wire['provider_message_id'] = push.providerMessageId;
  if (push.provider != null && push.provider !== '') wire['provider'] = push.provider;
  if (push.channel != null && push.channel !== '') wire['channel'] = push.channel;
  if (push.messageKind != null && push.messageKind !== '') wire['message_kind'] = push.messageKind;
  return Object.keys(wire).length > 0 ? wire : undefined;
}

function instrumentationWirePayload(value: V2NotificationInstrumentation): Record<string, unknown> {
  const wire: Record<string, unknown> = {};
  if (value.receipt != null) wire['receipt'] = value.receipt;
  if (value.presentation != null) wire['presentation'] = value.presentation;
  if (value.actions != null) wire['actions'] = value.actions;
  if (value.dismissal != null) wire['dismissal'] = value.dismissal;
  return wire;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describePushDrop(fact: V2Fact): string | null {
  const rejection = contractRejection(fact);
  return rejection ?? (NATIVE_PUSH_FAMILY[fact.kind] ? fact.kind : `unsupported fact kind ${fact.kind}`);
}
