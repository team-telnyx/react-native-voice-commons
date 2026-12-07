import '~/global.css';

import { DarkTheme, DefaultTheme, Theme, ThemeProvider } from '@react-navigation/native';
import { PortalHost } from '@rn-primitives/portal';
import { router, Slot, Stack, useRootNavigationState } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as React from 'react';
import { Appearance, Platform } from 'react-native';
import { setAndroidNavigationBar } from '~/lib/ui/android-navigation-bar';
import { NAV_THEME } from '~/lib/theme/constants';
import { useColorScheme } from '~/lib/theme/useColorScheme';
import {
  TelnyxConnectionState,
  TelnyxVoiceApp,
  TelnyxVoipClient,
  createTelnyxVoipClient,
} from '../react-voice-commons-sdk/src';
import log from 'loglevel';

// Enable debug logging for the Telnyx SDK
// if (__DEV__) {
//   log.setLevel('debug');
//   // Set global debug flag for main SDK package
//   (global as any).__TELNYX_DEBUG__ = true;
//   console.log('🔧 Global log level set to debug for ALL SDK components (including main TelnyxRTC)');
// }

const LIGHT_THEME: Theme = {
  ...DefaultTheme,
  colors: NAV_THEME.light,
};
const DARK_THEME: Theme = {
  ...DarkTheme,
  colors: NAV_THEME.dark,
};

export {
  // Catch any errors thrown by the Layout component.
  ErrorBoundary,
} from 'expo-router';

const usePlatformSpecificSetup = Platform.select({
  web: useSetWebBackgroundClassName,
  android: useSetAndroidNavigationBar,
  default: noop,
});

// Create the VoIP client instance
const voipClient = createTelnyxVoipClient({
  enableAppStateManagement: true,
  debug: true,
  useTrickleIce: true,
  enableCallReports: true,
  // Opt in to Call Report V2 telemetry; the telemetry environment follows the
  // signaling environment resolved for each session (DEV included).
  enableCallReportsV2: true,
});

export default function RootLayout() {
  usePlatformSpecificSetup();
  const { isDarkColorScheme } = useColorScheme();
  // Gate all router.* calls on this: expo-router's navigation state is not
  // ready until rootNavState.key is set, and router.replace() before then
  // throws "Attempted to navigate before mounting the Root Layout component".
  const rootNavState = useRootNavigationState();
  const isNavReady = !!rootNavState?.key;

  // If the app was cold-started from a push notification, skip auto-login —
  // the SDK handles login internally via the push notification flow.
  React.useEffect(() => {
    TelnyxVoipClient.isLaunchedFromPushNotification().then((isFromPush) => {
      if (isFromPush) {
        console.log('[RootLayout] Launched from push notification — skipping auto-login');
        return;
      }
      // Safe to auto-login here if you have stored credentials, e.g.:
      // voipClient.loginFromStoredConfig();
      console.log('[RootLayout] Normal launch — auto-login could be triggered here');
    });
  }, []);

  React.useEffect(() => {
    if (!isNavReady) return;
    let skipInitial = true;
    const sub = voipClient.connectionState$.subscribe((state) => {
      if (skipInitial) {
        skipInitial = false;
        return;
      }
      if (state === TelnyxConnectionState.DISCONNECTED) {
        router.replace('/');
      }
    });
    return () => sub.unsubscribe();
  }, [isNavReady]);

  return (
    <TelnyxVoiceApp voipClient={voipClient} enableAutoReconnect={true} debug={true}>
      <ThemeProvider value={isDarkColorScheme ? DARK_THEME : LIGHT_THEME}>
        <StatusBar style="dark" backgroundColor="#ffffff" />
        <Stack
          screenOptions={{
            headerShown: false,
          }}
        />
        <PortalHost />
      </ThemeProvider>
    </TelnyxVoiceApp>
  );
}

const useIsomorphicLayoutEffect =
  Platform.OS === 'web' && typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect;

function useSetWebBackgroundClassName() {
  useIsomorphicLayoutEffect(() => {
    // Adds the background color to the html element to prevent white background on overscroll.
    document.documentElement.classList.add('bg-background');
  }, []);
}

function useSetAndroidNavigationBar() {
  React.useLayoutEffect(() => {
    // Always use light theme for consistent white appearance
    setAndroidNavigationBar('light');
  }, []);
}

function noop() {}
