import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Alert, AppState, AppStateStatus, Platform } from 'react-native';
import { TelnyxVoipClient, createBackgroundTelnyxVoipClient } from './telnyx-voip-client';
import { TelnyxConnectionState } from './models/connection-state';
import { Call } from './models/call';
import { TelnyxCallState } from './models/call-state';
import { TelnyxVoiceProvider } from './context/TelnyxVoiceContext';
import { ensureMicrophonePermission } from './internal/mic-permission';
import {
  DROPPED_CALL_RECHECK_MARGIN_MS,
  getReattachWindowRemainingMs,
} from './internal/calls/dropped-call-recovery';

let sharedBackgroundClient: TelnyxVoipClient | null = null;
let sharedBackgroundDisposePromise: Promise<void> | null = null;

/** Native push flows expire after 10 minutes; the decline report follows them. */
const PENDING_CALL_ACTION_MAX_AGE_MS = 10 * 60 * 1000;

const disposeSharedBackgroundClient = async (
  log: (message: string, ...args: any[]) => void,
  expectedClient?: TelnyxVoipClient
): Promise<void> => {
  if (sharedBackgroundDisposePromise) {
    await sharedBackgroundDisposePromise;
  }

  const backgroundClient = expectedClient ?? sharedBackgroundClient;
  if (!backgroundClient || (expectedClient && sharedBackgroundClient !== expectedClient)) {
    return;
  }

  sharedBackgroundClient = null;
  log('Disposing background client instance');

  sharedBackgroundDisposePromise = backgroundClient
    .dispose()
    .catch((e) => {
      log('Error disposing background client instance:', e);
    })
    .finally(() => {
      sharedBackgroundDisposePromise = null;
    });

  await sharedBackgroundDisposePromise;
};

/**
 * Configuration options for TelnyxVoiceApp
 */
export interface TelnyxVoiceAppOptions {
  /** The TelnyxVoipClient instance to manage */
  voipClient: TelnyxVoipClient;

  /** Optional callback when push notification processing starts */
  onPushNotificationProcessingStarted?: () => void;

  /** Optional callback when push notification processing completes */
  onPushNotificationProcessingCompleted?: () => void;

  /** Optional callback for additional background/foreground handling */
  onAppStateChanged?: (state: AppStateStatus) => void;

  /** Whether to enable automatic login/reconnection (default: true) */
  enableAutoReconnect?: boolean;

  /** Whether to skip web platform for background detection (default: true) */
  skipWebBackgroundDetection?: boolean;

  /** Enable debug logging */
  debug?: boolean;
}

/**
 * Props for the TelnyxVoiceApp component
 */
export interface TelnyxVoiceAppProps extends TelnyxVoiceAppOptions {
  /** The child components to render */
  children: React.ReactNode;
}

/**
 * Interface for the TelnyxVoiceApp component with static methods
 */
export interface TelnyxVoiceAppComponent extends React.FC<TelnyxVoiceAppProps> {
  initializeAndCreate: (options: {
    voipClient: TelnyxVoipClient;
    children: React.ReactNode;
    backgroundMessageHandler?: (message: any) => Promise<void>;
    onPushNotificationProcessingStarted?: () => void;
    onPushNotificationProcessingCompleted?: () => void;
    onAppStateChanged?: (state: AppStateStatus) => void;
    enableAutoReconnect?: boolean;
    skipWebBackgroundDetection?: boolean;
    debug?: boolean;
  }) => Promise<React.ComponentType>;

  handleBackgroundPush: (message: any) => Promise<void>;
}

/**
 * A comprehensive wrapper component that handles all Telnyx SDK lifecycle management.
 *
 * This component automatically handles:
 * - Push notification initialization from terminated state
 * - Background/foreground lifecycle detection and auto-reconnection
 * - Login state management with automatic reconnection
 * - CallKit integration preparation
 *
 * Simply wrap your main app component with this to get full Telnyx functionality:
 * ```tsx
 * <TelnyxVoiceApp voipClient={myVoipClient}>
 *   <MyApp />
 * </TelnyxVoiceApp>
 * ```
 */
