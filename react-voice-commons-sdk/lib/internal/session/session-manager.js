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
exports.SessionManager = void 0;
const rxjs_1 = require('rxjs');
const operators_1 = require('rxjs/operators');
const TelnyxSDK = __importStar(require('@telnyx/react-native-voice-sdk'));
const sdk_identity_1 = require('../sdk-identity');
const ice_servers_storage_1 = require('../ice-servers-storage');
const signaling_environment_1 = require('../signaling-environment');
const secure_storage_1 = require('../secure-storage');
const connection_state_1 = require('../../models/connection-state');
const config_1 = require('../../models/config');
const USE_TRICKLE_ICE_STORAGE_KEY = '@use_trickle_ice';
const PUSH_WHEN_ACTIVE_STORAGE_KEY = '@push_when_active';
const MISSED_CALL_NOTIFICATIONS_STORAGE_KEY = '@enable_missed_call_notifications';
const QUALITY_METRICS_STORAGE_KEY = '@enable_quality_metrics';
// Release debug console logging: dev builds only, so release builds log nothing
// sensitive (VSDK-1316). `__DEV__` is a React Native global that is absent in
// plain Node (tests), hence the typeof guard.
const RELEASE_DEBUG_ENABLED = typeof __DEV__ !== 'undefined' && __DEV__;
const debugLog = (...args) => {
  if (RELEASE_DEBUG_ENABLED) {
    console.log(...args);
  }
};
/**
 * Manages the connection lifecycle to the Telnyx platform.
 *
 * This class handles authentication, connection state management,
 * and automatic reconnection logic.
 */
