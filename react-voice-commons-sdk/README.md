# Telnyx React Voice Commons SDK

A high-level, state-agnostic, drop-in module for the Telnyx React Native SDK that simplifies WebRTC voice calling integration. This library provides a comprehensive solution for building VoIP applications with native call UI support, push notifications, and seamless background handling.

### Key Features

- **TelnyxVoiceApp Integration**: Automatic lifecycle management and push notification handling
- **Native Call UI**: CallKit (iOS) and ConnectionService (Android) integration
- **Background Handling**: Seamless app state transitions and background call processing
- **Push Notifications**: Firebase (Android) and APNs (iOS) integration
- **Reactive State Management**: RxJS-based state streams for real-time UI updates
- **TypeScript Support**: Full TypeScript definitions for better developer experience
- **Cross-Platform**: Built for both iOS and Android with React Native
- **Framework-agnostic**: Works in both Expo and bare React Native projects. See the [bare RN reference demo](https://github.com/team-telnyx/telnyx-react-native-bare-demo) for non-Expo integration.

## About @telnyx/react-voice-commons-sdk

The `@telnyx/react-voice-commons-sdk` library provides:

- **Headless Operation**: Core library that can establish and manage call state programmatically
- **Reactive Streams**: All state exposed via RxJS observables for easy integration
- **Simplified API**: Single facade class (`TelnyxVoipClient`) that hides underlying complexity
- **Automatic Lifecycle Management**: Background/foreground handling with `TelnyxVoiceApp` component
- **Call State Management**: Central state machine for managing multiple calls
- **Session Management**: Automatic connection lifecycle with reconnection logic
- **Push Notification Support**: Built-in handling for background push notifications
- **TypeScript Support**: Full TypeScript definitions for better developer experience

## Integration Guide

### Basic Setup

Integrate the library using the `TelnyxVoiceApp` component for automatic lifecycle management:

```tsx
import {
  TelnyxVoiceApp,
  TelnyxVoipClient,
  createTelnyxVoipClient,
} from '@telnyx/react-voice-commons-sdk';

// Create the VoIP client instance (singleton — safe to call inside a component body)
const voipClient = createTelnyxVoipClient({
  enableAppStateManagement: true, // Optional: Enable automatic app state management (default: true)
  debug: true, // Optional: Enable debug logging
});

export default function App() {
  // Skip auto-login if the app was launched from a push notification —
  // the SDK handles login internally via the push notification flow.
  React.useEffect(() => {
    TelnyxVoipClient.isLaunchedFromPushNotification().then((isFromPush) => {
      if (!isFromPush) {
        // Safe to auto-login
        voipClient.loginFromStoredConfig();
      }
    });
  }, []);

  return (
    <TelnyxVoiceApp voipClient={voipClient} enableAutoReconnect={false} debug={true}>
      <YourAppContent />
    </TelnyxVoiceApp>
  );
}
```

### Core Components

### 1. VoIP Client Configuration

```tsx
// createTelnyxVoipClient is a singleton — repeated calls return the same instance.
// This makes it safe to call inside a React component body without re-creating on every render.
const voipClient = createTelnyxVoipClient({
  enableAppStateManagement: true, // Optional: Enable automatic app state management (default: true)
  debug: true, // Optional: Enable debug logging
});

// If you need to tear down and recreate the client (e.g., on logout):
import { destroyTelnyxVoipClient } from '@telnyx/react-voice-commons-sdk';
await destroyTelnyxVoipClient(); // Disposes the singleton; next createTelnyxVoipClient() call creates a fresh instance
```

**Configuration Options Explained:**

- **`enableAppStateManagement: true`** - **Optional (default: true)**: Enables automatic background/foreground app state management. When enabled, the library automatically disconnects when the app goes to background (unless there's an active call) and handles reconnection logic. Set to `false` if you want to handle app lifecycle manually.
- **`debug: true`** - **Optional (default: false)**: Enables detailed logging for connection states, call transitions, and push notification processing. Useful for development and troubleshooting.

### 2. TelnyxVoiceApp Wrapper

The `TelnyxVoiceApp` component handles:

- Automatic background/foreground lifecycle management
- Push notification processing from terminated state
- Login state management with automatic reconnection
- Background client management for push notifications
- **Automatic CallKit coordinator wiring** — the `voipClient` is set on the CallKit coordinator on mount, so you don't need to call `setVoipClient()` manually

### 3. Reactive State Management

```tsx
// Listen to connection state
voipClient.connectionState$.subscribe((state) => {
  console.log('Connection state:', state);
});

// Listen to active calls
voipClient.calls$.subscribe((calls) => {
  console.log('Active calls:', calls);
});

// Handle individual call state
call.callState$.subscribe((state) => {
  console.log('Call state:', state);
});
```

### Navigation

As of **v0.3.0**, the SDK no longer navigates the host app. Routing on state transitions (e.g. redirecting to a login screen on disconnect, surfacing an in-call screen when a call arrives via push) is entirely the host app's responsibility. Subscribe to the observables below and invoke your own navigator.

> In the snippets below, `voipClient` is the instance returned by `createTelnyxVoipClient()` (see [Basic Setup](#basic-setup)). It is a singleton, so it's safe to reference the same module-level value from any component, or to read it from context.

**What to observe:**

| Observable                    | Emits                                                                                        | Use it for                                                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voipClient.connectionState$` | `TelnyxConnectionState` (`CONNECTING`, `CONNECTED`, `RECONNECTING`, `DISCONNECTED`, `ERROR`) | Redirect to login on `DISCONNECTED`; gate outbound-call UI on `CONNECTED`. There is no separate `loginState$` — `CONNECTED` means the socket is up **and** authenticated. |
| `voipClient.activeCall$`      | `Call \| null`                                                                               | Emits the `Call` once the SDK has processed the push and the call has arrived. Navigate to your in-call screen here. Fires for push-launched, foreground, and outbound.   |
| `voipClient.calls$`           | `Call[]`                                                                                     | Multi-call UIs (call waiting, conference).                                                                                                                                |
| `call.callState$`             | `TelnyxCallState`                                                                            | Per-call transitions (ringing / active / held / ended).                                                                                                                   |

#### Redirect to login on disconnect

```tsx
import { router } from 'expo-router';
import { useEffect } from 'react';
import { TelnyxConnectionState } from '@telnyx/react-voice-commons-sdk';

useEffect(() => {
  const sub = voipClient.connectionState$.subscribe((state) => {
    if (state === TelnyxConnectionState.DISCONNECTED) {
      router.replace('/');
    }
  });
  return () => sub.unsubscribe();
}, []);
```

#### Navigate to in-call screen when a call arrives (push-launched or otherwise)

This is the piece that pairs with the push flow: after `isLaunchedFromPushNotification()` tells you to skip manual login, the SDK drives login internally and the call shows up on `activeCall$`. The same subscription handles foreground pushes and outbound calls, so you only need one:

```tsx
import { router } from 'expo-router';
import { useEffect } from 'react';

useEffect(() => {
  // Handle the cold-start race: if the call was already delivered before this
  // component mounted (common on push-launched cold starts), read it synchronously.
  if (voipClient.currentActiveCall) {
    router.replace('/call');
  }

  const sub = voipClient.activeCall$.subscribe((call) => {
    if (call) router.replace('/call');
    else router.replace('/dialer');
  });
  return () => sub.unsubscribe();
}, []);
```

**Note on CallKit / ConnectionService:** the native call UI (ringtone, answer/decline) is shown by the OS regardless — your RN screen is only visible once the user taps into the app. If you only need native UI, you can skip the navigation step entirely.

#### Optional: gate outbound-call UI on CONNECTED

`canMakeCalls(state)` is a small helper that returns `true` only when `state === TelnyxConnectionState.CONNECTED`. It exists purely to keep the check readable — you can inline the comparison if you prefer.

```tsx
import { canMakeCalls } from '@telnyx/react-voice-commons-sdk';

const [canCall, setCanCall] = useState(false);
useEffect(() => {
  const sub = voipClient.connectionState$.subscribe((s) => setCanCall(canMakeCalls(s)));
  return () => sub.unsubscribe();
}, []);
```

The same pattern works with `react-navigation`, React Router, or any other navigator — the SDK is agnostic.

### 4. Call Management

```tsx
// Make a call
const call = await voipClient.newCall('1234567890');

// Answer incoming call
await call.answer();

// Control call
await call.mute();
await call.hold();
await call.hangup();

// Send DTMF tones (for IVRs, conference pins, etc.)
await call.dtmf('1'); // single digit
await call.dtmf('1234#'); // whole string
```

**DTMF:** `call.dtmf(digits)` sends each character as a Verto `INFO` message to the Telnyx platform. Valid characters are `0-9`, `A-D`, `*`, and `#`; any other characters are silently dropped by the underlying SDK. The call must be in the `ACTIVE` state — calling `dtmf()` in any other state throws. Safe to call with a single digit for dialpad presses or with a whole string for pre-recorded sequences.

### Push Notification Flow

You do not wire push handlers in JS. The native layer does the work:

- **Android**: `TelnyxFirebaseMessagingService` receives the FCM message, posts the call notification, and launches `TelnyxMainActivity` with the intent on Answer/Decline.
- **iOS**: `TelnyxVoipPushHandler` receives the PushKit payload and reports the call to CallKit.

The SDK then connects the socket and restores the call internally. You observe `voipClient.calls$` to render UI.

#### Detecting a Push-Launched Cold Start

When the OS wakes the app from a terminated state to deliver a call, the SDK is already handling login via the push flow. If your app _also_ triggers a login on mount, you get two competing sessions (double-login), which causes the call to fail or the socket to churn.

Use the static `TelnyxVoipClient.isLaunchedFromPushNotification()` to guard your login:

```tsx
import { TelnyxVoipClient } from '@telnyx/react-voice-commons-sdk';

React.useEffect(() => {
  TelnyxVoipClient.isLaunchedFromPushNotification().then((isFromPush) => {
    if (isFromPush) return; // SDK is handling login via the push flow
    voipClient.loginFromStoredConfig(); // Normal cold start
  });
}, []);
```

Returns `true` when a pending FCM intent (Android) or PushKit payload (iOS) has not yet been consumed.

#### Common Mistake: Manual or Automatic Login on Push

The single most common integration bug is re-logging in while the SDK is already handling a push:

```tsx
// WRONG — runs on every mount, including push-launched cold starts
React.useEffect(() => {
  voipClient.login(config); // or loginFromStoredConfig(), or loginWithToken()
}, []);
```

```tsx
// Right — guard the login on push-launched cold starts
React.useEffect(() => {
  TelnyxVoipClient.isLaunchedFromPushNotification().then((isFromPush) => {
    if (!isFromPush) voipClient.loginFromStoredConfig();
  });
}, []);
```

Symptoms of getting this wrong: the incoming call rings briefly then disappears, the socket disconnects mid-call, or CallKit shows a call that immediately ends.

### Authentication & Persistent Storage

The library supports both credential-based and token-based authentication with automatic persistence for seamless reconnection.

### Authentication Methods

### 1. Credential-Based Authentication

```tsx
import { createCredentialConfig } from '@telnyx/react-voice-commons-sdk';

const config = createCredentialConfig('your_sip_username', 'your_sip_password', {
  debug: true,
  pushNotificationDeviceToken: 'your_device_token',
  pushWhenActive: true,
});

await voipClient.login(config);
```

### 2. Token-Based Authentication

```tsx
import { createTokenConfig } from '@telnyx/react-voice-commons-sdk';

const config = createTokenConfig('your_jwt_token', {
  debug: true,
  pushNotificationDeviceToken: 'your_device_token',
  pushWhenActive: true,
});

await voipClient.loginWithToken(config);
```

`pushWhenActive` is opt-in and defaults to `false`. Enable it on iOS when the device must receive a second PushKit call while another call is active or held.

### Android Incoming Ringtone

Android uses the device's selected phone ringtone by default. To use an app-bundled sound instead, add a supported audio file such as `my_ringtone.wav` to `android/app/src/main/res/raw/` and pass its resource name without the extension when logging in:

```tsx
const config = createCredentialConfig('your_sip_username', 'your_sip_password', {
  incomingCallRingtone: 'my_ringtone',
});
```

The SDK persists this setting for incoming FCM pushes. If the resource is missing or the option is omitted, it falls back to the device ringtone.

### Automatic Storage & Reconnection

The library automatically stores authentication data securely for seamless reconnection. **You don't need to manually manage these storage keys** - the library handles everything internally.

### Internal Storage (Managed Automatically)

The SIP username, SIP password, credential token and push token are stored in encrypted storage, never plain AsyncStorage: on iOS through the SDK's own Keychain bridge, which stores items with the After First Unlock accessibility class so a PushKit cold-start can read the stored login and answer an incoming call while the device is locked, and on Android through the SDK's own fail-closed `EncryptedSharedPreferences` bridge (over the same prefs file as `react-native-encrypted-storage`, so values written by it stay readable). When the bridge is not linked, the SDK falls back to `react-native-encrypted-storage` (EncryptedSharedPreferences backed by the Android Keystore). Values stored by earlier versions are migrated to the encrypted store on the first read or write, and their plain AsyncStorage copies are deleted. If no secure backend is available, credentials are not persisted at all and a warning is logged once — they are never written back to plain storage.

Because `react-native-encrypted-storage` silently uses ordinary `SharedPreferences` when it cannot initialize `EncryptedSharedPreferences` — which happens, for example, when Auto Backup restores its prefs file without the Android Keystore key — keep `RN_ENCRYPTED_STORAGE_SHARED_PREF` out of Auto Backup and device transfer. The demo app does this by shipping with `android:allowBackup="false"`; host apps with backup enabled must exclude that file from their `fullBackupContent` and `dataExtractionRules` rules.

The library keeps these non-secret keys in plain AsyncStorage:

- `@telnyx_secure_creds_installed` - install marker that lets the load path tell a same-installation read from a reinstall (a reinstall's retained Keychain credentials are purged, not silently reconnected)
- `@use_trickle_ice` - whether ICE candidates are sent trickle-style
- `@push_when_active` - Whether the device remains eligible for PushKit calls while connected
- `@enable_missed_call_notifications` - missed call notification preference
- `@enable_quality_metrics` - call quality metrics preference
- `@ice_servers` - custom ICE server configuration
- `@telnyx_signaling_environment` - selected signaling environment

**Note**: These are managed automatically by the library. You only need to call `login()` once, and the library will handle storage and future reconnections.

### Auto-Reconnection

```tsx
// Automatically reconnects using internally stored credentials or token
const success = await voipClient.loginFromStoredConfig();

if (!success) {
  // No stored authentication data found, show login UI
  console.log('Please log in again');
}
```

**When Auto-Reconnection Happens:**

- App launches from background/terminated state
- Push notification received while disconnected
- Network reconnection after connectivity loss
- App state changes (foreground/background transitions)

**Demo App Note**: When using the library in a demo application, the `TelnyxLoginForm` component may do additional storage for UI convenience (pre-filling login forms). This is separate from the library's internal authentication storage and is not required for production apps.

### Manual Storage Management (Advanced Use Only)

If you need to clear stored authentication data manually (for example when implementing a "logout" feature that clears all stored data), call the `clearStoredCredentials()` method on the `TelnyxVoipClient`:

```tsx
// Deletes the encrypted credential copies (iOS Keychain / Android
// EncryptedSharedPreferences) plus any legacy plain-AsyncStorage copies of
// the SIP username, SIP password, credential token and push token.
await client.clearStoredCredentials();
```

Credentials no longer live in plain AsyncStorage, so removing those keys alone is not enough — `loginFromStoredConfig()` and the push-notification flow read the encrypted copies and would still reconnect with the stored account. `logout()` disconnects without touching stored credentials; call `clearStoredCredentials()` as well when the account should be forgotten.

**Important**: This is typically not needed. The library manages authentication storage automatically.

### Android Native Storage & Backups

On Android the library's pending push payload, its pending push action label, and the native `voip_token` / `pending_voip_push` entries are stored in an encrypted `SharedPreferences` file (`telnyx_voice_secure_prefs.xml`) rather than as plaintext in `SharedPreferences`; the pending action label and its payload are written together in a single transaction so a crash can never pair one action with another call's metadata. On Android 6.0 (API 23) and above the file is protected by a non-exportable Android Keystore master key. On API 21–22 the AndroidX `security-crypto` library does not use AndroidKeyStore, so the at-rest protection there is not hardware-backed. If the secure store cannot be decrypted, the library recreates it automatically — a push token is simply re-issued by the next refresh, so encrypted storage keeps working after a restore.

Note that the FCM push notification device token used by the JavaScript login flow is a different storage surface: it is written as `@push_token` in AsyncStorage (`telnyx-voip-client.ts`) and is not covered by this library's native encrypted store. Encrypting that value is tracked as separate work; this section covers the library's native keys only.

On API 23+ the Keystore master key is never included in Android backups or device transfers, and the XML exclusions below cover Android's Auto Backup (cloud backup and device transfer), which is available from API 23 (`full-backup-content` for API 23–30, the `dataExtractionRules` shown for API 31+). On API 21–22 Auto Backup does not exist and those XML rules do not apply — `allowBackup` also permits full-system/ADB backup there that the rules cannot restrict, so set `android:allowBackup="false"` on API 21–22 (as the demo app does) or configure a custom backup-agent policy for those versions. Either way, keep the two Telnyx prefs files excluded from backups so secrets never leave the device in the first place:

```xml
<!-- res/xml/telnyx_voice_backup_rules.xml (API < 31) -->
<full-backup-content>
    <exclude domain="sharedpref" path="telnyx_voice_prefs.xml" />
    <exclude domain="sharedpref" path="telnyx_voice_secure_prefs.xml" />
</full-backup-content>
```

```xml
<!-- res/xml/telnyx_voice_data_extraction_rules.xml (API 31+) -->
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="sharedpref" path="telnyx_voice_prefs.xml" />
        <exclude domain="sharedpref" path="telnyx_voice_secure_prefs.xml" />
    </cloud-backup>
    <device-transfer>
        <exclude domain="sharedpref" path="telnyx_voice_prefs.xml" />
        <exclude domain="sharedpref" path="telnyx_voice_secure_prefs.xml" />
    </device-transfer>
</data-extraction-rules>
```

Then reference both rules on the `<application>` element of `AndroidManifest.xml`:

```xml
<application
    android:fullBackupContent="@xml/telnyx_voice_backup_rules"
    android:dataExtractionRules="@xml/telnyx_voice_data_extraction_rules"
    ... >
```

### Native Integration

The library provides complete native integration for both platforms. These integrations are required for production apps using the library.

### Android Integration

### 1. MainActivity Setup

Your app's MainActivity should extend `TelnyxMainActivity` for automatic push notification handling:

```kotlin
// In your app's MainActivity.kt
import com.telnyx.react_voice_commons.TelnyxMainActivity

class MainActivity : TelnyxMainActivity() {
    // Your app-specific code

    override fun onHandleIntent(intent: Intent) {
        super.onHandleIntent(intent)
        // Handle any additional intent processing
    }
}
```

The `TelnyxMainActivity` provides:

- Automatic push notification intent handling
- Call action processing (Answer/Decline from notifications)
- Proper lifecycle management for VoIP functionality
- Integration with `VoicePnManager` for push notification state

### 2. Push Notification Setup

1. Place `google-services.json` in the project root.
2. Create an FCM service that extends `TelnyxFirebaseMessagingService` and a notification action receiver that extends `TelnyxNotificationActionReceiver`, then register both in `AndroidManifest.xml`. See the [push notification app setup guide](../docs-markdown/push-notification/app-setup.md) for the full boilerplate.

> **Do not** register `messaging().setBackgroundMessageHandler(...)` from JS. Android push is handled entirely by the native `TelnyxFirebaseMessagingService` — adding a JS handler will fight the native layer and can double-process calls. There is no `TelnyxVoiceApp.handleBackgroundPush` step required on Android.

See [Push Notification Flow](#push-notification-flow) below for how to detect push-launched cold starts and avoid double-login.

### 3. Call Report V2 flush before your call foreground service stops

On Android 15+ a background app loses network ~5 s after leaving the foreground unless a foreground service (FGS) is running. When a call ends in the background, the SDK therefore defers stopping its own `CallForegroundService` until the final Call Report V2 records (`call_ended`, last metrics, summary) have been handed off and lingered — bounded by the same 4 s cap as Android, never delaying hang-up UX. If your app owns its own call foreground service (or stops `CallForegroundService` itself), await the flush first:

```ts
// Stop even on timeout; a new call keeps the service.
await voipClient.awaitCallReportV2Flush({ timeoutMs: 4000 });
// ...stop your foreground service here.
```

`awaitCallReportV2Flush` returns promptly (`true`) when Call Report V2 is disabled or has no reporting owner; otherwise it waits for pending reports to reach the native bridge and then lingers ~2 s so the proxy forwards them. A `true` result is **not** a server acknowledgement (the transport has no per-frame acks) — it means the records left the local queues.

### iOS Integration

### 1. AppDelegate Setup

Your AppDelegate only needs to implement `PKPushRegistryDelegate` for VoIP push notifications. CallKit integration is automatically handled by CallBridge:

```swift
import PushKit
import TelnyxVoiceCommons

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate, PKPushRegistryDelegate {

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Your existing setup...

    // Initialize VoIP push registry via react-voice-commons
    TelnyxVoipPushHandler.initializeVoipRegistration()

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  // MARK: - VoIP Push Notifications
  public func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
    TelnyxVoipPushHandler.shared.handleVoipTokenUpdate(pushCredentials, type: type)
  }

  public func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) {
    TelnyxVoipPushHandler.shared.handleVoipPush(payload, type: type, completion: completion)
  }
}
```

**Note**: CallKit integration (CXProvider, CXProviderDelegate, audio session management) is automatically handled by the internal CallBridge component. You don't need to implement any CallKit delegate methods manually.

### 2. VoIP Push Certificate Setup

- Configure VoIP push certificates in your Apple Developer account
- The `TelnyxVoipPushHandler` automatically handles token registration and push processing
- CallKit integration is automatically managed by CallBridge - no manual setup required

### Key Native Features Integrated

1. **Push Notification Handling**: Both platforms handle background push notifications properly
2. **Native Call UI**: CallKit (iOS, managed by CallBridge) and ConnectionService (Android) integration
3. **Audio Session Management**: Automatic audio session handling for VoIP calls via CallBridge
4. **Background Processing**: Seamless app state transitions and background call handling
5. **Intent Processing**: Android intent handling for notification actions (Answer/Decline)
6. **Token Management**: Automatic push token registration and updates
7. **Call Report V2 Flush (Android)**: the call foreground service stays up for a bounded window (with a silent "Call ended" notification) after a call ends, so the final Call Report V2 records are not queued behind a stopped service — see [the flush section](#3-call-report-v2-flush-before-your-call-foreground-service-stops)

## Running the Demo Application

### Prerequisites

- Node.js and npm
- Expo CLI
- iOS development: Xcode
- Android development: Android Studio

### Installation and Setup

1. **Remove global Expo CLI** (if previously installed):

   ```bash
   npm uninstall -g expo
   ```

2. **Install dependencies** (including local Expo):

   ```bash
   npm install
   ```

3. **Run Expo install** to ensure all dependencies are properly configured:

   ```bash
   npx expo install
   ```

4. **Configure Firebase for Android**:

   - Download the `google-services.json` file from your Firebase project
   - Place it in the root directory of the project

5. **Prebuild the project**:

   ```bash
   npx expo prebuild
   ```

6. **Install iOS dependencies** (required for iOS):
   ```bash
   cd ios && pod install && cd ..
   ```

### Running the Application

1. **Start Metro bundler** (in a separate terminal):

   ```bash
   npx expo start --clear --reset-cache
   ```

2. **Run on iOS**:

   ```bash
   npx expo run:ios
   ```

3. **Run on Android**:
   ```bash
   npx expo run:android
   ```

> **Note**: Make sure you have the necessary development environment set up for iOS (Xcode) or Android (Android Studio) before running the respective commands.

### Demo App Features

Once running, the demo app provides:

- **Login Form**: Enter your Telnyx SIP credentials or token
- **Dialer Interface**: Make outgoing calls with a native dialer UI
- **Call Management**: Answer, decline, hold, mute, and transfer calls
- **Native Call UI**: Integrated CallKit (iOS) and ConnectionService (Android)
- **Push Notifications**: Receive calls when app is in background or terminated
- **Multiple Call Support**: Handle multiple simultaneous calls
- **Background Handling**: Seamless app state transitions

### Configuration

The demo app includes debug logging enabled by default:

```tsx
// Enable debug logging for the Telnyx SDK
if (__DEV__) {
  log.setLevel('debug');
  (global as any).__TELNYX_DEBUG__ = true;
}
```

This provides detailed logging for:

- Connection state changes
- Call state transitions
- Push notification processing
- Background lifecycle events

## Troubleshooting

### iOS Connection Issues (First Run)

If you encounter network connection errors on iOS:

```bash
# Try clearing cache and resetting
npx expo start --clear --reset-cache

# Or use tunnel mode
npx expo start --tunnel

# Or specify host explicitly
npx expo start --host lan
```

### iOS VoIP Push Notification Issues

If you see VoIP-related crashes on iOS, ensure your AppDelegate.swift includes the VoIP push notification delegate methods. The project includes these by default, but if you encounter issues, rebuild the iOS project:

```bash
npx expo prebuild --platform ios --clean
npx expo run:ios
```

### Common Integration Issues

### Double Login on Cold-Start

When the app is launched from a push notification, the SDK handles login internally. If your app also auto-logs in on mount, both will race and the push flow breaks. Use `isLaunchedFromPushNotification()` to guard your auto-login:

```tsx
const isFromPush = await TelnyxVoipClient.isLaunchedFromPushNotification();
if (!isFromPush) {
  voipClient.loginFromStoredConfig();
}
```

Also ensure you're not calling login methods manually when using `TelnyxVoiceApp` with auto-reconnection enabled.

### Background Disconnection

Check if `enableAutoReconnect` is set appropriately for your use case in the `TelnyxVoiceApp` configuration.

### Push Notifications Not Working

- **Android**:
  - Verify `google-services.json` is in the correct location and Firebase is properly configured
  - Ensure your MainActivity extends `TelnyxMainActivity`
  - Check that `VoicePnManager` is properly handling push actions
- **iOS**:
  - Ensure VoIP push certificates are configured in your Apple Developer account
  - Verify AppDelegate implements `PKPushRegistryDelegate` and delegates to `TelnyxVoipPushHandler`
  - Check that `TelnyxVoipPushHandler.initializeVoipRegistration()` is called in `didFinishLaunchingWithOptions`
- **Both**: Check that background message handlers are properly registered

### Native Integration Issues

- **Android**: Ensure MainActivity extends `TelnyxMainActivity` for proper intent handling
- **iOS**: Verify AppDelegate implements `PKPushRegistryDelegate` and delegates to `TelnyxVoipPushHandler`
- **CallKit**: On iOS, CallKit integration is automatically handled by CallBridge - no manual setup required

### Audio Issues

- **iOS**: Audio session management is automatically handled by CallBridge
- **Android**: Verify ConnectionService is properly configured for audio routing
- **Both**: Ensure proper audio permissions are granted

### Memory Leaks

Ensure you're unsubscribing from RxJS observables in your React components:

```tsx
useEffect(() => {
  const subscription = voipClient.connectionState$.subscribe(handleStateChange);
  return () => subscription.unsubscribe();
}, []);
```

## Documentation

For complete API documentation and advanced usage patterns, see the [TelnyxVoiceApp Documentation](./react-voice-commons-sdk/TELNYX_VOICE_APP.md).

## License

MIT License - see LICENSE file for details.