const TelnyxVoiceAppComponent: React.FC<TelnyxVoiceAppProps> = ({
  voipClient,
  children,
  onPushNotificationProcessingStarted,
  onPushNotificationProcessingCompleted,
  onAppStateChanged,
  enableAutoReconnect = true,
  skipWebBackgroundDetection = true,
  debug = false,
}) => {
  // State management
  const [processingPushOnLaunch, setProcessingPushOnLaunch] = useState(false);
  const [isHandlingForegroundCall, setIsHandlingForegroundCall] = useState(false);
  const [currentConnectionState, setCurrentConnectionState] = useState<TelnyxConnectionState>(
    voipClient.currentConnectionState
  );

  // Refs that mirror mutable state for use inside long-lived effects and
  // callbacks. Reading these flags through refs (instead of the state
  // variables) keeps the setup effect's dependency array stable so
  // connection/call subscriptions are not torn down and recreated every
  // time the flags change — fixing the subscription gap described in
  // VSDK-344.
  const isHandlingForegroundCallRef = useRef(false);
  const processingPushOnLaunchRef = useRef(false);

  // Refs for tracking state
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const backgroundDetectorIgnore = useRef(false);

  // A background or resume decision deferred because the SDK may still reattach a dropped
  // call is re-checked when the reattach window closes. AppState handlers run only on
  // transitions, so without this a failed reattach would leave the socket open in the
  // background, or the app disconnected in the foreground, until the next transition.
  const reattachRecheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleAppBackgroundedRef = useRef<() => Promise<void>>(async () => {});
  const reconnectIfNeededRef = useRef<() => Promise<void>>(async () => {});

  const log = useCallback(
    (message: string, ...args: any[]) => {
      if (debug) {
        console.log(`[TelnyxVoiceApp] ${message}`, ...args);
      }
    },
    [debug]
  );

  const cancelReattachRecheck = useCallback(() => {
    if (reattachRecheckTimerRef.current) {
      clearTimeout(reattachRecheckTimerRef.current);
      reattachRecheckTimerRef.current = null;
    }
  }, []);

  const scheduleReattachRecheck = useCallback(
    (delayMs: number, kind: 'background' | 'resume') => {
      cancelReattachRecheck();
      reattachRecheckTimerRef.current = setTimeout(() => {
        reattachRecheckTimerRef.current = null;
        const isActive = appStateRef.current === 'active';
        if (kind === 'background' && !isActive) {
          log('Reattach window closed while in background - re-checking disconnection');
          void handleAppBackgroundedRef.current();
        } else if (kind === 'resume' && isActive) {
          log('Reattach window closed while in foreground - re-checking reconnection');
          void reconnectIfNeededRef.current();
        }
      }, delayMs + DROPPED_CALL_RECHECK_MARGIN_MS);
    },
    [cancelReattachRecheck, log]
  );

  // Handle app state changes
  const handleAppStateChange = useCallback(
    async (nextAppState: AppStateStatus) => {
      const previousAppState = appStateRef.current;
      appStateRef.current = nextAppState;

      // Moving into or out of the foreground re-evaluates from scratch, so a pending re-check is
      // stale. inactive -> background keeps it: iOS passes through inactive on the way out.
      if ((nextAppState === 'active') !== (previousAppState === 'active')) {
        cancelReattachRecheck();
      }

      log(`App state changed from ${previousAppState} to ${nextAppState}`);
      log(`Background detector ignore flag: ${backgroundDetectorIgnore.current}`);
      log(`Handling foreground call: ${isHandlingForegroundCallRef.current}`);

      // Call optional user callback first
      onAppStateChanged?.(nextAppState);

      // Only handle background disconnection when actually transitioning from active to background
      // Don't disconnect on background-to-background transitions (e.g., during CallKit operations)
      if (
        (nextAppState === 'background' || nextAppState === 'inactive') &&
        previousAppState === 'active'
      ) {
        log(
          `App transitioned from ${previousAppState} to ${nextAppState} - handling backgrounding`
        );
        await handleAppBackgrounded();
      } else if (nextAppState === 'background' || nextAppState === 'inactive') {
        log(
          `App state is ${nextAppState} but was already ${previousAppState} - skipping background handling`
        );
      }

      // Always check for push notifications when app becomes active (regardless of auto-reconnect setting)
      if (nextAppState === 'active' && previousAppState !== 'active') {
        log('App became active - checking for push notifications');
        await checkForInitialPushNotification(true); // Pass true for fromAppResume
      }

      // Only handle auto-reconnection if auto-reconnect is enabled
      if (enableAutoReconnect && nextAppState === 'active' && previousAppState !== 'active') {
        await handleAppResumed();
      }
    },
    [enableAutoReconnect, onAppStateChanged, cancelReattachRecheck, log]
  );

  // Handle app going to background - disconnect like the old implementation
  const handleAppBackgrounded = useCallback(async () => {
    // Check if we should ignore background detection (e.g., during active calls)
    if (backgroundDetectorIgnore.current || isHandlingForegroundCallRef.current) {
      log(
        'Background detector ignore flag set or handling foreground call - skipping disconnection'
      );
      return;
    }

    // An outgoing call still being created (getUserMedia's Android microphone
    // prompt pauses the activity) is not the app going to the background: a
    // logout here would drop the socket under the call (OVN-RNP-1 mic-allow/E5).
    if (voipClient.isStartingCall) {
      log('Outgoing call being created (permission prompt) - skipping background disconnection');
      return;
    }

    // Check if there are any active calls that should prevent disconnection
    const activeCalls = voipClient.currentCalls;
    const hasOngoingCall =
      activeCalls.length > 0 &&
      activeCalls.some(
        (call) =>
          call.currentState === 'ACTIVE' ||
          call.currentState === 'HELD' ||
          call.currentState === 'RINGING' ||
          call.currentState === 'CONNECTING'
      );
    const reattachWindowRemainingMs = getReattachWindowRemainingMs(
      activeCalls,
      voipClient.currentConnectionState
    );
    const hasReattachingCall = reattachWindowRemainingMs !== null;

    // Also check if there's an incoming call from push notification being processed
    let isCallFromPush = false;
    if (Platform.OS === 'ios') {
      try {
        const { callKitCoordinator } = require('./callkit/callkit-coordinator');
        isCallFromPush = callKitCoordinator.getIsCallFromPush();
      } catch (e) {
        log('Error checking isCallFromPush:', e);
      }
    }

    if (hasOngoingCall || hasReattachingCall || isCallFromPush) {
      log(
        'Active calls, recoverable dropped call, or push call detected - skipping background disconnection',
        {
          callCount: activeCalls.length,
          hasOngoingCall,
          hasReattachingCall,
          isCallFromPush,
          callStates: activeCalls.map((call) => ({
            callId: call.callId,
            currentState: call.currentState,
            destination: call.destination,
          })),
        }
      );
      if (!hasOngoingCall && !isCallFromPush && hasReattachingCall) {
        scheduleReattachRecheck(reattachWindowRemainingMs, 'background');
      }
      return;
    }

    log('App backgrounded - disconnecting (matching old BackgroundDetector behavior)');

    try {
      // Always disconnect when backgrounded (matches old implementation)
      await voipClient.logout();
      log('Successfully disconnected on background');
    } catch (e) {
      log('Error disconnecting on background:', e);
    }
  }, [voipClient, scheduleReattachRecheck, log]);
  handleAppBackgroundedRef.current = handleAppBackgrounded;

  // Handle app resuming from background
  const handleAppResumed = useCallback(async () => {
    log('App resumed - checking reconnection needs');

    // IMPORTANT: Check for push notifications first when resuming from background
    // This handles the case where the user accepted a call while the app was backgrounded
    await checkForInitialPushNotification(true); // Pass true for fromAppResume

    await reconnectIfNeededRef.current();
  }, [voipClient, log]);

  // Reconnect after a resume unless something else owns the connection
  const reconnectIfNeeded = useCallback(async () => {
    // If we're ignoring (e.g., from push call) or handling foreground call, don't auto-reconnect
    if (backgroundDetectorIgnore.current || isHandlingForegroundCallRef.current) {
      log(
        'Background detector ignore flag set or handling foreground call - skipping reconnection'
      );
      return;
    }

    // iOS-specific: If push notification handling just initiated a connection,
    // skip auto-reconnection to prevent double login
    if (Platform.OS === 'ios') {
      // Check if connection state changed after push processing
      const connectionStateAfterPush = voipClient.currentConnectionState;
      if (
        connectionStateAfterPush === TelnyxConnectionState.CONNECTING ||
        connectionStateAfterPush === TelnyxConnectionState.CONNECTED
      ) {
        log(
          `iOS: Push handling initiated connection (${connectionStateAfterPush}), skipping auto-reconnection`
        );
        return;
      }
    }

    // Check current connection state and reconnect if needed
    const currentState = voipClient.currentConnectionState;
    log(`Current connection state: ${currentState}`);

    // A dropped call still inside its reattach window is owned by the SDK's
    // reconnect flow. Logging in again would rebuild the client and discard
    // the call the SDK is trying to reattach.
    // The SDK's attempt can fail silently inside the window, so re-check when it closes.
    const reattachWindowRemainingMs = getReattachWindowRemainingMs(
      voipClient.currentCalls,
      currentState
    );
    if (reattachWindowRemainingMs !== null) {
      log('Dropped call is still recoverable - deferring auto-reconnection');
      scheduleReattachRecheck(reattachWindowRemainingMs, 'resume');
      return;
    }

    // If we're not connected and have stored credentials, attempt reconnection
    if (currentState !== TelnyxConnectionState.CONNECTED) {
      await attemptAutoReconnection();
    }
  }, [voipClient, scheduleReattachRecheck, log]);
  reconnectIfNeededRef.current = reconnectIfNeeded;

  // Attempt to reconnect using stored credentials
  const attemptAutoReconnection = useCallback(async () => {
    try {
      log('Attempting auto-reconnection...');

      // Try to get stored config and reconnect
      const success = await voipClient.loginFromStoredConfig();
      log(`Auto-reconnection ${success ? 'successful' : 'failed'}`);

      // If auto-reconnection fails, redirect to login screen
      if (!success) {
        log('Auto-reconnection failed - redirecting to login screen');
      }
    } catch (e) {
      log('Auto-reconnection error:', e);
      // On error, also redirect to login
      log('Auto-reconnection error - redirecting to login screen');
    }
  }, [voipClient, log]);

  // Retrieve pending push data from the Android native bridge
  const getAndroidPushData = async (): Promise<{
    pushData: Record<string, any> | null;
    earlyReturn: boolean;
  }> => {
    try {
      const { NativeModules } = require('react-native');
      const VoicePnBridge = NativeModules.VoicePnBridge;

      if (!VoicePnBridge) {
        log('VoicePnBridge not available on Android');
        return { pushData: null, earlyReturn: false };
      }

      log('Checking for pending push actions via VoicePnBridge');

      // Check for pending call actions (notification button taps like hangup/answer)
      const pendingCallAction = await VoicePnBridge.getPendingCallAction();
      log('Raw pending call action response:', pendingCallAction);

      if (pendingCallAction?.action === 'hangup' && pendingCallAction.callId) {
        log('Processing hangup action from notification for call:', pendingCallAction.callId);

        const activeCall = voipClient.currentActiveCall;
        if (activeCall && activeCall.callId === pendingCallAction.callId) {
          log('Hanging up active call from notification action');
          try {
            await activeCall.hangup();
            log('Call hung up successfully from notification action');
          } catch (error) {
            log('Error hanging up call from notification action:', error);
          }
        } else {
          log('No matching active call found for hangup action');
        }

        await VoicePnBridge.clearPendingCallAction();
        return { pushData: null, earlyReturn: true };
      }

      // Call Report V2: a Decline tapped on the Android notification resolves
      // the call natively — the push-lease design clears the retained push flow
      // before JS runs, so no JS call exists to carry the record. When no live
      // call matches the action, the declined push call closes here, under the
      // call id the notification action carried, within the native push-flow
      // retention window (10 minutes) so an abandoned action is never
      // resurrected as a report. A live call (the immediate event already hung
      // it up) keeps its own real records instead.
      if (pendingCallAction?.action === 'reject' && pendingCallAction.callId) {
        const liveCall = voipClient.currentCalls.find(
          (call) => call.callId === pendingCallAction.callId
        );
        const actionAgeMs = pendingCallAction.timestamp
          ? Date.now() - pendingCallAction.timestamp
          : 0;
        if (!liveCall && actionAgeMs <= PENDING_CALL_ACTION_MAX_AGE_MS) {
          log('Reporting declined push call from notification action:', pendingCallAction.callId);
          void voipClient.callReportV2.noteDeclinedPushCall(pendingCallAction.callId);
        }
        await VoicePnBridge.clearPendingCallAction();
      }

      // Check for regular push notification data
      const pendingAction = await VoicePnBridge.getPendingPushAction();
      log('Raw pending action response:', pendingAction);

      if (pendingAction?.action != null && pendingAction?.metadata != null) {
        log('Found pending push action:', pendingAction);

        // Call Report V2: an explicitly observed notification action on the
        // Android notification surface. The SDK-boundary request is reported
        // by the voice SDK when it fulfills the answer/decline.
        const notificationAction =
          pendingAction.action === 'answer'
            ? 'answer'
            : pendingAction.action === 'reject'
              ? 'decline'
              : undefined;
        const actionMetadata = parseMetadataTelemetry(pendingAction.metadata);
        if (notificationAction && actionMetadata?.call_id) {
          voipClient.callReportV2
            ?.noteCallNotification({
              stage: 'action',
              observationSource: 'notification_api',
              surface: 'android_notification',
              uiOwner: 'telnyx_common',
              action: notificationAction,
              callId: String(actionMetadata.call_id),
            })
            .catch(() => undefined);
        }

        // Call Report V2: the stored delivery record carries the genuine FCM
        // callback time and correlation id for this push delivery.
        const telemetry = parseTelemetryRecord(pendingAction.telemetry);
        if (telemetry) {
          voipClient.callReportV2
            ?.noteDelivered({
              metadata: parseMetadataTelemetry(pendingAction.metadata, telemetry.call_id),
              source: 'fcm_callback',
              provider: 'fcm',
              channel: telemetry.channel || 'fcm_data',
              callbackEpochMs: telemetry.callback_at_ms,
              pushId: telemetry.push_id,
              messageKind: telemetry.message_kind,
            })
            .catch(() => undefined);
        }

        // Android requires RECORD_AUDIO before getUserMedia; a notification
        // answer flows through the SDK without app UI, so the permission is
        // ensured here. When denied, decline the call gracefully instead of
        // auto-answering into a failing call.
        if (pendingAction.action === 'answer') {
          const micGranted = await ensureMicrophonePermission();
          if (!micGranted) {
            log('Microphone permission denied - declining push call instead of answering');
            void voipClient.callReportV2?.noteMicrophoneDenied().catch(() => undefined);
            Alert.alert(
              'Microphone Required',
              'Telnyx needs microphone access to answer calls. Allow the permission and try again.'
            );
            pendingAction.action = 'reject';
          }
        }

        let metadata = pendingAction.metadata;
        try {
          metadata = JSON.parse(metadata);
          log('Parsed metadata as JSON:', metadata);
        } catch (e) {
          log('JSON parse failed, trying Android key-value format');
        }

        await VoicePnBridge.clearPendingPushAction();
        log('Cleared pending push action after retrieval');

        return {
          pushData: { action: pendingAction.action, metadata, from_notification: true },
          earlyReturn: false,
        };
      }

      log('No pending push actions found');
      return { pushData: null, earlyReturn: false };
    } catch (bridgeError) {
      log('Error accessing VoicePnBridge on Android:', bridgeError);
      return { pushData: null, earlyReturn: false };
    }
  };

  // Retrieve pending push data from the iOS native bridge
  const getIOSPushData = async (): Promise<Record<string, any> | null> => {
    try {
      const { NativeModules } = require('react-native');
      const VoicePnBridge = NativeModules.VoicePnBridge;

      if (!VoicePnBridge) {
        log('VoicePnBridge not available on iOS');
        return null;
      }

      log('Checking for pending VoIP push data via iOS VoicePnBridge');

      const pendingVoipPushJson = await VoicePnBridge.getPendingVoipPush();
      log('Raw pending VoIP push response:', pendingVoipPushJson);

      if (!pendingVoipPushJson) {
        log('No pending VoIP push data found');
        return null;
      }

      try {
        const pendingVoipPush = JSON.parse(pendingVoipPushJson);
        const voipPayload = pendingVoipPush?.payload;

        if (!voipPayload?.metadata) {
          log('Invalid VoIP push data structure');
          return null;
        }

        log('Found pending VoIP push data:', voipPayload);

        // Call Report V2: the stored record carries the genuine PushKit callback
        // time and correlation id; a cold start reports the delivery exactly once.
        const telemetry = parseTelemetryRecord(pendingVoipPush?.telnyx_telemetry);
        if (telemetry) {
          voipClient.callReportV2
            ?.noteDelivered({
              metadata: voipPayload.metadata,
              source: 'os_callback',
              provider: 'apns',
              channel: telemetry.channel || 'apns_voip',
              callbackEpochMs: telemetry.callback_at_ms,
              pushId: telemetry.push_id,
              messageKind: telemetry.message_kind,
            })
            .catch(() => undefined);
        }

        // Do NOT clear push data here. Let it persist until the answer/end action
        // is fulfilled in the CallKit coordinator. This prevents a race condition in
        // Expo apps where the RN bridge mounts immediately on push notification —
        // the push data would be consumed and cleared before the user answers,
        // leaving the coordinator with nothing to work with.
        // For non-Expo apps (RN mounts after answer), the coordinator's
        // handlePushNotificationAnswer/Reject clears the data before
        // checkForInitialPushNotification ever runs, so no loop occurs.

        return { action: 'incoming_call', metadata: voipPayload.metadata, from_notification: true };
      } catch (parseError) {
        log('Error parsing VoIP push JSON:', parseError);
        return null;
      }
    } catch (bridgeError) {
      log('Error accessing VoicePnBridge on iOS:', bridgeError);
      return null;
    }
  };

  // Check for initial push notification action when app launches
  const checkForInitialPushNotification = useCallback(
    async (fromAppResume: boolean = false) => {
      log(`checkForInitialPushNotification called${fromAppResume ? ' (from app resume)' : ''}`);

      if (processingPushOnLaunchRef.current && !fromAppResume) {
        log('Already processing push, returning early');
        return;
      }

      if (!fromAppResume) {
        setProcessingPushOnLaunch(true);
        processingPushOnLaunchRef.current = true;
      }
      onPushNotificationProcessingStarted?.();

      try {
        // Retrieve pending push data from the native layer
        let pushData: Record<string, any> | null = null;

        if (Platform.OS === 'android') {
          const result = await getAndroidPushData();
          if (result.earlyReturn) return;
          pushData = result.pushData;
        } else if (Platform.OS === 'ios') {
          pushData = await getIOSPushData();
        } else {
          log('Push data check skipped - unsupported platform');
        }

        if (!pushData) {
          log('No initial push data found');
          return;
        }

        log('Processing initial push notification...');

        // Prevent duplicate processing if already connected or connecting.
        // Since push data is no longer cleared on read, this guard prevents
        // re-processing when checkForInitialPushNotification fires again on app resume.
        const isConnectedOrConnecting =
          voipClient.currentConnectionState === TelnyxConnectionState.CONNECTED ||
          voipClient.currentConnectionState === TelnyxConnectionState.CONNECTING;
        const isActiveIOSCallWaitingPush =
          Platform.OS === 'ios' &&
          voipClient.currentConnectionState === TelnyxConnectionState.CONNECTED &&
          voipClient.currentCalls.some(
            (call) =>
              call.currentState === TelnyxCallState.ACTIVE ||
              call.currentState === TelnyxCallState.HELD
          );

        if (isConnectedOrConnecting && !isActiveIOSCallWaitingPush) {
          log(
            `SKIPPING - Already ${voipClient.currentConnectionState}, preventing duplicate processing`
          );
          return;
        }

        // Set flags to prevent auto-reconnection during push call
        setIsHandlingForegroundCall(true);
        isHandlingForegroundCallRef.current = true;
        backgroundDetectorIgnore.current = true;
        log(`Background detector ignore set to: true at ${new Date().toISOString()}`);
        log(`Foreground call handling flag set to: true at ${new Date().toISOString()}`);

        await disposeBackgroundClient();

        // On iOS, coordinate with CallKit using the call_id from push metadata
        if (Platform.OS === 'ios') {
          const callId = pushData.metadata?.call_id;
          if (callId) {
            const { callKitCoordinator } = require('./callkit/callkit-coordinator');
            log('Notifying CallKit coordinator about push notification:', callId);
            const processed = await callKitCoordinator.handleCallKitPushReceived(callId, {
              callData: { source: 'push_notification' },
              pushData: pushData,
            });
            if (!processed) {
              // The push was filtered, rejected, or otherwise ignored by
              // CallKit. Reset the foreground-push lifecycle flags so the
              // app does not stay in a state that skips background
              // disconnect/reconnect handling.
              log('CallKit push was not processed - resetting foreground flags');
              setIsHandlingForegroundCall(false);
              isHandlingForegroundCallRef.current = false;
              backgroundDetectorIgnore.current = false;
            }
          } else {
            log('No call_id found in push data, falling back to direct handling');
            await voipClient.handlePushNotification(pushData);
          }
        } else {
          await voipClient.handlePushNotification(pushData);
        }

        log('Initial push notification processed');
      } catch (e) {
        log('Error processing initial push notification:', e);
        setIsHandlingForegroundCall(false);
        isHandlingForegroundCallRef.current = false;
      } finally {
        setProcessingPushOnLaunch(false);
        processingPushOnLaunchRef.current = false;
        onPushNotificationProcessingCompleted?.();
      }
    },
    [voipClient, onPushNotificationProcessingStarted, onPushNotificationProcessingCompleted, log]
  );

  // Dispose background client instance when no longer needed
  const disposeBackgroundClient = useCallback(async (): Promise<void> => {
    await disposeSharedBackgroundClient(log);
  }, [log]);

  // Create background client for push notification handling
  const createBackgroundClient = useCallback((): TelnyxVoipClient => {
    log('Creating background client instance');

    const backgroundClient = createBackgroundTelnyxVoipClient({
      debug,
    });

    return backgroundClient;
  }, [debug, log]);

  // Auto-wire the voipClient on the CallKit coordinator so consumers don't
  // have to call setVoipClient() manually at the right level.
  useEffect(() => {
    if (Platform.OS === 'ios') {
      try {
        const { callKitCoordinator } = require('./callkit/callkit-coordinator');
        callKitCoordinator.setVoipClient(voipClient);
        log('Auto-wired voipClient on CallKit coordinator');
      } catch (e) {
        log('Error auto-wiring voipClient on CallKit coordinator:', e);
      }
    }
  }, [voipClient, log]);

  // Setup effect
  useEffect(() => {
    // Listen to connection state changes
    const connectionStateSubscription = voipClient.connectionState$.subscribe((state) => {
      setCurrentConnectionState(state);

      // An explicit disconnect or a new login ends any recovery we were waiting on.
      if (state === TelnyxConnectionState.DISCONNECTED) {
        cancelReattachRecheck();
      }

      // Just log connection changes, let the app handle navigation
      log(`Connection state changed to: ${state}`);
    });

    // Listen to call changes to reset flags when no active calls
    const callsSubscription = voipClient.calls$.subscribe((calls) => {
      // Check if we should reset flags - only reset if:
      // 1. No active WebRTC calls AND
      // 2. No CallKit operations in progress (to prevent disconnection during CallKit answer flow)
      const hasActiveWebRTCCalls = calls.length > 0;
      let hasCallKitProcessing = false;

      // Check CallKit processing calls only on iOS
      if (Platform.OS === 'ios') {
        try {
          const { callKitCoordinator } = require('./callkit/callkit-coordinator');
          hasCallKitProcessing = callKitCoordinator.hasProcessingCalls();
          log(`CallKit processing check: hasProcessingCalls=${hasCallKitProcessing}`);
        } catch (e) {
          log('Error checking CallKit processing calls:', e);
        }
      }

      log(
        `Flag reset check: WebRTC calls=${calls.length}, CallKit processing=${hasCallKitProcessing}, isHandlingForegroundCall=${isHandlingForegroundCallRef.current}, backgroundDetectorIgnore=${backgroundDetectorIgnore.current}`
      );

      if (
        !hasActiveWebRTCCalls &&
        !hasCallKitProcessing &&
        (isHandlingForegroundCallRef.current || backgroundDetectorIgnore.current)
      ) {
        log(
          `No active calls and no CallKit processing - resetting ignore flags at ${new Date().toISOString()}`
        );
        setIsHandlingForegroundCall(false);
        isHandlingForegroundCallRef.current = false;
        backgroundDetectorIgnore.current = false;
      } else if (!hasActiveWebRTCCalls && hasCallKitProcessing) {
        log(
          `No WebRTC calls but CallKit operations in progress - keeping ignore flags active at ${new Date().toISOString()}`
        );
      } else if (hasActiveWebRTCCalls) {
        log(`WebRTC calls active - keeping ignore flags active at ${new Date().toISOString()}`);
      }

      // Also reset processingPushOnLaunch if no calls are active
      // This ensures the flag doesn't get stuck after call ends
      if (calls.length === 0 && processingPushOnLaunchRef.current) {
        log('No active calls - resetting processing push flag');
        setProcessingPushOnLaunch(false);
        processingPushOnLaunchRef.current = false;
      }
    });

    // Listen for immediate call action events from notification buttons (Android only)
    let callActionSubscription: any = null;
    if (Platform.OS === 'android') {
      try {
        const { VoicePnBridge } = require('./internal/voice-pn-bridge');
        callActionSubscription = VoicePnBridge.addCallActionListener((event) => {
          log(`Received immediate call action: ${event.action} for callId: ${event.callId}`);

          // Handle immediate call actions (mainly for ending active calls from notification)
          if (
            event.action === 'hangup' ||
            event.action === 'endCall' ||
            event.action === 'reject'
          ) {
            log(`Processing immediate end call action for callId: ${event.callId}`);

            // Find the call by ID and end it
            const targetCall = voipClient.currentCalls.find((call) => call.callId === event.callId);
            if (targetCall) {
              log(`Found active call ${event.callId}, ending it immediately`);
              targetCall.hangup().catch((error) => {
                log(`Error ending call ${event.callId}:`, error);
              });
              // The live call fulfilled a Decline itself; the stored action must
              // not be re-read later as a declined push call. Hangup/endCall
              // keep main's stored-action handling untouched.
              if (event.action === 'reject') {
                void VoicePnBridge.clearPendingCallAction().catch(() => undefined);
              }
            } else if (event.action === 'reject') {
              // Call Report V2: a Decline for a call the SDK never attached to
              // (the push flow was cleared natively before JS ran) closes here.
              log(`Reporting declined push call for callId: ${event.callId}`);
              void voipClient.callReportV2.noteDeclinedPushCall(event.callId);
            } else {
              log(`No active call found with ID ${event.callId}`);
            }
          }
        });

        log('Call action listener registered for immediate notification handling');
      } catch (e) {
        log('Error setting up call action listener (VoicePnBridge not available):', e);
      }
    }

    // Add app state listener if not skipping web background detection or not on web
    // AND if app state management is enabled in the client options
    let appStateSubscription: any = null;
    if (
      (!skipWebBackgroundDetection || Platform.OS !== 'web') &&
      voipClient.options.enableAppStateManagement
    ) {
      appStateSubscription = AppState.addEventListener('change', handleAppStateChange);
    }

    // Handle initial push notification if app was launched from terminated state
    // Only check if we're not already processing to prevent infinite loops
    const timeoutId = setTimeout(() => {
      if (!processingPushOnLaunchRef.current) {
        checkForInitialPushNotification();
      }
    }, 100);

    // Cleanup function
    return () => {
      connectionStateSubscription.unsubscribe();
      callsSubscription.unsubscribe();
      if (callActionSubscription) {
        try {
          const { VoicePnBridge } = require('./internal/voice-pn-bridge');
          VoicePnBridge.removeCallActionListener(callActionSubscription);
          log('Call action listener removed');
        } catch (e) {
          log('Error removing call action listener:', e);
        }
      }
      if (appStateSubscription) {
        appStateSubscription.remove();
      }
      clearTimeout(timeoutId);
      cancelReattachRecheck();
      // Clean up background client instance
      void disposeBackgroundClient();
    };
  }, [
    voipClient,
    handleAppStateChange,
    disposeBackgroundClient,
    skipWebBackgroundDetection,
    cancelReattachRecheck,
    log,
  ]);

  // Simply return the children wrapped in context provider - all lifecycle management is handled internally
  return <TelnyxVoiceProvider voipClient={voipClient}>{children}</TelnyxVoiceProvider>;
};

