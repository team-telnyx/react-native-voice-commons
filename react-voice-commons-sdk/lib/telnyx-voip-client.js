'use strict';
var __createBinding =
  (this && this.__createBinding) ||
  (Object.create
    ? function (o, m, k, k2) {
        if (k2 === undefined) k2 = k;
        var desc = Object.getOwnPropertyDescriptor(m, k);
        if (!desc || ('get' in desc ? !m.__esModule : desc.writable || desc.configurable)) {
          desc = {
            enumerable: true,
            get: function () {
              return m[k];
            },
          };
        }
        Object.defineProperty(o, k2, desc);
      }
    : function (o, m, k, k2) {
        if (k2 === undefined) k2 = k;
        o[k2] = m[k];
      });
var __setModuleDefault =
  (this && this.__setModuleDefault) ||
  (Object.create
    ? function (o, v) {
        Object.defineProperty(o, 'default', { enumerable: true, value: v });
      }
    : function (o, v) {
        o['default'] = v;
      });
var __importStar =
  (this && this.__importStar) ||
  (function () {
    var ownKeys = function (o) {
      ownKeys =
        Object.getOwnPropertyNames ||
        function (o) {
          var ar = [];
          for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
          return ar;
        };
      return ownKeys(o);
    };
    return function (mod) {
      if (mod && mod.__esModule) return mod;
      var result = {};
      if (mod != null)
        for (var k = ownKeys(mod), i = 0; i < k.length; i++)
          if (k[i] !== 'default') __createBinding(result, mod, k[i]);
      __setModuleDefault(result, mod);
      return result;
    };
  })();
