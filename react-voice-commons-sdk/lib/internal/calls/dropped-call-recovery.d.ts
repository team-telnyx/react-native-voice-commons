import { Call } from '../../models/call';
import { TelnyxConnectionState } from '../../models/connection-state';
export declare const DROPPED_CALL_REATTACH_WINDOW_MS = 65000;
export declare const DROPPED_CALL_RECHECK_MARGIN_MS = 250;
export declare function isDroppedCallRecovering(call: Call, now?: number): boolean;
/**
 * Whether a dropped call may still be reattached by the SDK.
 *
 * ERROR is deliberately not treated as the end of recovery: the SDK emits
 * `telnyx.client.error` for the socket close that precedes its 60 second
 * reattach window, so clearing on it would let the lifecycle handlers tear
 * down a call that is still recoverable. Only an explicit disconnect (which
 * clears tracked calls) or the window expiring ends recovery.
 */
export declare function shouldPreserveReattachingCall(
  calls: readonly Call[],
  connectionState: TelnyxConnectionState,
  now?: number
): boolean;
/**
 * How long until no dropped call can be reattached any more, or null when none
 * can be now. A decision deferred because of a reattaching call is re-checked
 * after this delay: the SDK's own recovery can fail silently inside the window,
 * and AppState handlers only run again on the next transition.
 */
export declare function getReattachWindowRemainingMs(
  calls: readonly Call[],
  connectionState: TelnyxConnectionState,
  now?: number
): number | null;