/**
 * Static factory method that handles all common SDK initialization boilerplate.
 *
 * This is the recommended way to initialize the Telnyx Voice SDK in your app.
 * It ensures that push notifications, background handlers, and other dependencies are
 * set up correctly before the app runs.
 *
 * This method:
 * - Initializes push notification handling
 * - Registers the background push notification handler
 * - Returns a fully configured TelnyxVoiceApp component to be used in your app
 *
 * ## Usage:
 * ```tsx
 * const App = TelnyxVoiceApp.initializeAndCreate({
 *   voipClient: myVoipClient,
 *   backgroundHandler: backgroundHandler,
 *   children: <MyApp />,
 * });
 * ```
 */
const initializeAndCreate = async (options: {
  /** The TelnyxVoipClient instance that will be managed by this component */
  voipClient: TelnyxVoipClient;

  /** The main component of your application */
  children: React.ReactNode;

  /** The function that will handle background push notifications */
  backgroundMessageHandler?: (message: any) => Promise<void>;

  /** Optional callback when push notification processing starts */
  onPushNotificationProcessingStarted?: () => void;

  /** Optional callback when push notification processing completes */
  onPushNotificationProcessingCompleted?: () => void;

  /** Optional callback for app state changes */
  onAppStateChanged?: (state: AppStateStatus) => void;

  /** Whether to enable automatic reconnection (default: true) */
  enableAutoReconnect?: boolean;

  /** Whether to skip web background detection (default: true) */
  skipWebBackgroundDetection?: boolean;

  /** Enable debug logging */
  debug?: boolean;
}): Promise<React.ComponentType> => {
  const {
    voipClient,
    children,
    backgroundMessageHandler,
    onPushNotificationProcessingStarted,
    onPushNotificationProcessingCompleted,
    onAppStateChanged,
    enableAutoReconnect = true,
    skipWebBackgroundDetection = true,
    debug = false,
  } = options;

  // Initialize push notification handling for Android
  if (Platform.OS === 'android') {
    // TODO: Initialize Firebase or other push notification service
    if (debug) {
      console.log('[TelnyxVoiceApp] Android push notification initialization needed');
    }
  }

  // Register background message handler if provided
  if (backgroundMessageHandler) {
    // TODO: Register the background message handler with the push notification service
    if (debug) {
      console.log('[TelnyxVoiceApp] Background message handler registration needed');
    }
  }

  if (debug) {
    console.log('[TelnyxVoiceApp] SDK initialization complete');
  }

  // Return a component that renders TelnyxVoiceApp with the provided options
  return () => (
    <TelnyxVoiceApp
      voipClient={voipClient}
      onPushNotificationProcessingStarted={onPushNotificationProcessingStarted}
      onPushNotificationProcessingCompleted={onPushNotificationProcessingCompleted}
      onAppStateChanged={onAppStateChanged}
      enableAutoReconnect={enableAutoReconnect}
      skipWebBackgroundDetection={skipWebBackgroundDetection}
      debug={debug}
    >
      {children}
    </TelnyxVoiceApp>
  );
};

