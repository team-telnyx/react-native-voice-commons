/**
 * Call Report V2 host events that the KMP 0.2.10 bridge never synthesizes itself:
 * sdk_creation_started, session_timings, gateway_check_* and call_timings. The shapes
 * follow @telnyx/webrtc-telemetry 0.3.1 (the JS SDK 2.28.2 telemetry); the native side
 * decodes each payload with the strict KMP contract serializer (unknown keys or wrong
 * types are rejected there), so nothing here can widen the wire contract.
 *
 * Android only: the iOS bridge has no host-event entry point (KMP keeps HostEvent
 * internal), so the reporter resolves without submitting there.
 */
import { Platform } from 'react-native';

export type V2HostEventName =
  | 'sdk_creation_started'
  | 'session_timings'
  | 'gateway_check_started'
  | 'gateway_check_succeeded'
  | 'gateway_check_failed'
  | 'call_timings';

export type V2Json = null | boolean | number | string | V2Json[] | { [key: string]: V2Json };
export type V2JsonObject = { [key: string]: V2Json };

export function v2HostEventsSupported(): boolean {
  return Platform.OS === 'android';
}

/** Drops undefined values (JS `defined`); null stays, the contract's explicit null. */
export function v2Defined(value: Record<string, V2Json | undefined>): V2JsonObject {
  const out: V2JsonObject = {};
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = item;
  return out;
}

const SECRET_KEYS = new Set(['password', 'passwd', 'token', 'login_token', 'telemetry_token',
  'access_token', 'refresh_token', 'jwt', 'authorization']);
/** JS isSecretKey: a password or token key at any depth ("Login-Token" too). RN adds any
 *  "...token"/"...password"/"...secret" key, so the push device token (Gap #7) never leaks. */
export const v2IsSecretKey = (key: string): boolean => {
  const normalized = key.toLowerCase().replace(/-/g, '_');
  return SECRET_KEYS.has(normalized) || /(token|password|secret)$/.test(normalized);
};

/** The client options as the app gave them, minus the V2 owner object itself. */
export function v2ClientOptionsForReport(options: object): Record<string, unknown> {
  const { callReportV2, ...rest } = options as Record<string, unknown>;
  return callReportV2 ? { ...rest, callReportV2: '[CallReportV2Client]' } : rest;
}

/** Removes "user:password@" from URLs (JS stripUrlCredentials). */
export function v2StripUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1');
}

/**
 * JS rawClientOptions: the client options as given, secrets replaced by "[REDACTED]",
 * functions by "[function]", cycles by "[circular]"; URL credentials are stripped.
 */
export function v2RawClientOptions(options: unknown): V2JsonObject {
  const seen = new WeakSet<object>();
  const describe = (value: unknown, depth: number): V2Json => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'function') return '[function]';
    if (typeof value === 'string') return v2StripUrlCredentials(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'object') return String(value);
    if (seen.has(value) || depth > 20) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => describe(item, depth + 1));
    const result: V2JsonObject = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      result[key] = v2IsSecretKey(key) && item != null && item !== '' ? '[REDACTED]' : describe(item, depth + 1);
    }
    return result;
  };
  const raw = describe(options, 0);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

export interface V2IceServerInput { urls: string | string[]; credential?: unknown }

/** JS toIceServerInits: one entry per URL, credential presence only. */
export function v2IceServerInfos(servers: readonly V2IceServerInput[]): V2JsonObject[] {
  return servers.flatMap((server) => (Array.isArray(server.urls) ? server.urls : [server.urls])
    .filter(Boolean)
    .map((url) => ({ url: v2StripUrlCredentials(String(url)), has_credential: !!server.credential })));
}

export interface V2SdkOptionsInput {
  login?: string;
  login_token?: string;
  debug?: boolean;
  logLevel?: string;
  region?: string;
  useTrickleIce?: boolean;
  prefetchIceCandidates?: boolean;
  forceRelayCandidate?: boolean;
  pushWhenActive?: boolean;
  pushNotificationDeviceToken?: string;
  iceServers?: readonly V2IceServerInput[];
  autoReconnect?: boolean;
}