class SessionManager {
  constructor(options = {}) {
    this._connectionState = new rxjs_1.BehaviorSubject(
      connection_state_1.TelnyxConnectionState.DISCONNECTED
    );
    this._disposed = false;
    this._disposing = false;
    this._connectionGeneration = 0;
    this._sessionId = this._generateSessionId();
    this._defaultEnvironment = options.defaultEnvironment ?? 'production';
  }
  /**
   * Observe native push telemetry through the owner client when Call Report V2
   * is enabled. Absent a telemetry owner, every observation is a no-op.
   */
  get callReportV2() {
    return this._callReportV2;
  }
  setCallReportV2Telemetry(telemetry) {
    this._callReportV2 = telemetry;
  }
  /**
   * Resolve the V2 reporting owner for a session connect. The provider receives
   * the exact config that will drive signaling, so the telemetry environment
   * can never drift from the signaling environment.
   */
  setCallReportV2Provider(provider) {
    this._callReportV2Provider = provider;
  }
  /**
   * Observable stream of connection state changes
   */
  get connectionState$() {
    return this._connectionState.asObservable().pipe((0, operators_1.distinctUntilChanged)());
  }
  /**
   * Set callback to be called when the Telnyx client is ready
   */
  setOnClientReady(callback) {
    this._onClientReady = callback;
  }
  /**
   * Set callback to be called when the session disconnects, so dependent
   * subsystems (e.g. the call state controller) can clear their state.
   */
  setOnDisconnect(callback) {
    this._onDisconnect = callback;
  }
  /**
   * Current connection state (synchronous access)
   */
  get currentState() {
    return this._connectionState.value;
  }
  /**
   * Current session ID
   */
  get sessionId() {
    return this._sessionId;
  }
  /**
   * Get the underlying Telnyx client instance
   */
  get telnyxClient() {
    return this._telnyxClient;
  }
  get useTrickleIce() {
    return Boolean(this._currentConfig?.useTrickleIce);
  }
  /**
   * Connect using credential authentication
   */
  async connectWithCredential(config) {
    this._assertCanStartConnection();
    this._currentConfig = config;
    await this._connect();
    this._assertCanStartConnection();
  }
  /**
   * Connect using token authentication
   */
  async connectWithToken(config) {
    this._assertCanStartConnection();
    this._currentConfig = config;
    await this._connect();
    this._assertCanStartConnection();
  }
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
  async disconnect() {
    if (this._disposed) {
      return;
    }
    this._connectionGeneration += 1;
    this._currentConfig = undefined;
    this._connectionState.next(connection_state_1.TelnyxConnectionState.DISCONNECTED);
    if (this._onDisconnect) {
      try {
        this._onDisconnect();
      } catch (error) {
        console.error('Error in onDisconnect callback:', error);
      }
    }
    if (this._telnyxClient) {
      await this._disconnectAndForgetClient(this._telnyxClient, 'Error during disconnect:');
    }
  }
  /**
   * Disable push notifications for the current session.
   * Delegates to the TelnyxRTC client's disablePushNotification() method
   * which sends a 'telnyx_rtc.disable_push_notification' message via the socket.
   */
  disablePushNotifications() {
    if (
      !this._isTeardownActive() &&
      this._telnyxClient &&
      this.currentState === connection_state_1.TelnyxConnectionState.CONNECTED
    ) {
      console.log('SessionManager: Disabling push notifications for session:', this._sessionId);
      this._telnyxClient.disablePushNotification();
    } else {
      console.warn('SessionManager: Cannot disable push - client not connected');
    }
  }
  /**
   * Handle push notification with stored config
   */
  handlePushNotificationWithConfig(pushMetaData, config) {
    if (this._isTeardownActive()) {
      return;
    }
    this._currentConfig = config;
    // Implementation for handling push notifications
    // This would integrate with the actual Telnyx SDK push handling
    console.log('Handling push notification with config:', { pushMetaData, config: config.type });
  }
  /**
   * Handle push notification (async version)
   */
  async handlePushNotification(payload) {
    if (this._isTeardownActive()) {
      return;
    }
    debugLog(
      'SessionManager: RELEASE DEBUG - Processing push notification, payload:',
      JSON.stringify(payload)
    );
    // Call Report V2: the SDK begins consuming the pushed payload here. The
    // observation only fires when a delivery is known; otherwise it stays absent.
    void this._callReportV2?.noteProcessingStarted(this._extractPushPayload(payload));
    // Store the push notification payload for when the client is created
    this._pendingPushPayload = payload;
    // A second-call push must stay on the client that owns the active/held
    // call. Tearing it down destroys the first signaling session and clears
    // the call collection before CallKit can complete Hold & Accept.
    if (this._telnyxClient && this._hasActiveOrHeldCall(this._telnyxClient)) {
      const actualPayload = this._extractPushPayload(payload);
      const processVoIPNotification = this._telnyxClient.processVoIPNotification;
      if (typeof processVoIPNotification !== 'function') {
        void this._callReportV2?.noteProcessingResult(
          actualPayload,
          'rejected',
          'active client cannot process voip notification'
        );
        throw new Error('TelnyxRTC client cannot process an active-call VoIP notification');
      }
      console.log(
        'SessionManager: Preserving active client while processing second-call push notification'
      );
      void this._callReportV2?.noteProcessingStarted(actualPayload);
      void this._callReportV2?.noteAttachmentStarted(actualPayload);
      processVoIPNotification.call(this._telnyxClient, actualPayload);
      void this._callReportV2?.noteProcessingResult(actualPayload, 'accepted');
      this._pendingPushPayload = null;
      return;
    }
    // The cold/no-active-call path still rebuilds the client so the socket is
    // stamped with the push voice_sdk_id before connecting.
    if (this._telnyxClient) {
      await this._disconnectAndForgetClient(
        this._telnyxClient,
        'SessionManager: disconnect of prior client threw:'
      );
    }
    if (this._isTeardownActive()) {
      return;
    }
    if (this.currentState !== connection_state_1.TelnyxConnectionState.DISCONNECTED) {
      this._connectionState.next(connection_state_1.TelnyxConnectionState.DISCONNECTED);
    }
    // If we don't have a config yet but we're processing a push notification,
    // attempt to load stored config first (for terminated app startup)
    if (!this._currentConfig && !this._telnyxClient) {
      debugLog(
        'SessionManager: RELEASE DEBUG - No config available, attempting to load from stored config for push notification'
      );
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
        const storedIceServers = await AsyncStorage.getItem(
          ice_servers_storage_1.ICE_SERVERS_STORAGE_KEY
        );
        const iceServers = (0, ice_servers_storage_1.parseStoredIceServers)(storedIceServers);
        const useTrickleIce = storedUseTrickleIce === 'true';
        const pushWhenActive = storedPushWhenActive === 'true';
        const enableMissedCallNotifications = storedMissedCallNotifications === 'true';
        const enableQualityMetrics = storedQualityMetrics === 'true';
        const environment = (0, signaling_environment_1.resolveStoredEnvironment)(
          storedEnvironment,
          this._defaultEnvironment
        );
        if (this._isTeardownActive()) {
          return;
        }
        // Check if we have credential-based authentication data
        if (storedUsername && storedPassword) {
          debugLog('SessionManager: RELEASE DEBUG - Found stored credentials, creating config');
          const { createCredentialConfig } = require('../../models/config');
          this._currentConfig = createCredentialConfig(storedUsername, storedPassword, {
            pushNotificationDeviceToken: storedPushToken,
            useTrickleIce,
            pushWhenActive,
            enableMissedCallNotifications,
            enableQualityMetrics,
            environment,
            iceServers,
          });
        }
        // Check if we have token-based authentication data
        else if (storedCredentialToken) {
          debugLog('SessionManager: RELEASE DEBUG - Found stored token, creating config');
          const { createTokenConfig } = require('../../models/config');
          this._currentConfig = createTokenConfig(storedCredentialToken, {
            pushNotificationDeviceToken: storedPushToken,
            useTrickleIce,
            pushWhenActive,
            enableMissedCallNotifications,
            enableQualityMetrics,
            environment,
            iceServers,
          });
        }
        if (this._currentConfig) {
          debugLog(
            'SessionManager: RELEASE DEBUG - Successfully loaded stored config for push notification'
          );
        } else {
          debugLog('SessionManager: RELEASE DEBUG - No stored authentication data found');
        }
      } catch (error) {
        console.warn('SessionManager: Failed to load stored config for push notification:', error);
      }
    }
    if (this._isTeardownActive()) {
      return;
    }
    // If we already have a client, process the push notification immediately
    if (this._telnyxClient) {
      debugLog(
        'SessionManager: RELEASE DEBUG - Client available, processing push notification immediately'
      );
      // Use type assertion to access the processVoIPNotification method
      // This method sets the isCallFromPush flag which is needed for proper push handling
      if (typeof this._telnyxClient.processVoIPNotification === 'function') {
        debugLog(
          'SessionManager: RELEASE DEBUG - Calling processVoIPNotification with payload:',
          JSON.stringify(payload)
        );
        // Extract the actual push notification metadata that the client expects
        const actualPayload = this._extractPushPayload(payload);
        void this._callReportV2?.noteProcessingStarted(actualPayload);
        void this._callReportV2?.noteAttachmentStarted(actualPayload);
        this._telnyxClient.processVoIPNotification(actualPayload);
        void this._callReportV2?.noteProcessingResult(actualPayload, 'accepted');
        debugLog('SessionManager: RELEASE DEBUG - Called processVoIPNotification successfully');
      } else {
        console.warn(
          'SessionManager: processVoIPNotification method not available on TelnyxRTC client'
        );
      }
      // Clear the pending payload since it was processed
      this._pendingPushPayload = null;
    } else {
      debugLog(
        'SessionManager: RELEASE DEBUG - No client available, checking if we can trigger immediate connection'
      );
      // If we have config (either existing or newly loaded from storage) and
      // are not currently connected/connecting, trigger immediate connection.
      // We accept DISCONNECTED and ERROR (a socket failure bumps state to
      // ERROR) so a push after a failed session still re-establishes the
      // connection. The _connect() method will process the pending push
      // payload BEFORE calling connect().
      if (
        this._currentConfig &&
        (this.currentState === connection_state_1.TelnyxConnectionState.DISCONNECTED ||
          this.currentState === connection_state_1.TelnyxConnectionState.ERROR)
      ) {
        debugLog(
          'SessionManager: RELEASE DEBUG - Triggering immediate connection for push notification with config type:',
          this._currentConfig.type || 'credential'
        );
        try {
          await this._connect();
          if (this._isTeardownActive()) {
            return;
          }
          debugLog(
            'SessionManager: RELEASE DEBUG - Successfully connected after push notification trigger'
          );
        } catch (error) {
          if (this._isTeardownActive()) {
            return;
          }
          console.error(
            'SessionManager: Failed to connect after push notification trigger:',
            error
          );
        }
      } else {
        debugLog(
          'SessionManager: RELEASE DEBUG - Cannot trigger connection, config available:',
          !!this._currentConfig,
          'current state:',
          this.currentState
        );
        debugLog(
          'SessionManager: RELEASE DEBUG - Push payload stored for later processing when client becomes available'
        );
      }
    }
    debugLog('SessionManager: RELEASE DEBUG - Push notification handling complete');
  }
  _hasActiveOrHeldCall(client) {
    const calls =
      typeof client.getActiveCalls === 'function'
        ? client.getActiveCalls()
        : Array.from(client.calls?.values?.() || []);
    return calls.some((call) => call?.state === 'active' || call?.state === 'held');
  }
  /**
   * Dispose of the session manager and clean up resources
   */
  async dispose() {
    if (this._disposed) {
      return;
    }
    if (!this._disposePromise) {
      this._disposePromise = this._dispose();
    }
    await this._disposePromise;
  }
  /**
   * Internal method to establish connection with or without push notification handling
   */
  async _connect() {
    const previousConnect = this._connectPromise;
    if (previousConnect) {
      try {
        await previousConnect;
      } catch (error) {
        if (this._isTeardownActive()) {
          throw error;
        }
      }
    }
    this._assertCanStartConnection();
    const config = this._currentConfig;
    if (!config) {
      throw new Error('No configuration provided');
    }
    const connectionGeneration = (this._connectionGeneration += 1);
    const connectPromise = this._runConnect(config, connectionGeneration);
    this._connectPromise = connectPromise;
    try {
      await connectPromise;
    } finally {
      if (this._connectPromise === connectPromise) {
        this._connectPromise = undefined;
      }
    }
  }
  async _dispose() {
    this._disposing = true;
    this._connectionGeneration += 1;
    const inFlightConnect = this._connectPromise;
    await this.disconnect();
    if (inFlightConnect) {
      try {
        await inFlightConnect;
      } catch {
        // A connect canceled by disposal is expected; the cleanup path runs in _runConnect.
      }
    }
    const client = this._telnyxClient;
    if (client) {
      await this._disconnectAndForgetClient(client, 'Error during dispose disconnect:');
    }
    this._currentConfig = undefined;
    this._pendingPushPayload = null;
    this._disposed = true;
    this._disposing = false;
    this._connectionState.complete();
  }
  async _runConnect(config, connectionGeneration) {
    this._throwIfConnectCanceled(connectionGeneration);
    this._connectionState.next(connection_state_1.TelnyxConnectionState.CONNECTING);
    let client;
    let canceledConnectCleanupCompleted = false;
    try {
      // Clean up existing client
      if (this._telnyxClient) {
        await this._disconnectClient(this._telnyxClient, 'Error during disconnect:');
      }
      this._throwIfConnectCanceled(connectionGeneration);
      // Create new client instance with authentication options
      let clientOptions;
      if ((0, config_1.isCredentialConfig)(config)) {
        clientOptions = {
          login: config.sipUser,
          password: config.sipPassword,
          logLevel: config.debug ? 'debug' : 'warn',
          debug: config.debug ?? false,
          pushNotificationDeviceToken: config.pushNotificationDeviceToken,
          pushWhenActive: config.pushWhenActive,
          enableMissedCallNotifications: config.enableMissedCallNotifications ?? false,
          useTrickleIce: config.useTrickleIce,
          environment: config.environment ?? this._defaultEnvironment,
          enableCallReports: config.enableCallReports,
          enableQualityMetrics: config.enableQualityMetrics,
          callReportInterval: config.callReportInterval,
          callReportLogLevel: config.callReportLogLevel,
          callReportMaxLogEntries: config.callReportMaxLogEntries,
          iceServers: config.iceServers,
          sdkName: sdk_identity_1.REACT_NATIVE_COMMONS_SDK_IDENTITY.name,
          sdkVersion: sdk_identity_1.REACT_NATIVE_COMMONS_SDK_IDENTITY.version,
        };
        console.log(
          '🔧 SessionManager: Creating TelnyxRTC with credential config, logLevel:',
          clientOptions.logLevel,
          'pushToken:',
          !!config.pushNotificationDeviceToken
        );
      } else if ((0, config_1.isTokenConfig)(config)) {
        clientOptions = {
          login_token: config.token,
          logLevel: config.debug ? 'debug' : 'warn',
          debug: config.debug ?? false,
          pushNotificationDeviceToken: config.pushNotificationDeviceToken,
          pushWhenActive: config.pushWhenActive,
          enableMissedCallNotifications: config.enableMissedCallNotifications ?? false,
          useTrickleIce: config.useTrickleIce,
          environment: config.environment ?? this._defaultEnvironment,
          enableCallReports: config.enableCallReports,
          enableQualityMetrics: config.enableQualityMetrics,
          callReportInterval: config.callReportInterval,
          callReportLogLevel: config.callReportLogLevel,
          callReportMaxLogEntries: config.callReportMaxLogEntries,
          iceServers: config.iceServers,
          sdkName: sdk_identity_1.REACT_NATIVE_COMMONS_SDK_IDENTITY.name,
          sdkVersion: sdk_identity_1.REACT_NATIVE_COMMONS_SDK_IDENTITY.version,
        };
        console.log(
          '🔧 SessionManager: Creating TelnyxRTC with token config, logLevel:',
          clientOptions.logLevel,
          'pushToken:',
          !!config.pushNotificationDeviceToken
        );
      } else {
        throw new Error('Invalid configuration type');
      }
      // Resolve the Call Report V2 reporting owner from the exact config that
      // drives this session, so telemetry and signaling environments agree.
      // Without a provider the connect path stays synchronous up to the first
      // await, matching the SDK's connection contract.
      const callReportV2Provider = this._callReportV2Provider;
      const callReportV2 = callReportV2Provider ? await callReportV2Provider(config) : null;
      if (callReportV2) {
        clientOptions.callReportV2 = callReportV2;
      }
      client = new TelnyxSDK.TelnyxRTC(clientOptions);
      this._telnyxClient = client;
      // CRITICAL: Process any pending push notification payload BEFORE connecting
      // This ensures voice_sdk_id and other payload variables are set before connect() is called
      const pendingPushPayload = this._pendingPushPayload;
      if (pendingPushPayload) {
        debugLog(
          'SessionManager: RELEASE DEBUG - Processing pending push notification BEFORE connect:',
          JSON.stringify(pendingPushPayload)
        );
        if (typeof this._telnyxClient.processVoIPNotification === 'function') {
          debugLog(
            'SessionManager: RELEASE DEBUG - Calling processVoIPNotification BEFORE connect to set voice_sdk_id'
          );
          // Extract the actual push notification metadata that the client expects
          const actualPayload = this._extractPushPayload(pendingPushPayload);
          try {
            void this._callReportV2?.noteProcessingStarted(actualPayload);
            void this._callReportV2?.noteAttachmentStarted(actualPayload);
            this._telnyxClient.processVoIPNotification(actualPayload);
            void this._callReportV2?.noteProcessingResult(actualPayload, 'accepted');
          } catch (processError) {
            void this._callReportV2?.noteProcessingResult(
              actualPayload,
              'rejected',
              String(processError)
            );
            throw processError;
          }
          debugLog(
            'SessionManager: RELEASE DEBUG - Successfully processed pending push notification before connect'
          );
        } else {
          console.warn(
            'SessionManager: processVoIPNotification method not available on new client'
          );
        }
        // Clear the pending payload
        this._pendingPushPayload = null;
      }
      this._setupClientListeners(client);
      // Set up CallStateController listeners immediately after client creation
      // This ensures they're ready before any incoming call events are emitted
      console.log(
        '🔧 SessionManager: Setting up CallStateController listeners before connection...'
      );
      console.log('🔧 SessionManager: _onClientReady callback exists:', !!this._onClientReady);
      if (this._onClientReady) {
        console.log('🔧 SessionManager: Calling _onClientReady callback now...');
        this._onClientReady();
        console.log('🔧 SessionManager: _onClientReady callback completed');
      } else {
        console.log('🔧 SessionManager: No _onClientReady callback found');
      }
      this._throwIfConnectCanceled(connectionGeneration);
      // Connect to the platform AFTER processing push notification
      debugLog(
        'SessionManager: RELEASE DEBUG - About to call connect() after processing push notification'
      );
      await client.connect();
      if (this._isConnectCanceled(connectionGeneration)) {
        await this._disconnectAndForgetClient(client, 'Error during dispose disconnect:');
        canceledConnectCleanupCompleted = true;
        throw this._createConnectCanceledError();
      }
      // Notify that client is ready for event listeners
      console.log('🔧 SessionManager: Client connected successfully');
    } catch (error) {
      if (this._isConnectCanceled(connectionGeneration)) {
        if (client && !canceledConnectCleanupCompleted) {
          await this._disconnectAndForgetClient(client, 'Error during dispose disconnect:');
        }
        throw this._createConnectCanceledError();
      }
      console.error('Connection failed:', error);
      void this._callReportV2?.noteAttachmentFailed(String(error));
      if (client) {
        try {
          await this._disconnectAndForgetClient(client, 'Error during failed connect cleanup:');
        } catch (cleanupError) {
          console.error('Error during failed connect cleanup:', cleanupError);
        }
      }
      this._connectionState.next(connection_state_1.TelnyxConnectionState.ERROR);
      throw error;
    }
  }
  /**
   * Set up event listeners for the Telnyx client
   */
  _setupClientListeners(client) {
    if (!client) {
      return;
    }
    client.on('telnyx.client.ready', () => {
      if (this._isTeardownActive() || this._telnyxClient !== client) {
        return;
      }
      console.log('Telnyx client ready');
      this._connectionState.next(connection_state_1.TelnyxConnectionState.CONNECTED);
      // Ensure CallStateController listeners are set up when client becomes ready
      // This handles both initial connection and automatic reconnection
      console.log(
        '🔧 SessionManager: Client ready event - reinitializing CallStateController listeners'
      );
      if (this._onClientReady) {
        console.log(
          '🔧 SessionManager: Calling _onClientReady callback from client ready event...'
        );
        this._onClientReady();
        console.log('🔧 SessionManager: _onClientReady callback completed from client ready event');
      } else {
        console.log('🔧 SessionManager: No _onClientReady callback found in client ready event');
      }
    });
    client.on('telnyx.client.error', (error) => {
      if (this._isTeardownActive() || this._telnyxClient !== client) {
        return;
      }
      console.error('Telnyx client error:', error);
      this._connectionState.next(connection_state_1.TelnyxConnectionState.ERROR);
    });
    // Note: Socket-level events are not exposed in the current SDK
    // We'll rely on the client-level events for now
  }
  /**
   * Extract the actual payload metadata from wrapped push notification payload
   */
  _extractPushPayload(payload) {
    // The payload might be wrapped, so we need to extract the core metadata
    let actualPayload = payload;
    if (payload.metadata && typeof payload.metadata === 'object') {
      // If there's a metadata wrapper, use that but preserve wrapper-level flags
      actualPayload = payload.metadata;
      // Preserve important flags from the wrapper level
      if (payload.from_notification !== undefined) {
        actualPayload.from_notification = payload.from_notification;
      }
      if (payload.action !== undefined) {
        actualPayload.action = payload.action;
      }
      debugLog(
        'SessionManager: RELEASE DEBUG - Using metadata portion of payload with preserved flags:',
        JSON.stringify(actualPayload)
      );
    } else if (payload.action === 'incoming_call' && payload.metadata) {
      // Handle the case where metadata is a string that needs parsing
      try {
        const parsedMetadata =
          typeof payload.metadata === 'string' ? JSON.parse(payload.metadata) : payload.metadata;
        actualPayload = parsedMetadata;
        // Preserve important flags from the wrapper level
        if (payload.from_notification !== undefined) {
          actualPayload.from_notification = payload.from_notification;
        }
        if (payload.action !== undefined) {
          actualPayload.action = payload.action;
        }
        debugLog(
          'SessionManager: RELEASE DEBUG - Using parsed metadata with preserved flags:',
          JSON.stringify(actualPayload)
        );
      } catch (error) {
        console.warn('SessionManager: Failed to parse metadata:', error);
      }
    }
    return actualPayload;
  }
  /**
   * Generate a unique session ID
   */
  _generateSessionId() {
    return `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }
  _assertCanStartConnection() {
    if (this._isTeardownActive()) {
      throw new Error('SessionManager has been disposed');
    }
  }
  _isTeardownActive() {
    return this._disposed || this._disposing;
  }
  _isConnectCanceled(connectionGeneration) {
    return this._isTeardownActive() || this._connectionGeneration !== connectionGeneration;
  }
  _throwIfConnectCanceled(connectionGeneration) {
    if (this._isConnectCanceled(connectionGeneration)) {
      throw this._createConnectCanceledError();
    }
  }
  _createConnectCanceledError() {
    return new Error(
      this._isTeardownActive()
        ? 'SessionManager has been disposed'
        : 'SessionManager connection has been canceled'
    );
  }
  async _disconnectClient(client, errorMessage) {
    try {
      await client.disconnect();
    } catch (error) {
      console.error(errorMessage, error);
      throw error;
    }
  }
  async _disconnectAndForgetClient(client, errorMessage) {
    await this._disconnectClient(client, errorMessage);
    if (this._telnyxClient === client) {
      this._telnyxClient = undefined;
    }
  }
}
exports.SessionManager = SessionManager;
