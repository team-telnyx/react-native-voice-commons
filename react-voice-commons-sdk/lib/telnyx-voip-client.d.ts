import { Observable } from 'rxjs';
import { TelnyxConnectionState } from './models/connection-state';
import { Call } from './models/call';
import { CredentialConfig, TelnyxEnvironment, TokenConfig } from './models/config';
import { type CustomHeaders } from './internal/calls/call-state-controller';
import { CallReportV2Telemetry } from './internal/call-report-v2';
import type { CallReportV2FlushOptions } from './internal/call-report-v2';
/**
 * Configuration options for TelnyxVoipClient
 */
export interface TelnyxVoipClientOptions {
  /** Enable automatic app state management (background/foreground behavior) - default: true */
  enableAppStateManagement?: boolean;
  /** Enable debug logging */
  debug?: boolean;
  /** Enable Trickle ICE for calls created by this client */
  useTrickleIce?: boolean;
  /** Signaling environment used for connections - default: production */
  environment?: TelnyxEnvironment;
  /**
   * Call Report V2 telemetry. V1 `/call_report` and V2 are both on by default
   * until V2 parity is proven; pass `enableCallReportsV2: false` to opt out.
   * When the native bridge is unavailable (e.g. Expo Go), reporting falls back
   * silently to no V2 — never crashing the host.
   */
  enableCallReportsV2?: boolean;
}
/**
 * The main public interface for the react-voice-commons module.
 *
 * This class serves as the Façade for the entire module, providing a simplified
 * API that completely hides the underlying complexity. It is the sole entry point
 * for developers using the react-voice-commons package.
 *
 * The TelnyxVoipClient is designed to be state-management agnostic, exposing
 * all observable state via RxJS streams. This allows developers to integrate it
 * into their chosen state management solution naturally.
 */