/** JS SessionTelemetry.sdkOptions() for the React Native client (contract SdkOptions). */
export function v2SdkOptions(options: V2SdkOptionsInput, defaultIceServers: readonly V2IceServerInput[]): V2JsonObject {
  const token = !!options.login_token && !(options.login);
  const loginType = token ? 'token' : /^gencred/i.test(options.login ?? '') ? 'gencred' : 'sip_credentials';
  const custom = Array.isArray(options.iceServers) && options.iceServers.length > 0;
  const level = String(options.logLevel ?? '').toLowerCase();
  const logLevel = options.debug ? 'debug'
    : ['trace', 'debug', 'info', 'warn', 'error', 'off'].includes(level) ? level
    : level === 'warning' ? 'warn' : 'info';
  return {
    login: token ? null : options.login ?? null,
    debug: !!options.debug,
    login_type: loginType,
    explicit_rtc_provided: false,
    use_canary: null,
    skip_trailing: false,
    region: options.region || 'auto',
    keep_connection_alive_on_socket_close: false,
    hangup_on_before_unload: null,
    trickle_ice: !!options.useTrickleIce,
    prefetch_ice_candidates: !!options.prefetchIceCandidates,
    force_relay_candidate: !!options.forceRelayCandidate,
    muted_mic_on_start: false,
    push_when_active: !!options.pushWhenActive,
    early_sdp_answer: false,
    media_permissions_recovery: false,
    ice_servers: v2IceServerInfos(custom ? options.iceServers! : defaultIceServers),
    custom_ice_servers: custom,
    push_provider: options.pushNotificationDeviceToken ? (Platform.OS === 'ios' ? 'apns' : 'fcm') : 'none',
    log_level: logLevel,
    telemetry_enabled: true,
    auto_reconnect: options.autoReconnect !== false,
  };
}

/** JS toGatewayState: the contract enum, UNKNOWN for anything else. */
const GATEWAY_STATES = new Set(['UNREGED', 'TRYING', 'REGISTER', 'REGED', 'UNREGISTER', 'FAILED', 'FAIL_WAIT',
  'EXPIRED', 'NOREG', 'TIMEOUT', 'DOWN', 'ATTACHED']);
export const v2GatewayState = (raw: string): string => (GATEWAY_STATES.has(raw.toUpperCase()) ? raw.toUpperCase() : 'UNKNOWN');

