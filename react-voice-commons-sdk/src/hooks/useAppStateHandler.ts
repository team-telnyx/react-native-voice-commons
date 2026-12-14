import { useEffect, useRef } from 'react';
import { AppState, AppStateStatus } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TelnyxVoipClient } from '../telnyx-voip-client';
import { TelnyxConnectionState } from '../models/connection-state';
import { TelnyxCallState, CallStateHelpers } from '../models/call-state';
import {
  DROPPED_CALL_RECHECK_MARGIN_MS,
  getReattachWindowRemainingMs,
} from '../internal/calls/dropped-call-recovery';

interface UseAppStateHandlerOptions {
  voipClient: TelnyxVoipClient;
  disconnectOnBackground?: boolean;
  navigateToLoginOnDisconnect?: boolean;
  debug?: boolean;
}

// Stable, so the effect below is not torn down (cancelling its timer) on every render.
const noopLog = (..._args: unknown[]): void => {};

/**
 * Hook to handle app state changes for VoIP behavior
 * When app goes to background without an active call, disconnect socket and redirect to login
 */
export const useAppStateHandler = ({
  voipClient,
  disconnectOnBackground = true,
  navigateToLoginOnDisconnect = true,
  debug = false,
}: UseAppStateHandlerOptions) => {
  const appState = useRef(AppState.currentState);
  const reattachRecheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const log = debug ? console.log : noopLog;

  useEffect(() => {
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
        connectionState === TelnyxConnectionState.CONNECTED ||
        connectionState === TelnyxConnectionState.CONNECTING ||
        connectionState === TelnyxConnectionState.RECONNECTING;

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
            CallStateHelpers.isActive(call.currentState) ||
            call.currentState === TelnyxCallState.RINGING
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

      const reattachWindowRemainingMs = getReattachWindowRemainingMs(activeCalls, connectionState);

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
          }, reattachWindowRemainingMs + DROPPED_CALL_RECHECK_MARGIN_MS);
        }
      } else if (!hasActiveCall && disconnectOnBackground) {
        // Check if there's a push notification call in progress
        const isPushNotificationInProgress = await AsyncStorage.getItem(
          '@push_notification_payload'
        );

        if (isPushNotificationInProgress) {
          log('AppStateHandler: Push notification call in progress, keeping socket connected');
          // Wait a bit longer before allowing disconnection to give time for WebRTC call to establish
          setTimeout(async () => {
            const stillInProgress = await AsyncStorage.getItem('@push_notification_payload');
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

    const handleAppStateChange = async (nextAppState: AppStateStatus) => {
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

    const subscription = AppState.addEventListener('change', handleAppStateChange);

    return () => {
      cancelReattachRecheck();
      subscription?.remove();
    };
  }, [voipClient, disconnectOnBackground, navigateToLoginOnDisconnect, log]);

  return {
    currentAppState: appState.current,
  };
};