Object.defineProperty(exports, '__esModule', { value: true });
exports.TelnyxVoipClient = void 0;
exports.createTelnyxVoipClient = createTelnyxVoipClient;
exports.destroyTelnyxVoipClient = destroyTelnyxVoipClient;
exports.createBackgroundTelnyxVoipClient = createBackgroundTelnyxVoipClient;
const react_native_1 = require('react-native');
const connection_state_1 = require('./models/connection-state');
const call_state_1 = require('./models/call-state');
const config_1 = require('./models/config');
const session_manager_1 = require('./internal/session/session-manager');
const signaling_environment_1 = require('./internal/signaling-environment');
const call_state_controller_1 = require('./internal/calls/call-state-controller');
const voice_pn_bridge_1 = require('./internal/voice-pn-bridge');
const call_report_v2_1 = require('./internal/call-report-v2');
const react_native_voice_sdk_1 = require('@telnyx/react-native-voice-sdk');
const ice_servers_storage_1 = require('./internal/ice-servers-storage');
const secure_storage_1 = require('./internal/secure-storage');
const USE_TRICKLE_ICE_STORAGE_KEY = '@use_trickle_ice';
const PUSH_WHEN_ACTIVE_STORAGE_KEY = '@push_when_active';
const MISSED_CALL_NOTIFICATIONS_STORAGE_KEY = '@enable_missed_call_notifications';
const QUALITY_METRICS_STORAGE_KEY = '@enable_quality_metrics';
const LEGACY_CALLKIT_ANSWER_KEY = '__legacy_callkit_answer__';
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
class TelnyxVoipClient {
  /**
   * Opt-in Call Report V2 telemetry owner for this client. The facade is only
   * created when `enableCallReportsV2` is set; every observation helper is a
   * no-op without it, so push flows stay unchanged for V1-only hosts.
   */
  get callReportV2() {
    return this._callReportV2;
  }
  /**
   * Record that a usable push token was observed. Hosts that fetch their own
   * FCM token (Android) or observe PushKit registration call this once per
   * observation; the facade reports `push_registration.token_available`.
   */
  async notePushToken(provider) {
    await this._callReportV2.noteTokenAvailable(provider);
  }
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
  async awaitCallReportV2Flush(options = {}) {
    return this._callReportV2.awaitCallReportV2Flush(options);
  }
  /** Subscribes to the native push relays so V2 observations stay genuine. */
  _observeNativePushEvents() {
    try {
      const { DeviceEventEmitter } = require('react-native');
      this._nativePushSubscriptions.push(
        DeviceEventEmitter.addListener('TelnyxPushDelivered', (event) => {
          void this._callReportV2.noteDelivered({
            metadata: event?.metadata ?? (event?.callId ? { call_id: event.callId } : null),
            source: 'fcm_callback',
            provider: 'fcm',
            channel: typeof event?.channel === 'string' ? event.channel : 'fcm_data',
            callbackEpochMs:
              typeof event?.callbackAtMs === 'number' ? event.callbackAtMs : undefined,
            pushId: typeof event?.pushId === 'string' ? event.pushId : undefined,
            messageKind: event?.messageKind,
          });
        })
      );
      this._nativePushSubscriptions.push(
        DeviceEventEmitter.addListener('TelnyxPushDiagnostic', (event) => {
          if (event?.kind === 'fcm_messages_deleted') {
            void this._callReportV2.noteFcmMessagesDeleted();
          }
        })
      );
    } catch (error) {
      if (this._options.debug) {
        console.log('TelnyxVoipClient: Native push telemetry relay unavailable', error);
      }
    }
  }
  /** iOS: logs CallKit audio activation and interruptions in Call Report V2. */
  _observeCallAudioEvents() {
    const bridge = react_native_1.NativeModules.CallKitBridge;
    if (react_native_1.Platform.OS !== 'ios' || !bridge || !this._options.enableCallReportsV2)
      return;
    this._nativePushSubscriptions.push(
      new react_native_1.NativeEventEmitter(bridge).addListener('CallAudioEvent', (event) => {
        void this._callReportV2.noteCallAudioEvent(event);
      })
    );
  }
  /**
   * Check if the app was launched from a push notification.
   *
   * Use this to avoid double-login on cold start. When true, the SDK will
   * handle login internally via the push notification flow, so you should
   * skip your normal auto-login.
   *
   * @returns true if there is pending push notification data indicating a push-launched app
   */
  static async isLaunchedFromPushNotification() {
    try {
      const pendingAction = await voice_pn_bridge_1.VoicePnBridge.getPendingPushAction();
      if (pendingAction?.action) return true;
      const pendingVoipPush = await voice_pn_bridge_1.VoicePnBridge.getPendingVoipPush();
      if (pendingVoipPush) return true;
      return false;
    } catch {
      return false;
    }
  }
  /**
   * Creates a new TelnyxVoipClient instance.
   *
   * @param options Configuration options for the client
   */
  constructor(options = {}) {
    this._pendingCallKitAnswers = new Map();
    this._pendingPushCallKitUUID = null;
    this._callReportV2 = new call_report_v2_1.CallReportV2Telemetry();
    this._callReportV2Instance = null;
    this._nativePushSubscriptions = [];
    this._disposed = false;
    this._options = {
      enableAppStateManagement: true,
      debug: false,
      useTrickleIce: false,
      environment: 'production',
      enableCallReportsV2: true,
      ...options,
    };
    // Initialize core components
    this._sessionManager = new session_manager_1.SessionManager({
      defaultEnvironment: this._options.environment,
    });
    this._callStateController = new call_state_controller_1.CallStateController(
      this._sessionManager
    );
    // Call Report V2 reporting owner for the sessions this client creates. The
    // provider resolves lazily per connect so the telemetry environment always
    // matches the signaling environment that the session actually uses.
    this._sessionManager.setCallReportV2Telemetry(this._callReportV2);
    this._sessionManager.setCallReportV2Provider(async (config) =>
      this._ensureCallReportV2(config)
    );
    // Set up callback to initialize call state controller listeners when client is ready
    this._sessionManager.setOnClientReady(() => {
      console.log(
        '🔧 TelnyxVoipClient: Client ready, initializing call state controller listeners'
      );
      this._flushPendingCallKitAnswers();
      this._flushPendingPushCallKitUUID();
      this._callStateController.initializeClientListeners();
    });
    // Relay genuine native push boundaries into the V2 observation families.
    // When the engine is down the native side stores the record instead, so a
    // cold start can report the delivery with its original callback time.
    this._observeNativePushEvents();
    this._observeCallAudioEvents();
    this._callReportV2.setPushCorrelationSources({
      receiptsTaker: () => voice_pn_bridge_1.VoicePnBridge.takePendingPushReceipts(),
      cleanupsTaker: () => voice_pn_bridge_1.VoicePnBridge.takePendingCallCleanups(),
      incomingPushIdResolver: (callId) =>
        voice_pn_bridge_1.VoicePnBridge.getIncomingPushIdForCall(callId),
      callStartedChecker: (callId) => voice_pn_bridge_1.VoicePnBridge.hasCallStarted(callId),
      callStartedMarker: (callId) => voice_pn_bridge_1.VoicePnBridge.markCallStarted(callId),
    });
    // Clear any tracked calls when the session disconnects, so ghosts
    // don't accumulate across background → foreground reconnect cycles.
    this._sessionManager.setOnDisconnect(() => {
      this._callStateController.clearAllCalls();
    });
    if (this._options.debug) {
      console.log('TelnyxVoipClient initialized with options:', this._options);
    }
  }
  // ========== Observable Streams ==========
  /**
   * Stream of connection state changes.
   *
   * Emits the current status of the connection to the Telnyx backend.
   * Values include connecting, connected, disconnected, and error states.
   * Listen to this to show connection indicators in your UI.
   */
  get connectionState$() {
    return this._sessionManager.connectionState$;
  }
  /**
   * Stream of all current calls.
   *
   * Emits a list of all current Call objects. Use this for applications
   * that need to support multiple simultaneous calls (e.g., call waiting,
   * conference calls).
   */
  get calls$() {
    return this._callStateController.calls$;
  }
  /**
   * Stream of the currently active call.
   *
   * A convenience stream that emits the currently active Call object.
   * It emits null when no call is in progress. Ideal for applications
   * that only handle a single call at a time.
   */
  get activeCall$() {
    return this._callStateController.activeCall$;
  }
  // ========== Synchronous State Access ==========
  /**
   * Current connection state (synchronous access).
   */
  get currentConnectionState() {
    return this._sessionManager.currentState;
  }
  /**
   * Current list of calls (synchronous access).
   */
  get currentCalls() {
    return this._callStateController.currentCalls;
  }
  /**
   * True while newCall() is still creating an outgoing call (the SDK is in
   * getUserMedia, possibly behind the OS microphone prompt) and no Call exists yet.
   */
  get isStartingCall() {
    return this._callStateController.isStartingCall;
  }
  /**
   * Current active call (synchronous access).
   */
  get currentActiveCall() {
    return this._callStateController.currentActiveCall;
  }
  /**
   * Check if there are any active calls (not in ENDED or FAILED state).
   * Matches TelnyxRTC `hasActiveCalls` property for multi-call support.
   */
  get hasActiveCalls() {
    return this.currentCalls.some(
      (call) =>
        call.currentState !== call_state_1.TelnyxCallState.ENDED &&
        call.currentState !== call_state_1.TelnyxCallState.FAILED
    );
  }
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
  getCall(callId) {
    return this._callStateController.getCall(callId);
  }
  /**
   * Explicitly set the active call for multi-call scenarios.
   * @param callId The ID of the call to mark as active
   */
  setActiveCall(callId) {
    this._throwIfDisposed();
    this._callStateController.setActiveCall(callId);
  }
  /**
   * Clear the explicitly selected active call and return to default selection.
   */
  clearActiveCall() {
    this._throwIfDisposed();
    this._callStateController.clearActiveCall();
  }
  /**
   * Swap the current active call with a held call.
   * On iOS this is coordinated through CallKit so native and SDK state stay aligned.
   *
   * @param targetCallId ID of the held call to make active
   */
  async swapCalls(targetCallId) {
    this._throwIfDisposed();
    const activeCall = this.currentActiveCall;
    const heldCall = this.getCall(targetCallId);
    if (!activeCall || !heldCall || activeCall.callId === heldCall.callId) {
      throw new Error('An active call and a different held call are required to swap calls');
    }
    if (activeCall.currentState !== call_state_1.TelnyxCallState.ACTIVE) {
      throw new Error(`Cannot swap active call in state: ${activeCall.currentState}`);
    }
    if (heldCall.currentState !== call_state_1.TelnyxCallState.HELD) {
      throw new Error(`Cannot swap target call in state: ${heldCall.currentState}`);
    }
    if (react_native_1.Platform.OS === 'ios') {
      const { callKitCoordinator } = await Promise.resolve().then(() =>
        __importStar(require('./callkit/callkit-coordinator'))
      );
      if (callKitCoordinator.isAvailable()) {
        const success = await callKitCoordinator.swapCallsFromUI(
          activeCall.telnyxCall,
          heldCall.telnyxCall
        );
        if (!success) {
          throw new Error('CallKit failed to swap calls');
        }
        return;
      }
    }
    await activeCall.hold();
    try {
      await heldCall.resume();
      this.setActiveCall(heldCall.callId);
    } catch (error) {
      await activeCall.resume().catch((resumeError) => {
        console.error('Failed to restore active call after swap failure', resumeError);
      });
      throw error;
    }
  }
  /**
   * Current session ID (UUID) for this connection.
   */
  get sessionId() {
    return this._sessionManager.sessionId;
  }
  /**
   * Configuration options for this client instance.
   */
  get options() {
    return this._options;
  }
  // ========== Authentication Methods ==========
  /**
   * Connects to the Telnyx platform using credential authentication.
   *
   * @param config The credential configuration containing SIP username and password
   * @returns A Promise that completes when the connection attempt is initiated
   *
   * Listen to connectionState$ to monitor the actual connection status.
   * Credentials are automatically stored for future reconnection.
   */
  async login(config) {
    this._throwIfDisposed();
    const errors = (0, config_1.validateConfig)(config);
    if (errors.length > 0) {
      throw new Error(`Invalid configuration: ${errors.join(', ')}`);
    }
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Logging in with credentials for user:', config.sipUser);
    }
    const loginConfig = await this._withNativeVoipPushToken({
      ...config,
      useTrickleIce: config.useTrickleIce ?? this._options.useTrickleIce,
      environment: config.environment ?? this._options.environment,
    });
    await voice_pn_bridge_1.VoicePnBridge.setIncomingCallRingtone(loginConfig.incomingCallRingtone);
    // Store credentials for future reconnection
    await this._storeCredentials(loginConfig);
    await this._sessionManager.connectWithCredential(loginConfig);
  }
  /**
   * Connects to the Telnyx platform using token authentication.
   *
   * @param config The token configuration containing the authentication token
   * @returns A Promise that completes when the connection attempt is initiated
   *
   * Listen to connectionState$ to monitor the actual connection status.
   * Token is automatically stored for future reconnection.
   */
  async loginWithToken(config) {
    this._throwIfDisposed();
    const errors = (0, config_1.validateConfig)(config);
    if (errors.length > 0) {
      throw new Error(`Invalid configuration: ${errors.join(', ')}`);
    }
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Logging in with token');
    }
    const loginConfig = await this._withNativeVoipPushToken({
      ...config,
      useTrickleIce: config.useTrickleIce ?? this._options.useTrickleIce,
      environment: config.environment ?? this._options.environment,
    });
    await voice_pn_bridge_1.VoicePnBridge.setIncomingCallRingtone(loginConfig.incomingCallRingtone);
    // Store token for future reconnection
    await this._storeToken(loginConfig);
    await this._sessionManager.connectWithToken(loginConfig);
  }
  /**
   * Disconnects from the Telnyx platform.
   *
   * This method terminates the connection, ends any active calls, and
   * cleans up all related resources.
   */
  async logout() {
    if (this._disposed) {
      return;
    }
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Logging out');
    }
    await this._sessionManager.disconnect();
  }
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
  async clearStoredCredentials() {
    this._throwIfDisposed();
    await (0, secure_storage_1.clearSecureCredentialStorage)();
  }
  /**
   * Attempts to reconnect using previously stored configuration.
   *
   * This method is used for auto-reconnection scenarios where the app
   * comes back to the foreground and needs to restore the connection.
   *
   * @returns Whether reconnection was successful.
   */
  async loginFromStoredConfig() {
    this._throwIfDisposed();
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Attempting to login from stored config');
    }
    try {
      // Retrieve stored credentials and token from secure storage, migrating
      // any legacy plain-AsyncStorage copies out of the plain store
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      const {
        username: storedUsername,
        password: storedPassword,
        credentialToken: storedCredentialToken,
        pushToken: storedPushToken,
      } = await (0, secure_storage_1.loadStoredCredentials)();
      const storedUseTrickleIce = await AsyncStorage.getItem(USE_TRICKLE_ICE_STORAGE_KEY);
      const storedPushWhenActive = await AsyncStorage.getItem(PUSH_WHEN_ACTIVE_STORAGE_KEY);
      const storedMissedCallNotifications = await AsyncStorage.getItem(
        MISSED_CALL_NOTIFICATIONS_STORAGE_KEY
      );
      const storedEnvironment = await AsyncStorage.getItem(
        signaling_environment_1.SIGNALING_ENVIRONMENT_STORAGE_KEY
      );
      const storedQualityMetrics = await AsyncStorage.getItem(QUALITY_METRICS_STORAGE_KEY);
      const iceServers = (0, ice_servers_storage_1.parseStoredIceServers)(
        await AsyncStorage.getItem(ice_servers_storage_1.ICE_SERVERS_STORAGE_KEY)
      );
      const useTrickleIce =
        storedUseTrickleIce === null ? this._options.useTrickleIce : storedUseTrickleIce === 'true';
      const pushWhenActive = storedPushWhenActive === 'true';
      const enableMissedCallNotifications = storedMissedCallNotifications === 'true';
      const enableQualityMetrics = storedQualityMetrics === 'true';
      const environment = (0, signaling_environment_1.resolveStoredEnvironment)(
        storedEnvironment,
        this._options.environment
      );
      const nativePushToken =
        react_native_1.Platform.OS === 'ios'
          ? (await voice_pn_bridge_1.VoicePnBridge.getVoipToken())?.trim()
          : null;
      const pushNotificationDeviceToken = nativePushToken || storedPushToken;
      if (nativePushToken && nativePushToken !== storedPushToken) {
        await (0, secure_storage_1.setSecureItem)(
          secure_storage_1.SECURE_STORAGE_PUSH_TOKEN_KEY,
          nativePushToken
        );
        await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_PUSH_TOKEN_KEY);
      }
      // Check if we have credential-based authentication data
      if (storedUsername && storedPassword) {
        // Create credential config from stored data
        const { createCredentialConfig } = require('./models/config');
        const config = createCredentialConfig(storedUsername, storedPassword, {
          pushNotificationDeviceToken,
          useTrickleIce,
          pushWhenActive,
          enableMissedCallNotifications,
          enableQualityMetrics,
          environment,
          iceServers,
        });
        if (this._options.debug) {
          console.log(
            'TelnyxVoipClient: Reconnecting with stored credentials for user:',
            storedUsername
          );
        }
        await this._sessionManager.connectWithCredential(config);
        return true;
      }
      // Check if we have token-based authentication data
      if (storedCredentialToken) {
        // Create token config from stored data
        const { createTokenConfig } = require('./models/config');
        const config = createTokenConfig(storedCredentialToken, {
          pushNotificationDeviceToken,
          useTrickleIce,
          pushWhenActive,
          enableMissedCallNotifications,
          enableQualityMetrics,
          environment,
          iceServers,
        });
        if (this._options.debug) {
          console.log('TelnyxVoipClient: Reconnecting with stored token');
        }
        await this._sessionManager.connectWithToken(config);
        return true;
      }
      // No stored authentication data found
      if (this._options.debug) {
        console.log('TelnyxVoipClient: No stored credentials or token found');
      }
      return false;
    } catch (error) {
      if (this._options.debug) {
        console.log('TelnyxVoipClient: Failed to login from stored config:', error);
      }
      return false;
    }
  }
  // ========== Call Management Methods ==========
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
  async newCall(destination, callerName, callerNumber, customHeaders) {
    this._throwIfDisposed();
    if (!destination || destination.trim() === '') {
      throw new Error('Destination is required');
    }
    if (this.currentConnectionState !== connection_state_1.TelnyxConnectionState.CONNECTED) {
      throw new Error(`Cannot make call when connection state is: ${this.currentConnectionState}`);
    }
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Creating new call to:', destination);
    }
    return await this._callStateController.newCall(
      destination,
      callerName,
      callerNumber,
      customHeaders
    );
  }
  // ========== Push Notification Methods ==========
  /**
   * Handle push notification payload.
   *
   * This is the unified entry point for all push notifications. It intelligently
   * determines whether to show a new incoming call UI or to process an already
   * actioned (accepted/declined) call upon app launch.
   *
   * @param payload The push notification payload
   */
  async handlePushNotification(payload) {
    this._throwIfDisposed();
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Handling push notification:', payload);
    }
    try {
      // Deliveries the native side stored while JS was down are replayed
      // before this push is processed, so the call's delivery correlation id
      // is adopted from the receipt before any observation resolves.
      await this._callReportV2.replayPendingPushReceipts();
      // SessionManager owns the entire push lifecycle: it disposes any prior
      // client, loads stored credentials if needed, and rebuilds the
      // TelnyxRTC bound to THIS push's voice_sdk_id. We deliberately do not
      // fall back to a generic loginFromStoredConfig() here — that would
      // create a parallel client with no voice_sdk_id awareness, which the
      // gateway then has to `punt` once the SessionManager-driven session
      // also registers, dropping the active call.
      await this._sessionManager.handlePushNotification(payload);
    } catch (error) {
      console.error('TelnyxVoipClient: Error handling push notification:', error);
      throw error;
    }
  }
  /**
   * Disables push notifications for the current session.
   *
   * This method sends a request to the Telnyx backend to disable push
   * notifications for the current registered device/session.
   */
  disablePushNotifications() {
    this._throwIfDisposed();
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Disabling push notifications');
    }
    this._sessionManager.disablePushNotifications();
  }
  // ========== CallKit Integration Methods ==========
  /**
   * Set a call to connecting state (used for push notification calls when answered via CallKit)
   * @param callId The ID of the call to set to connecting state
   * @internal
   */
  setCallConnecting(callId) {
    this._callStateController.setCallConnecting(callId);
  }
  /**
   * Find a call by its underlying Telnyx call object
   * @param telnyxCall The Telnyx call object to find
   * @internal
   */
  findCallByTelnyxCall(telnyxCall) {
    return this._callStateController.findCallByTelnyxCall(telnyxCall);
  }
  /**
   * Queue an answer action for when the call invite arrives (for CallKit integration)
   * This should be called when the user answers from CallKit before the socket connection is established
   * @param customHeaders Optional custom headers to include with the answer
   */
  queueAnswerFromCallKit(callKitUUIDOrHeaders, customHeaders = {}) {
    this._throwIfDisposed();
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Queuing answer action from CallKit', {
        callKitUUIDOrHeaders,
        customHeaders,
      });
    }
    const telnyxClient = this._sessionManager.telnyxClient;
    if (telnyxClient && typeof telnyxClient.queueAnswerFromCallKit === 'function') {
      telnyxClient.queueAnswerFromCallKit(callKitUUIDOrHeaders, customHeaders);
    } else {
      const normalizedUUID =
        typeof callKitUUIDOrHeaders === 'string' ? callKitUUIDOrHeaders.toLowerCase() : undefined;
      const actionKey = normalizedUUID ?? LEGACY_CALLKIT_ANSWER_KEY;
      let retainedUUIDOrHeaders = normalizedUUID;
      if (callKitUUIDOrHeaders && typeof callKitUUIDOrHeaders !== 'string') {
        retainedUUIDOrHeaders = { ...callKitUUIDOrHeaders };
      }
      this._pendingCallKitAnswers.set(actionKey, {
        callKitUUIDOrHeaders: retainedUUIDOrHeaders,
        customHeaders: { ...customHeaders },
      });
    }
  }
  /**
   * Queue an end action for when the call invite arrives (for CallKit integration)
   * This should be called when the user ends from CallKit before the socket connection is established
   */
  queueEndFromCallKit(callKitUUID) {
    this._throwIfDisposed();
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Queuing end action from CallKit');
    }
    const telnyxClient = this._sessionManager.telnyxClient;
    if (telnyxClient && typeof telnyxClient.queueEndFromCallKit === 'function') {
      telnyxClient.queueEndFromCallKit(callKitUUID);
    } else {
      console.warn(
        'TelnyxVoipClient: TelnyxRTC client not available or method not found for queueEndFromCallKit'
      );
    }
  }
  /**
   * Associate the next push-delivered INVITE with its app-facing CallKit UUID.
   * The underlying signaling call ID remains unchanged.
   * On a cold start there is no TelnyxRTC client yet (SessionManager rebuilds it for
   * every push), so the UUID is queued here and flushed into the fresh client at
   * onClientReady — otherwise it is silently lost and the inbound Call never inherits
   * the app-facing identity.
   * @internal
   */
  setPushNotificationCallKitUUID(callKitUUID) {
    const telnyxClient = this._sessionManager.telnyxClient;
    if (telnyxClient && typeof telnyxClient.setPushNotificationCallKitUUID === 'function') {
      telnyxClient.setPushNotificationCallKitUUID(callKitUUID);
      this._pendingPushCallKitUUID = callKitUUID;
      return;
    }
    this._pendingPushCallKitUUID = callKitUUID;
  }
  // ========== Lifecycle Methods ==========
  /**
   * Dispose of the client and clean up all resources.
   *
   * After calling this method, the client instance should not be used anymore.
   * This is particularly important for background clients that should be
   * disposed after handling push notifications.
   */
  async dispose() {
    if (this._disposePromise) {
      return this._disposePromise;
    }
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Disposing client');
    }
    this._disposed = true;
    this._disposePromise = (async () => {
      try {
        await this._sessionManager.dispose();
      } finally {
        this._pendingCallKitAnswers.clear();
        this._pendingPushCallKitUUID = null;
        this._callStateController.dispose();
        for (const subscription of this._nativePushSubscriptions) {
          try {
            subscription.remove();
          } catch {
            // Listeners already detached.
          }
        }
        this._nativePushSubscriptions = [];
        await this._callReportV2.shutdown();
      }
    })();
    return this._disposePromise;
  }
  // ========== Private Methods ==========
  /**
   * Forward answers captured during cold start as soon as SessionManager has
   * created the TelnyxRTC instance. SessionManager invokes its ready callback
   * before connect(), so the UUID-keyed action is present when the INVITE
   * arrives.
   */
  _flushPendingCallKitAnswers() {
    const telnyxClient = this._sessionManager.telnyxClient;
    if (!telnyxClient || typeof telnyxClient.queueAnswerFromCallKit !== 'function') {
      return;
    }
    for (const [actionKey, pendingAnswer] of this._pendingCallKitAnswers) {
      try {
        telnyxClient.queueAnswerFromCallKit(
          pendingAnswer.callKitUUIDOrHeaders,
          pendingAnswer.customHeaders
        );
        this._pendingCallKitAnswers.delete(actionKey);
      } catch (error) {
        console.error('TelnyxVoipClient: Failed to restore pending CallKit answer', {
          actionKey,
          error,
        });
      }
    }
  }
  /**
   * Forward a CallKit UUID captured before the TelnyxRTC client existed (cold
   * start) into the freshly created client. SessionManager invokes its ready
   * callback before connect(), so the UUID is in place before the INVITE.
   */
  _flushPendingPushCallKitUUID() {
    const telnyxClient = this._sessionManager.telnyxClient;
    if (
      !telnyxClient ||
      !this._pendingPushCallKitUUID ||
      typeof telnyxClient.setPushNotificationCallKitUUID !== 'function'
    ) {
      return;
    }
    try {
      telnyxClient.setPushNotificationCallKitUUID(this._pendingPushCallKitUUID);
      this._pendingPushCallKitUUID = null;
    } catch (error) {
      console.error('TelnyxVoipClient: Failed to restore pending push CallKit UUID', error);
    }
  }
  /**
   * Prefer an explicitly supplied token, otherwise hydrate it from PushKit's
   * native storage. PushKit registration starts in AppDelegate before React
   * mounts, so this removes the race between the JS token event and login.
   */
  async _withNativeVoipPushToken(config) {
    if (react_native_1.Platform.OS !== 'ios' || config.pushNotificationDeviceToken?.trim()) {
      return config;
    }
    const nativePushToken = (await voice_pn_bridge_1.VoicePnBridge.getVoipToken())?.trim();
    if (!nativePushToken) {
      return config;
    }
    if (this._options.debug) {
      console.log('TelnyxVoipClient: Using PushKit token from native storage');
    }
    // A genuine PushKit token was just observed; the V2 owner records it as
    // token availability when enabled.
    void this._callReportV2.noteTokenAvailable('apns');
    return {
      ...config,
      pushNotificationDeviceToken: nativePushToken,
    };
  }
  /**
   * Store credential configuration for automatic reconnection
   */
  async _storeCredentials(config) {
    try {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      // Non-secret preferences stay in AsyncStorage.
      await AsyncStorage.setItem(
        USE_TRICKLE_ICE_STORAGE_KEY,
        String(config.useTrickleIce ?? false)
      );
      await AsyncStorage.setItem(
        PUSH_WHEN_ACTIVE_STORAGE_KEY,
        String(config.pushWhenActive ?? false)
      );
      await AsyncStorage.setItem(
        MISSED_CALL_NOTIFICATIONS_STORAGE_KEY,
        String(config.enableMissedCallNotifications ?? false)
      );
      await AsyncStorage.setItem(
        QUALITY_METRICS_STORAGE_KEY,
        String(config.enableQualityMetrics ?? false)
      );
      await AsyncStorage.setItem(
        signaling_environment_1.SIGNALING_ENVIRONMENT_STORAGE_KEY,
        config.environment ?? this._options.environment ?? 'production'
      );
      if (config.iceServers) {
        await AsyncStorage.setItem(
          ice_servers_storage_1.ICE_SERVERS_STORAGE_KEY,
          JSON.stringify(config.iceServers)
        );
      } else {
        await AsyncStorage.removeItem(ice_servers_storage_1.ICE_SERVERS_STORAGE_KEY);
      }
      // SIP credentials are secrets: store them in secure storage (iOS
      // Keychain / Android EncryptedSharedPreferences), never in plain
      // AsyncStorage. Migrate first so a login that omits the optional push
      // token still moves any legacy plain-AsyncStorage copy (e.g. a stored
      // push token from before this SDK version) into the encrypted store
      // instead of leaving it extractable in plain storage.
      await (0, secure_storage_1.migrateLegacyCredentialStorage)();
      await (0, secure_storage_1.setSecureItem)(
        secure_storage_1.SECURE_STORAGE_USERNAME_KEY,
        config.sipUser
      );
      await (0, secure_storage_1.setSecureItem)(
        secure_storage_1.SECURE_STORAGE_PASSWORD_KEY,
        config.sipPassword
      );
      if (config.pushNotificationDeviceToken) {
        await (0, secure_storage_1.setSecureItem)(
          secure_storage_1.SECURE_STORAGE_PUSH_TOKEN_KEY,
          config.pushNotificationDeviceToken
        );
        await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_PUSH_TOKEN_KEY);
      }
      // Clear any existing token since we're using credentials
      await (0, secure_storage_1.removeSecureItem)(
        secure_storage_1.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY
      );
      await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY);
      // Remove any remaining plain-AsyncStorage copies of the secrets
      await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_USERNAME_KEY);
      await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_PASSWORD_KEY);
      if (this._options.debug) {
        console.log('TelnyxVoipClient: Stored credentials for user:', config.sipUser);
      }
    } catch (error) {
      if (this._options.debug) {
        console.log('TelnyxVoipClient: Failed to store credentials:', error);
      }
      // Don't throw here - storage failure shouldn't prevent login
    }
  }
  /**
   * Store token configuration for automatic reconnection
   */
  async _storeToken(config) {
    try {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      // Non-secret preferences stay in AsyncStorage.
      await AsyncStorage.setItem(
        USE_TRICKLE_ICE_STORAGE_KEY,
        String(config.useTrickleIce ?? false)
      );
      await AsyncStorage.setItem(
        PUSH_WHEN_ACTIVE_STORAGE_KEY,
        String(config.pushWhenActive ?? false)
      );
      await AsyncStorage.setItem(
        MISSED_CALL_NOTIFICATIONS_STORAGE_KEY,
        String(config.enableMissedCallNotifications ?? false)
      );
      await AsyncStorage.setItem(
        QUALITY_METRICS_STORAGE_KEY,
        String(config.enableQualityMetrics ?? false)
      );
      await AsyncStorage.setItem(
        signaling_environment_1.SIGNALING_ENVIRONMENT_STORAGE_KEY,
        config.environment ?? this._options.environment ?? 'production'
      );
      if (config.iceServers) {
        await AsyncStorage.setItem(
          ice_servers_storage_1.ICE_SERVERS_STORAGE_KEY,
          JSON.stringify(config.iceServers)
        );
      } else {
        await AsyncStorage.removeItem(ice_servers_storage_1.ICE_SERVERS_STORAGE_KEY);
      }
      // The credential token is a secret: store it in secure storage (iOS
      // Keychain / Android EncryptedSharedPreferences), never in plain
      // AsyncStorage. Migrate first so a login that omits the optional push
      // token still moves any legacy plain-AsyncStorage copy (e.g. a stored
      // push token from before this SDK version) into the encrypted store
      // instead of leaving it extractable in plain storage.
      await (0, secure_storage_1.migrateLegacyCredentialStorage)();
      await (0, secure_storage_1.setSecureItem)(
        secure_storage_1.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY,
        config.token
      );
      if (config.pushNotificationDeviceToken) {
        await (0, secure_storage_1.setSecureItem)(
          secure_storage_1.SECURE_STORAGE_PUSH_TOKEN_KEY,
          config.pushNotificationDeviceToken
        );
        await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_PUSH_TOKEN_KEY);
      }
      // Clear any existing credentials since we're using token
      await (0, secure_storage_1.removeSecureItem)(secure_storage_1.SECURE_STORAGE_USERNAME_KEY);
      await (0, secure_storage_1.removeSecureItem)(secure_storage_1.SECURE_STORAGE_PASSWORD_KEY);
      await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_USERNAME_KEY);
      await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_PASSWORD_KEY);
      await AsyncStorage.removeItem(secure_storage_1.SECURE_STORAGE_CREDENTIAL_TOKEN_KEY);
      if (this._options.debug) {
        console.log('TelnyxVoipClient: Stored authentication token');
      }
    } catch (error) {
      if (this._options.debug) {
        console.log('TelnyxVoipClient: Failed to store token:', error);
      }
      // Don't throw here - storage failure shouldn't prevent login
    }
  }
  /**
   * Throw an error if the client has been disposed
   */
  _throwIfDisposed() {
    if (this._disposed) {
      throw new Error('TelnyxVoipClient has been disposed');
    }
  }
  /**
   * Resolve the Call Report V2 reporting owner for a session. The telemetry
   * environment follows the same rule as the Flutter SDK: only a non-default
   * explicit environment wins, otherwise it derives from the signaling host,
   * so a DEV session never reports production telemetry.
   */
  async _ensureCallReportV2(config) {
    if (!this._options.enableCallReportsV2) {
      return null;
    }
    const environment = config.environment ?? this._options.environment ?? 'production';
    const loginType = (0, config_1.isCredentialConfig)(config)
      ? config.sipUser.startsWith('gencred')
        ? 'gencred'
        : 'sip_credentials'
      : 'token';
    let sdkInstanceId = this._callReportV2Instance;
    if (!sdkInstanceId) {
      sdkInstanceId = await (0, call_report_v2_1.loadOrCreateSdkInstanceId)();
      this._callReportV2Instance = sdkInstanceId;
    }
    const facade = await this._callReportV2.session({
      ...(environment !== 'production' ? { environment } : {}),
      signalingHost: (0, react_native_voice_sdk_1.resolveSignalingHost)(environment),
      loginType,
      sdkInstanceId,
    });
    if (facade) {
      if (config.pushNotificationDeviceToken) {
        await this._callReportV2.notePushRegistrationConfigured(
          react_native_1.Platform.OS === 'ios' ? 'apns' : 'fcm'
        );
      }
      // V2 start replays every pending delivery the native side stored while
      // JS was down; the take-and-delete store keeps each exactly once.
      await this._callReportV2.replayPendingPushReceipts();
    }
    return facade;
  }
}
exports.TelnyxVoipClient = TelnyxVoipClient;
// ========== Factory Functions ==========
let _sharedInstance = null;
/**
 * Create or retrieve the shared TelnyxVoipClient instance.
 *
 * This uses a singleton pattern — calling it multiple times (e.g., inside a
 * React component body) always returns the same instance.  If you need to
 * reset the instance, call `destroyTelnyxVoipClient()` first.
 */
function createTelnyxVoipClient(options) {
  if (_sharedInstance) {
    return _sharedInstance;
  }
  _sharedInstance = new TelnyxVoipClient(options);
  return _sharedInstance;
}
/**
 * Destroy the shared TelnyxVoipClient instance.
 *
 * Disposes the current singleton so that a subsequent call to
 * `createTelnyxVoipClient()` will create a fresh instance.
 */
async function destroyTelnyxVoipClient() {
  const sharedInstance = _sharedInstance;
  if (sharedInstance) {
    _sharedInstance = null;
    await sharedInstance.dispose();
  }
}
/**
 * Create a new TelnyxVoipClient instance for background push notification handling.
 *
 * Unlike `createTelnyxVoipClient`, this always creates a new instance because
 * background isolates need their own independent client.
 */
function createBackgroundTelnyxVoipClient(options) {
  return new TelnyxVoipClient(options);
}