/** JS cleanObject for server_result: JSON-safe copy without undefined members. */
export function v2CleanObject(value: unknown): V2JsonObject | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  try {
    const parsed = JSON.parse(JSON.stringify(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

type Emit = (event: V2HostEventName, payload: V2JsonObject) => void;

/**
 * JS SessionTelemetry's connect chain (session.ts _ensureChain/clientReady): one chain per
 * connect or reconnect, closed by client_ready with one session_timings; plus the numbered
 * gatewayState polls (gateway_check_*), renumbered after every login.
 */
export class V2SessionTimeline {
  readonly creationStartedAt = Date.now();
  private createdAt: number | null = null;
  private hasConnected = false;
  private chain: {
    startedAt: number; isReconnect: boolean; appWaitMs?: number; socketAttempts: number; loginAttempts: number;
    firstSocketAt?: number; socketConnectedAt?: number; firstLoginAt?: number; loginSucceededAt?: number;
  } | null = null;
  private gatewayCheckNumber = 0;
  private readonly gatewayChecks = new Map<string, { number: number; at: number }>();

  constructor(private readonly emit: Emit) {}

  created(): void { this.createdAt ??= Date.now(); }

  private ensureChain() {
    if (!this.chain) {
      const now = Date.now();
      this.chain = { startedAt: now, isReconnect: this.hasConnected, socketAttempts: 0, loginAttempts: 0 };
      if (!this.hasConnected && this.createdAt !== null) this.chain.appWaitMs = Math.max(0, now - this.createdAt);
      this.hasConnected = true;
    }
    return this.chain;
  }

  connectCalled(): void { this.ensureChain(); }
  socketStarting(): void {
    const chain = this.ensureChain();
    chain.socketAttempts += 1;
    chain.firstSocketAt ??= Date.now();
  }
  socketOpened(): void { if (this.chain) this.chain.socketConnectedAt = Date.now(); }
  loginStarted(): void {
    const chain = this.ensureChain();
    chain.loginAttempts += 1;
    chain.firstLoginAt ??= Date.now();
  }
  loginSucceeded(): void {
    this.ensureChain().loginSucceededAt = Date.now();
    this.gatewayCheckNumber = 0;
  }

  /** Right after client_ready: the step times, then the chain closes. */
  clientReady(): void {
    const chain = this.chain;
    if (!chain) return;
    const now = Date.now();
    const since = (from?: number, to?: number) => (from !== undefined && to !== undefined ? Math.max(0, to - from) : undefined);
    this.emit('session_timings', v2Defined({
      is_reconnect: chain.isReconnect,
      time_to_ready_ms: Math.max(0, now - this.creationStartedAt),
      connect_to_ready_ms: Math.max(0, now - chain.startedAt),
      app_wait_ms: chain.appWaitMs,
      socket_connect_ms: since(chain.firstSocketAt, chain.socketConnectedAt),
      login_ms: since(chain.firstLoginAt, chain.loginSucceededAt),
      login_to_ready_ms: since(chain.loginSucceededAt, now),
      socket_attempts: chain.socketAttempts,
      login_attempts: chain.loginAttempts,
    }));
    this.chain = null;
  }

  /** A gatewayState poll with this request id is about to go out. */
  gatewayCheckStarted(rpcId: string): void {
    const number = ++this.gatewayCheckNumber;
    this.gatewayChecks.set(rpcId, { number, at: Date.now() });
    this.emit('gateway_check_started', { check_number: number, extra: rpcId ? { rpc_id: rpcId } : {} });
  }

  gatewayCheckSucceeded(rpcId: string, params: unknown): void {
    const check = this.gatewayChecks.get(rpcId);
    if (!check) return;
    this.gatewayChecks.delete(rpcId);
    const raw = String((params as { state?: unknown } | undefined)?.state ?? '');
    this.emit('gateway_check_succeeded', {
      check_number: check.number,
      state: v2GatewayState(raw),
      raw_state: raw,
      response_time_ms: Math.max(0, Date.now() - check.at),
      extra: v2Defined({ rpc_id: rpcId || undefined, server_result: v2CleanObject(params) }),
    });
  }

  gatewayCheckFailed(rpcId: string, error: { name?: string; message?: string; code?: string } | undefined, willRetry = false): void {
    const check = this.gatewayChecks.get(rpcId);
    if (!check) return;
    this.gatewayChecks.delete(rpcId);
    this.emit('gateway_check_failed', {
      check_number: check.number,
      error: v2Defined({ name: error?.name || 'Error', message: error?.message ?? '', code: error?.code }),
      will_retry: willRetry,
      extra: v2Defined({ rpc_id: rpcId || undefined, response_time_ms: Math.max(0, Date.now() - check.at) }),
    });
  }
}

/** JS call.ts TIMING_MARKS: mark suffix -> call_timings field; extra = JS telemetry's own marks. */
const TIMING_MARKS: readonly [string, string, boolean][] = [
  ['answer-called', 'answer_called_ms', false],
  ['new-peer', 'peer_created_ms', false],
  ['get-user-media', 'media_devices_acquired_ms', false],
  ['peer-creation-end', 'peer_setup_complete_ms', false],
  ['start-negotiation', 'sdp_negotiation_started_ms', false],
  ['create-offer', 'sdp_local_created_ms', false],
  ['create-answer', 'sdp_local_created_ms', false],
  ['set-local-description', 'local_description_applied_ms', false],
  ['ice-gathering-started', 'ice_gathering_started_ms', false],
  ['send-sdp', 'sdp_sent_ms', false],
  ['first-candidate', 'first_ice_candidate_ms', false],
  ['first-non-host-candidate', 'first_srflx_or_relay_candidate_ms', false],
  ['ice-gathering-completed', 'all_ice_candidates_gathered_ms', false],
  ['ringing', 'remote_ringing_ms', false],
  ['telnyx-rtc-media', 'early_media_ms', false],
  ['telnyx-rtc-answer', 'remote_answered_ms', false],
  ['first-remote-media-track', 'first_remote_track_ms', false],
  ['set-remote-description', 'remote_description_applied_ms', false],
  ['call-active', 'call_active_ms', false],
  ['ice-connected', 'ice_connected_ms', false],
  ['dtls-connected', 'dtls_connected_ms', false],
  ['cr2-ice-checking', 'ice_checking_ms', true],
  ['cr2-peer-connecting', 'peer_connecting_ms', true],
];
export type V2TimingMark = (typeof TIMING_MARKS)[number][0];

/** The clock every mark uses (JS performance marks); the same as v2ObservationNow. */
export function v2MarkNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/** The marks of one peer/call: first time only, like JS `_marks[suffix] ??= now`. */
export class V2TimingMarks {
  readonly marks: Record<string, number> = {};
  mark(suffix: V2TimingMark): void { this.marks[suffix] ??= v2MarkNow(); }
  merge(other: V2TimingMarks | null | undefined): void {
    if (!other) return;
    for (const [suffix, time] of Object.entries(other.marks)) this.marks[suffix] ??= time;
  }
}

/**
 * JS CallTelemetry._sendTimings: the call_timings payload, each mark as ms since the call's
 * telemetry started; JS-only marks (and first_packet_sent_ms) under extra.
 */
export function v2CallTimingsPayload(startedAt: number, marks: V2TimingMarks, complete: boolean,
  firstPacketReceivedAt?: number | null, firstPacketSentAt?: number | null): V2JsonObject {
  const payload: V2JsonObject = { complete };
  const extra: V2JsonObject = {};
  const since = (time: number) => Math.max(0, Math.round((time - startedAt) * 1000) / 1000);
  for (const [suffix, field, isExtra] of TIMING_MARKS) {
    const target = isExtra ? extra : payload;
    const time = marks.marks[suffix];
    if (time !== undefined && target[field] === undefined) target[field] = since(time);
  }
  if (firstPacketReceivedAt != null) payload.first_packet_received_ms = since(firstPacketReceivedAt);
  if (firstPacketSentAt != null) extra.first_packet_sent_ms = since(firstPacketSentAt);
  if (Object.keys(extra).length) payload.extra = extra;
  return payload;
}
