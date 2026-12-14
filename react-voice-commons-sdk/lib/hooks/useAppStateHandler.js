'use strict';
var __importDefault =
  (this && this.__importDefault) ||
  function (mod) {
    return mod && mod.__esModule ? mod : { default: mod };
  };
Object.defineProperty(exports, '__esModule', { value: true });
exports.useAppStateHandler = void 0;
const react_1 = require('react');
const react_native_1 = require('react-native');
const async_storage_1 = __importDefault(require('@react-native-async-storage/async-storage'));
const connection_state_1 = require('../models/connection-state');
const call_state_1 = require('../models/call-state');
const dropped_call_recovery_1 = require('../internal/calls/dropped-call-recovery');
// Stable, so the effect below is not torn down (cancelling its timer) on every render.
const noopLog = (..._args) => {};
/**
 * Hook to handle app state changes for VoIP behavior
 * When app goes to background without an active call, disconnect socket and redirect to login
 */
const useAppStateHandler = ({
  voipClient,
  disconnectOnBackground = true,
  navigateToLoginOnDisconnect = true,
  debug = false,
}) => {
  const appState = (0, react_1.useRef)(react_native_1.AppState.currentState);
  const reattachRecheckTimer = (0, react_1.useRef)(null);
  const log = debug ? console.log : noopLog;
  (0, react_1.useEffect)(() => {
    const cancelReattachRecheck = () => {
      if (reattachRecheckTimer.current) {
        clearTimeout(reattachRecheckTimer.current);
        reattachRecheckTimer.current = null;
      }
    };
    const handleBackgrounded = async () => {
      log('AppStateHandler: App went to background, checking for active calls...');
      const connectionState = voipClient.currentConnectionState;
      const shouldHandleBackgroundConnection =
        connectionState === connection_state_1.TelnyxConnectionState.CONNECTED ||
        connectionState === connection_state_1.TelnyxConnectionState.CONNECTING ||
        connectionState === connection_state_1.TelnyxConnectionState.RECONNECTING;
      if (!shouldHandleBackgroundConnection) {
        log('AppStateHandler: Not connected or connecting, skipping background handling');
        return;
      }
      // Check if there's an active call (including ringing calls)
      const activeCalls = voipClient.currentCalls;
      const hasActiveCall =
        activeCalls.length > 0 &&
        activeCalls.some(
          (call) =>
            call_state_1.CallStateHelpers.isActive(call.currentState) ||
            call.currentState === call_state_1.TelnyxCallState.RINGING
        );
      log('AppStateHandler: Active call check:', {
        callCount: activeCalls.length,
        hasActiveCall,
        callStates: activeCalls.map((call) => ({
          callId: call.callId,
          currentState: call.currentState,
          destination: call.destination,
          isIncoming: call.isIncoming,
        })),
      });
      const reattachWindowRemainingMs = (0, dropped_call_recovery_1.getReattachWindowRemainingMs)(
        activeCalls,
        connectionState
      );
      if (!hasActiveCall && reattachWindowRemainingMs !== null) {
        log(
          'AppStateHandler: Dropped call is still recoverable, keeping socket connected for reattach'
        );
        // Decide again once the window closes: if the call was not reattached and the app is
        // still in the background, the socket must not stay open indefinitely.
        if (disconnectOnBackground) {
          cancelReattachRecheck();
          reattachRecheckTimer.current = setTimeout(() => {
            reattachRecheckTimer.current = null;
            if (appState.current === 'background') {
              log('AppStateHandler: Reattach window closed, re-checking background state');
              void handleBackgrounded();
            }
          }, reattachWindowRemainingMs + dropped_call_recovery_1.DROPPED_CALL_RECHECK_MARGIN_MS);
        }
      } else if (!hasActiveCall && disconnectOnBackground) {
        // Check if there's a push notification call in progress
        const isPushNotificationInProgress = await async_storage_1.default.getItem(
          '@push_notification_payload'
        );
        if (isPushNotificationInProgress) {
          log('AppStateHandler: Push notification call in progress, keeping socket connected');
          // Wait a bit longer before allowing disconnection to give time for WebRTC call to establish
          setTimeout(async () => {
            const stillInProgress = await async_storage_1.default.getItem(
              '@push_notification_payload'
            );
            if (!stillInProgress) {
              log('AppStateHandler: Push notification call completed, now disconnecting socket');
              await voipClient.logout();
            }
          }, 5000); // Wait 5 seconds
          return;
        }
        log('AppStateHandler: No active call detected, disconnecting socket...');
        try {
          // Disconnect the socket with background reason
          await voipClient.logout();
          log('AppStateHandler: Socket disconnected successfully');
        } catch (error) {
          console.error('AppStateHandler: Error during background disconnect:', error);
        }
      } else {
        log(
          'AppStateHandler: Active call detected or disconnect disabled, keeping socket connected'
        );
      }
    };
    const handleAppStateChange = async (nextAppState) => {
      log('AppStateHandler: App state changed from', appState.current, 'to', nextAppState);
      const previousAppState = appState.current;
      appState.current = nextAppState;
      // Moving into or out of the foreground re-evaluates from scratch, so a pending re-check is
      // stale. inactive -> background keeps it.
      if ((nextAppState === 'active') !== (previousAppState === 'active')) {
        cancelReattachRecheck();
      }
      // When app goes to background
      if (previousAppState.match(/active/) && nextAppState === 'background') {
        await handleBackgrounded();
      }
      // When app comes to foreground
      if (previousAppState.match(/background/) && nextAppState === 'active') {
        log('AppStateHandler: App came to foreground');
        // User will need to manually login again when returning from background
        // Auto-login only happens for push notification calls
      }
    };
    const subscription = react_native_1.AppState.addEventListener('change', handleAppStateChange);
    return () => {
      cancelReattachRecheck();
      subscription?.remove();
    };
  }, [voipClient, disconnectOnBackground, navigateToLoginOnDisconnect, log]);
  return {
    currentAppState: appState.current,
  };
};
exports.useAppStateHandler = useAppStateHandler;
