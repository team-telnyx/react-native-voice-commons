/**
 * JS parity (@telnyx/webrtc BaseSession auto-reconnect; native Android #903 c069b635):
 * while the host is offline the SDK keeps making real signaling connect attempts with the
 * JS backoff instead of waiting for the connectivity callback, so every failed attempt
 * ends as one socket_failed record (attempt, will_retry, 1006, 45001, online=false).
 */

/** JS BaseSession.reconnectDelay base for attempt 1. */
export const RECONNECT_BASE_DELAY_MS = 1000;
/** JS cap of the exponential backoff. */
export const RECONNECT_MAX_DELAY_MS = 30000;
/** JS maxReconnectAttempts default: the offline retry chain is bounded by it. */
export const OFFLINE_RETRY_MAX_ATTEMPTS = 10;

/**
 * JS BaseSession.reconnectDelay: min(1000 * 2^(attempt - 1), 30000) ms with ±25% jitter.
 * `attempt` is 1-based; `random` is injectable for tests.
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const step = Math.max(0, Math.floor(attempt) - 1);
  const base = Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, step), RECONNECT_MAX_DELAY_MS);
  return base + Math.floor(base * 0.25 * (random() * 2 - 1));
}

/** The subset of a NetInfo state the reconnect policy reads. */
export interface NetInfoReachability {
  isConnected?: boolean | null;
  isInternetReachable?: boolean | null;
}

/**
 * The host's reachability from a NetInfo state: `false` when NetInfo says the device is
 * disconnected or the internet unreachable (the SDK's network-loss condition), `true` when
 * connected and not known to be unreachable, `null` while unknown.
 */
export function netInfoOnline(state: NetInfoReachability | null | undefined): boolean | null {
  if (!state) return null;
  if (state.isConnected === false || state.isInternetReachable === false) return false;
  if (state.isConnected === true) return true;
  return null;
}
