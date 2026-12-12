import { Observable } from 'rxjs';
import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { TelnyxConnectionState } from '../../models/connection-state';
import { Config, CredentialConfig, TelnyxEnvironment, TokenConfig } from '../../models/config';
import type { CallReportV2Telemetry } from '../call-report-v2';
import type { CallReportV2Client } from '@telnyx/react-native-voice-sdk';
export interface SessionManagerOptions {
  /** Environment used when a config or stored restore does not specify one */
  defaultEnvironment?: TelnyxEnvironment;
}
/**
 * Manages the connection lifecycle to the Telnyx platform.
 *
 * This class handles authentication, connection state management,
 * and automatic reconnection logic.
 */
export declare class SessionManager {
  private readonly _connectionState;
  private _telnyxClient?;
  private _currentConfig?;
  private _sessionId;
  private _disposed;
  private _disposing;
  private _connectionGeneration;
  private _disposePromise?;
  private _connectPromise?;
  private _onClientReady?;
  private _onDisconnect?;
  private _callReportV2?;
  private _callReportV2Provider?;
  private readonly _defaultEnvironment;
  constructor(options?: SessionManagerOptions);
  /**
   * Observe native push telemetry through the owner client when Call Report V2
   * is enabled. Absent a telemetry owner, every observation is a no-op.
   */
  get callReportV2(): CallReportV2Telemetry | undefined;
  setCallReportV2Telemetry(telemetry: CallReportV2Telemetry): void;
  /**
   * Resolve the V2 reporting owner for a session connect. The provider receives
   * the exact config that will drive signaling, so the telemetry environment
   * can never drift from the signaling environment.
   */
  setCallReportV2Provider(provider: (config: Config) => Promise<CallReportV2Client | null>): void;
  /**
   * Observable stream of connection state changes
   */
  get connectionState$(): Observable<TelnyxConnectionState>;
  /**
   * Set callback to be called when the Telnyx client is ready
   */
  setOnClientReady(callback: () => void): void;
  /**
   * Set callback to be called when the session disconnects, so dependent
   * subsystems (e.g. the call state controller) can clear their state.
   */
  setOnDisconnect(callback: () => void): void;
  /**
   * Current connection state (synchronous access)
   */
  get currentState(): TelnyxConnectionState;
  /**
   * Current session ID
   */
  get sessionId(): string;
  /**
   * Get the underlying Telnyx client instance
   */
  get telnyxClient(): TelnyxSDK.TelnyxRTC | undefined;
  get useTrickleIce(): boolean;
  /**
   * Connect using credential authentication
   */
  connectWithCredential(config: CredentialConfig): Promise<void>;
  /**
   * Connect using token authentication
   */
  connectWithToken(config: TokenConfig): Promise<void>;
  /**
   * Disconnect from the Telnyx platform.
   *
   * The DISCONNECTED state is emitted BEFORE awaiting the underlying
   * client teardown so that observers (including the auto-reconnect logic
   * in TelnyxVoiceApp) cannot read a stale CONNECTED value during the
   * short window while the socket is being torn down. Tracked calls are
   * cleared here too, since a torn-down socket will never emit the
   * ENDED/FAILED events that normally trigger per-call cleanup.
   */
  disconnect(): Promise<void>;
  /**
   * Disable push notifications for the current session.
   * Delegates to the TelnyxRTC client's disablePushNotification() method
   * which sends a 'telnyx_rtc.disable_push_notification' message via the socket.
   */
  disablePushNotifications(): void;
  /**
   * Handle push notification with stored config
   */
  handlePushNotificationWithConfig(pushMetaData: any, config: Config): void;
  /**
   * Handle push notification (async version)
   */
  handlePushNotification(payload: Record<string, any>): Promise<void>;
  private _hasActiveOrHeldCall;
  /**
   * Dispose of the session manager and clean up resources
   */
  dispose(): Promise<void>;
  /**
   * Internal method to establish connection with or without push notification handling
   */
  private _connect;
  private _dispose;
  private _runConnect;
  /**
   * Set up event listeners for the Telnyx client
   */
  private _setupClientListeners;
  /**
   * Extract the actual payload metadata from wrapped push notification payload
   */
  private _extractPushPayload;
  /**
   * Generate a unique session ID
   */
  private _generateSessionId;
  private _assertCanStartConnection;
  private _isTeardownActive;
  private _isConnectCanceled;
  private _throwIfConnectCanceled;
  private _createConnectCanceledError;
  private _disconnectClient;
  private _disconnectAndForgetClient;
}
