import { Call } from '../../models/call';
import { TelnyxCallState } from '../../models/call-state';
import { TelnyxConnectionState } from '../../models/connection-state';

// TelnyxRTC keeps a dropped call reattachable for 60 seconds after network
// loss (TelnyxRTC.RECONNECT_TIMEOUT in @telnyx/react-native-voice-sdk). Allow a
// small margin for the reattach event to reach this layer. Keep in step with it.
export const DROPPED_CALL_REATTACH_WINDOW_MS = 65000;

// Extra delay before re-checking a deferred decision, so the window has
// certainly closed when the re-check runs.
export const DROPPED_CALL_RECHECK_MARGIN_MS = 250;

// Fallback for Call-like objects without a drop timestamp (for example a
// partially mocked client): the first time a dropped call is observed is the
// closest approximation of when its recovery window started.
const firstSeenDroppedAt = new WeakMap<object, number>();

function resolveDroppedAt(call: Call, now: number): number {
  const reported = call.droppedAt;
  if (typeof reported === 'number' && Number.isFinite(reported)) {
    return reported;
  }

  const recorded = firstSeenDroppedAt.get(call);
  if (recorded !== undefined) {
    return recorded;
  }

  firstSeenDroppedAt.set(call, now);
  return now;
}

export function isDroppedCallRecovering(call: Call, now: number = Date.now()): boolean {
  if (call.currentState !== TelnyxCallState.DROPPED) {
    firstSeenDroppedAt.delete(call);
    return false;
  }

  return now - resolveDroppedAt(call, now) < DROPPED_CALL_REATTACH_WINDOW_MS;
}

/**
 * Whether a dropped call may still be reattached by the SDK.
 *
 * ERROR is deliberately not treated as the end of recovery: the SDK emits
 * `telnyx.client.error` for the socket close that precedes its 60 second
 * reattach window, so clearing on it would let the lifecycle handlers tear
 * down a call that is still recoverable. Only an explicit disconnect (which
 * clears tracked calls) or the window expiring ends recovery.
 */
export function shouldPreserveReattachingCall(
  calls: readonly Call[],
  connectionState: TelnyxConnectionState,
  now: number = Date.now()
): boolean {
  if (connectionState === TelnyxConnectionState.DISCONNECTED) {
    return false;
  }

  return calls.some((call) => isDroppedCallRecovering(call, now));
}

/**
 * How long until no dropped call can be reattached any more, or null when none
 * can be now. A decision deferred because of a reattaching call is re-checked
 * after this delay: the SDK's own recovery can fail silently inside the window,
 * and AppState handlers only run again on the next transition.
 */
export function getReattachWindowRemainingMs(
  calls: readonly Call[],
  connectionState: TelnyxConnectionState,
  now: number = Date.now()
): number | null {
  if (connectionState === TelnyxConnectionState.DISCONNECTED) {
    return null;
  }

  let remaining: number | null = null;
  for (const call of calls) {
    if (!isDroppedCallRecovering(call, now)) {
      continue;
    }
    const left = DROPPED_CALL_REATTACH_WINDOW_MS - (now - resolveDroppedAt(call, now));
    remaining = remaining === null ? left : Math.max(remaining, left);
  }
  return remaining;
}