export declare class TelnyxVoipClient {
  private readonly _sessionManager;
  private readonly _callStateController;
  private readonly _options;
  private readonly _pendingCallKitAnswers;
  private _pendingPushCallKitUUID;
  private readonly _callReportV2;
  private _callReportV2Instance;
  private _nativePushSubscriptions;
  private _disposed;
  private _disposePromise?;
  /**
   * Opt-in Call Report V2 telemetry owner for this client. The facade is only
   * created when `enableCallReportsV2` is set; every observation helper is a
   * no-op without it, so push flows stay unchanged for V1-only hosts.
   */
  get callReportV2(): CallReportV2Telemetry;
  /**
   * Record that a usable push token was observed. Hosts that fetch their own
   * FCM token (Android) or observe PushKit registration call this once per
   * observation; the facade reports `push_registration.token_available`.
   */
  notePushToken(provider: 'fcm' | 'apns'): Promise<void>;
  /**
   * Waits at most `options.timeoutMs` (hard cap `CALL_REPORT_V2_FLUSH_TIMEOUT_MS`,
   * default 4000) for every locally recorded Call Report V2 record to leave this
   * JS runtime: pending reports settle in the native bridge (records handed to the
   * shared runtime), then a 2 s linger lets the proxy forward the handed frames
   * before the transport is closed or the network is blocked again. The linger runs
   * regardless of the drain outcome, mirroring Android's flush contract.
   *
   * This is a handoff plus linger, not an acknowledged flush: the transport-ws
   * protocol has no per-frame acks, so a returned true means the records left the
   * local queues, never that the server received them.
   *
   * Returns promptly (true, nothing to wait for) when reporting has no owner —
   * Call Report V2 is disabled, capture-only, or the session never started. Best
   * effort only; never intended to block a call's critical path: run it off the
   * app UI flow, e.g. before a call foreground service stops.
   */
  awaitCallReportV2Flush(options?: CallReportV2FlushOptions): Promise<boolean>;
  /** Subscribes to the native push relays so V2 observations stay genuine. */
  private _observeNativePushEvents;
  /** iOS: logs CallKit audio activation and interruptions in Call Report V2. */
  private _observeCallAudioEvents;
  /**
   * Check if the app was launched from a push notification.
   *
   * Use this to avoid double-login on cold start. When true, the SDK will
   * handle login internally via the push notification flow, so you should
   * skip your normal auto-login.
   *
   * @returns true if there is pending push notification data indicating a push-launched app
   */
  static isLaunchedFromPushNotification(): Promise<boolean>;
  /**
   * Creates a new TelnyxVoipClient instance.
   *
   * @param options Configuration options for the client
   */
  constructor(options?: TelnyxVoipClientOptions);
  /**
   * Stream of connection state changes.
   *
   * Emits the current status of the connection to the Telnyx backend.
   * Values include connecting, connected, disconnected, and error states.
   * Listen to this to show connection indicators in your UI.
   */
  get connectionState$(): Observable<TelnyxConnectionState>;
  /**
   * Stream of all current calls.
   *
   * Emits a list of all current Call objects. Use this for applications
   * that need to support multiple simultaneous calls (e.g., call waiting,
   * conference calls).
   */
  get calls$(): Observable<Call[]>;
  /**
   * Stream of the currently active call.
   *
   * A convenience stream that emits the currently active Call object.
   * It emits null when no call is in progress. Ideal for applications
   * that only handle a single call at a time.
   */
  get activeCall$(): Observable<Call | null>;
  /**
   * Current connection state (synchronous access).
   */
  get currentConnectionState(): TelnyxConnectionState;
  /**
   * Current list of calls (synchronous access).
   */
  get currentCalls(): Call[];
  /**
   * True while newCall() is still creating an outgoing call (the SDK is in
   * getUserMedia, possibly behind the OS microphone prompt) and no Call exists yet.
   */
  get isStartingCall(): boolean;
  /**
   * Current active call (synchronous access).
   */
  get currentActiveCall(): Call | null;
  /**
   * Check if there are any active calls (not in ENDED or FAILED state).
   * Matches TelnyxRTC `hasActiveCalls` property for multi-call support.
   */
  get hasActiveCalls(): boolean;
  /**
   * Access any active call tracked by the client.
   * A call will be accessible until it has ended (transitioned to the ENDED state).
   * This matches the TelnyxRTC `getCall(callId)` method for multi-call support.
   *
   * @param callId The unique identifier of a call.
   * @returns The Call object that matches the requested callId, or null if not found.
   * @example
   * ```typescript
   * const call = voipClient.getCall('some-call-uuid');
   * if (call) {
   *   console.log('Call state:', call.currentState);
   * }
   * ```
   */
  getCall(callId: string): Call | null;
  /**
   * Explicitly set the active call for multi-call scenarios.
   * @param callId The ID of the call to mark as active
   */
  setActiveCall(callId: string): void;
  /**
   * Clear the explicitly selected active call and return to default selection.
   */
  clearActiveCall(): void;
  /**
   * Swap the current active call with a held call.
   * On iOS this is coordinated through CallKit so native and SDK state stay aligned.
   *
   * @param targetCallId ID of the held call to make active
   */
  swapCalls(targetCallId: string): Promise<void>;
  /**
   * Current session ID (UUID) for this connection.
   */
  get sessionId(): string;
  /**
   * Configuration options for this client instance.
   */
  get options(): Required<TelnyxVoipClientOptions>;
  /**
   * Connects to the Telnyx platform using credential authentication.
   *
   * @param config The credential configuration containing SIP username and password
   * @returns A Promise that completes when the connection attempt is initiated
   *
   * Listen to connectionState$ to monitor the actual connection status.
   * Credentials are automatically stored for future reconnection.
   */
  login(config: CredentialConfig): Promise<void>;
  /**
   * Connects to the Telnyx platform using token authentication.
   *
   * @param config The token configuration containing the authentication token
   * @returns A Promise that completes when the connection attempt is initiated
   *
   * Listen to connectionState$ to monitor the actual connection status.
   * Token is automatically stored for future reconnection.
   */
  loginWithToken(config: TokenConfig): Promise<void>;
  /**
   * Disconnects from the Telnyx platform.
   *
   * This method terminates the connection, ends any active calls, and
   * cleans up all related resources.
   */
  logout(): Promise<void>;
  /**
   * Clears the SIP credentials and tokens the SDK persists for automatic
   * reconnection: the encrypted copies (iOS Keychain / Android
   * EncryptedSharedPreferences) and any legacy plain-AsyncStorage copies.
   *
   * `logout()` only disconnects, so call this when implementing a full
   * logout — otherwise `loginFromStoredConfig()` and the cold-start push
   * path can still silently reconnect with the stored account. Non-secret
   * preferences (trickle ICE, push-when-active, missed-call notifications,
   * quality metrics, signaling environment, ICE servers) are intentionally
   * kept.
   */
  clearStoredCredentials(): Promise<void>;
  /**
   * Attempts to reconnect using previously stored configuration.
   *
   * This method is used for auto-reconnection scenarios where the app
   * comes back to the foreground and needs to restore the connection.
   *
   * @returns Whether reconnection was successful.
   */
  loginFromStoredConfig(): Promise<boolean>;
  /**
   * Initiates a new outgoing call.
   *
   * @param destination The destination number or SIP URI to call
   * @param callerName Optional caller name to display
   * @param callerNumber Optional caller ID number
   * @param customHeaders Optional custom headers to include with the call
   * @returns A Promise that completes with the Call object once the invitation has been sent
   *
   * The call's state can be monitored through the returned Call object's streams.
   */
  newCall(
    destination: string,
    callerName?: string,
    callerNumber?: string,
    customHeaders?: CustomHeaders
  ): Promise<Call>;
  /**
   * Handle push notification payload.
   *
   * This is the unified entry point for all push notifications. It intelligently
   * determines whether to show a new incoming call UI or to process an already
   * actioned (accepted/declined) call upon app launch.
   *
   * @param payload The push notification payload
   */
  handlePushNotification(payload: Record<string, any>): Promise<void>;
  /**
   * Disables push notifications for the current session.
   *
   * This method sends a request to the Telnyx backend to disable push
   * notifications for the current registered device/session.
   */
  disablePushNotifications(): void;
  /**
   * Set a call to connecting state (used for push notification calls when answered via CallKit)
   * @param callId The ID of the call to set to connecting state
   * @internal
   */
  setCallConnecting(callId: string): void;
  /**
   * Find a call by its underlying Telnyx call object
   * @param telnyxCall The Telnyx call object to find
   * @internal
   */
  findCallByTelnyxCall(telnyxCall: any): Call | null;
  /**
   * Queue an answer action for when the call invite arrives (for CallKit integration)
   * This should be called when the user answers from CallKit before the socket connection is established
   * @param customHeaders Optional custom headers to include with the answer
   */
  queueAnswerFromCallKit(
    callKitUUIDOrHeaders?: string | Record<string, string>,
    customHeaders?: Record<string, string>
  ): void;
  /**
   * Queue an end action for when the call invite arrives (for CallKit integration)
   * This should be called when the user ends from CallKit before the socket connection is established
   */
  queueEndFromCallKit(callKitUUID?: string): void;
  /**
   * Associate the next push-delivered INVITE with its app-facing CallKit UUID.
   * The underlying signaling call ID remains unchanged.
   * On a cold start there is no TelnyxRTC client yet (SessionManager rebuilds it for
   * every push), so the UUID is queued here and flushed into the fresh client at
   * onClientReady — otherwise it is silently lost and the inbound Call never inherits
   * the app-facing identity.
   * @internal
   */
  setPushNotificationCallKitUUID(callKitUUID: string | null): void;
  /**
   * Dispose of the client and clean up all resources.
   *
   * After calling this method, the client instance should not be used anymore.
   * This is particularly important for background clients that should be
   * disposed after handling push notifications.
   */
  dispose(): Promise<void>;
  /**
   * Forward answers captured during cold start as soon as SessionManager has
   * created the TelnyxRTC instance. SessionManager invokes its ready callback
   * before connect(), so the UUID-keyed action is present when the INVITE
   * arrives.
   */
  private _flushPendingCallKitAnswers;
  /**
   * Forward a CallKit UUID captured before the TelnyxRTC client existed (cold
   * start) into the freshly created client. SessionManager invokes its ready
   * callback before connect(), so the UUID is in place before the INVITE.
   */
  private _flushPendingPushCallKitUUID;
  /**
   * Prefer an explicitly supplied token, otherwise hydrate it from PushKit's
   * native storage. PushKit registration starts in AppDelegate before React
   * mounts, so this removes the race between the JS token event and login.
   */
  private _withNativeVoipPushToken;
  /**
   * Store credential configuration for automatic reconnection
   */
  private _storeCredentials;
  /**
   * Store token configuration for automatic reconnection
   */
  private _storeToken;
  /**
   * Throw an error if the client has been disposed
   */
  private _throwIfDisposed;
  /**
   * Resolve the Call Report V2 reporting owner for a session. The telemetry
   * environment follows the same rule as the Flutter SDK: only a non-default
   * explicit environment wins, otherwise it derives from the signaling host,
   * so a DEV session never reports production telemetry.
   */
  private _ensureCallReportV2;
}
/**
 * Create or retrieve the shared TelnyxVoipClient instance.
 *
 * This uses a singleton pattern — calling it multiple times (e.g., inside a
 * React component body) always returns the same instance.  If you need to
 * reset the instance, call `destroyTelnyxVoipClient()` first.
 */
export declare function createTelnyxVoipClient(options?: TelnyxVoipClientOptions): TelnyxVoipClient;
/**
 * Destroy the shared TelnyxVoipClient instance.
 *
 * Disposes the current singleton so that a subsequent call to
 * `createTelnyxVoipClient()` will create a fresh instance.
 */
export declare function destroyTelnyxVoipClient(): Promise<void>;
/**
 * Create a new TelnyxVoipClient instance for background push notification handling.
 *
 * Unlike `createTelnyxVoipClient`, this always creates a new instance because
 * background isolates need their own independent client.
 */
export declare function createBackgroundTelnyxVoipClient(
  options?: TelnyxVoipClientOptions
): TelnyxVoipClient;