/**
 * Handles background push notifications in the background isolate.
 * This should be called from your background message handler.
 */
const handleBackgroundPush = async (message: any): Promise<void> => {
  console.log('[TelnyxVoiceApp] Background push received:', message);
  let backgroundClient: TelnyxVoipClient | null = null;

  try {
    // TODO: Initialize push notification service in isolate if needed

    await disposeSharedBackgroundClient(console.log);

    // Use singleton pattern for background client to prevent multiple instances
    backgroundClient = createBackgroundTelnyxVoipClient({
      debug: false,
    });
    sharedBackgroundClient = backgroundClient;

    await backgroundClient.handlePushNotification(message);

    console.log('[TelnyxVoiceApp] Background push processed successfully');
  } catch (e) {
    console.log('[TelnyxVoiceApp] Error processing background push:', e);
  } finally {
    if (backgroundClient) {
      await disposeSharedBackgroundClient(console.log, backgroundClient);
    }
  }
};

// Create the component with static methods
export const TelnyxVoiceApp: TelnyxVoiceAppComponent = Object.assign(TelnyxVoiceAppComponent, {
  initializeAndCreate,
  handleBackgroundPush,
});

/** Parsed Call Report V2 push-delivery record, when the platform stored one. */
interface PendingPushTelemetryRecord {
  push_id?: string;
  message_kind?: string;
  provider?: string;
  channel?: string;
  callback_at_ms?: number;
  call_id?: string;
}

/**
 * Parses a stored telemetry record. Malformed or non-object input returns
 * undefined; the observation is skipped rather than guessed.
 */
function parseTelemetryRecord(
  raw: string | null | undefined
): PendingPushTelemetryRecord | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PendingPushTelemetryRecord;
    }
  } catch {
    // Stored telemetry is best-effort; the observation stays absent.
  }
  return undefined;
}

/** Builds a minimal metadata record when the stored push metadata is not JSON. */
function parseMetadataTelemetry(
  metadata: string | null | undefined,
  callId?: string
): Record<string, any> | null | undefined {
  if (metadata) {
    try {
      const parsed = JSON.parse(metadata);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Fall through to the call id record when one is known.
    }
  }
  return callId ? { call_id: callId } : undefined;
}

export default TelnyxVoiceApp;
