# CHANGELOG.md

## [1.3.1] (2026-12-17)

### Bug Fixing

- Fix incoming calls that rang but never connected on iOS in 1.3.0. The SDK deleted its own saved login the first time it needed it, so it could not reconnect when a call was accepted from the background.

### Security

- Roll back the encrypted storage added in 1.3.0, on iOS and Android. As in 1.2.2, the SIP login, tokens and Android push details are saved unencrypted in the app's private storage. Encryption will return in a later release.
- Stop printing the SIP password to the app's logs on every incoming call. Change the password if you have shared logs from an earlier version.

### Upgrade Steps

- Users who signed in on 1.3.0 need to sign in once more, because this version can't read the login that 1.3.0 saved.
- Run `pod install`, then rebuild the iOS and Android apps.
- `react-native-encrypted-storage` is no longer needed. You can remove it if your app doesn't use it.
- `clearStoredCredentials()` still works, and now deletes the unencrypted login. It can't delete an encrypted login that 1.3.0 saved, but this version never reads that one.
- On Android, keep the saved login out of backups. The README lists the files to exclude.

## [1.3.0] (2026-12-15)

### Upgrade Steps

- Install the new peer dependency: `npm install react-native-encrypted-storage@^4.0.3`. Without it, the app can fail with an "unknown module" error, or stop saving credentials for automatic reconnection.
- Run `pod install`, then rebuild the iOS and Android apps. A JavaScript reload or over-the-air update is not enough, because this release changes native code.
- If your Android app uses Auto Backup, exclude the SDK's encrypted files as described in the README.

### Enhancement

- Mute and unmute from the iOS CallKit screen now apply to the call.
- Restart WebRTC audio on iOS when the Voice SDK reports that the microphone has stopped sending audio, and after the call's network connection recovers.

### Dependencies

- Require `@telnyx/react-native-voice-sdk ^1.3.0` when publishing, for stalled-audio detection and push-scoped login.
- Add `react-native-encrypted-storage ^4.0.3` as a required peer dependency.

### Bug Fixing

- Fix iOS calls that could connect without sending microphone audio. WebRTC audio now turns on every time CallKit activates the audio session; before, one failed activation call left it off for the whole call. Answered calls now also get the audio check that outgoing calls had.
- Fix iOS calls that could stay silent after a hold. Hold and resume no longer wait for the server before CallKit can reactivate audio, and audio is checked after resuming. If the server rejects the change, CallKit returns to the previous state.
- Keep a dropped call reconnecting when the app goes inactive or to the background, for example when Control Center is opened. If the call can't be recovered in time, the app returns to its normal connection handling.
- Clear pending push details only for the call they belong to on iOS and Android, so finishing an older call can't erase a newer call's details. Android also keeps pending push details by call ID; on iOS a new push still replaces the previous one.

### Security

- Encrypt the Android push token and pending push payload at rest: `VoicePnManager` now stores `voip_token` and `pending_voip_push` in EncryptedSharedPreferences (master key in the Android Keystore on API 23+; AndroidX `security-crypto` does not use AndroidKeyStore on API 21–22) instead of plain SharedPreferences, and legacy plaintext copies are migrated and removed on the next read. The demo app now also sets `android:allowBackup="false"` with backup rules excluding both prefs files, so the values are never included in cloud backups or device transfers.
- Store the pending push action label and its encrypted payload in one atomic transaction (`setPendingPushAction` writes both values in a single secure-preferences `commit()`), so push-launched calls and notification actions are no longer ignored and a crash, storage failure, or process kill can never pair one action label with another call's metadata; when secure storage is unavailable neither value is persisted.
- Self-heal an undecryptable Android secure store (for example a `telnyx_voice_secure_prefs.xml` restored from a backup without its Keystore master key): the library evicts the cached store — clearing the cached `SharedPreferences` instance and removing the file — and recreates it instead of dropping every later write, and documents backup-exclusion guidance for consuming apps in the README.
- Store the SIP username, SIP password, credential token and push token in encrypted storage instead of plain AsyncStorage. Values are written to the iOS Keychain and to Android EncryptedSharedPreferences (backed by the Android Keystore) through the new `react-native-encrypted-storage` peer dependency — install it alongside the SDK so credentials keep persisting. Values already stored by earlier versions are migrated to the encrypted store the first time the SDK reads or writes credentials, and their plain AsyncStorage copies are deleted. If `react-native-encrypted-storage` is not installed, credentials are no longer persisted at all (automatic reconnection then needs a fresh login) and a warning is logged once — they are never written back to plain storage. On iOS the Keychain survives app uninstallation while plain storage does not, so encrypted credentials are also removed (with a logged warning) when a fresh installation is detected: an install marker in plain storage distinguishes a same-installation read from a reinstall, and a retained encrypted account is never silently reconnected after a reinstall.
- Store iOS credentials with the After First Unlock (ThisDeviceOnly) Keychain accessibility class through the SDK's own `SecureStorageBridge` native module (run `pod install` after upgrading so the bridge is linked), so a PushKit cold-start can read the stored login and answer an incoming call while the device is locked. Previously `react-native-encrypted-storage` wrote items with the platform-default When Unlocked accessibility, whose locked reads made the cold-start load fail and miss the call. The encrypted-storage backend remains the Android mechanism and the fallback when the bridge is not linked. Keychain items are scoped to the SDK-specific service `com.telnyx.rn-voice-commons.secure-storage`, so the bridge's reads and deletes can never return or remove generic-password items that another service stored under a colliding account name.
- Add `TelnyxVoipClient.clearStoredCredentials()`, which deletes every stored SIP credential and token — the encrypted copies and any remaining legacy plain AsyncStorage copies — when implementing a full logout. `logout()` still only disconnects; without this, `loginFromStoredConfig()` and the cold-start push path can silently reconnect with the stored account on the next launch. Non-secret preferences are kept.
- Fail closed on Android when `EncryptedSharedPreferences` cannot be initialized: the SDK's own `SecureStorageBridge` Android module stores credentials with the same construction as the `react-native-encrypted-storage` fallback and rejects every operation instead of silently switching to the module's fallback plaintext `SharedPreferences` file, so a failed initialization (for example after an Auto Backup restore without the Android Keystore key) can no longer turn SIP credential and push-token writes into plaintext. The demo app now also disables Auto Backup (`android:allowBackup="false"`) with exclusion rules so the encrypted credential file (`RN_ENCRYPTED_STORAGE_SHARED_PREF`) is never restored without its Keystore key.
- Register both Android bridge modules from one `VoicePnBridgePackage`: React Native resolves a single `ReactPackage` instance per dependency, so the previously separate `SecureStorageBridgePackage` could leave consumers registering either the push bridge or the secure-storage bridge, never both. Every host that registers `VoicePnBridgePackage` — explicitly, as the demo app does, or through autolinking — now provides both modules.
- Keep the Android cross-store migration from deleting the shared credential: on Android the encrypted-storage fallback and the SDK's bridge write the same `RN_ENCRYPTED_STORAGE_SHARED_PREF` file, so the fallback-to-bridge migration (which deletes the fallback copy after copying) would erase the bridge's only copy of the credential and break automatic reconnection. Cross-store migration now applies on iOS only, where the two backends use different Keychain services; the demo's backup rules also exclude the encrypted credential file from Auto Backup and device transfer, matching the documented requirement.

## [1.2.2] (2026-11-10)

### Enhancement

- Add `VoicePnBridge.addSpeakerStateListener(listener)`, which reports speaker on/off whenever the iOS audio route changes, including from the CallKit speaker button. It returns a function that removes the listener. It does nothing on Android.

### Dependencies

- Require `@telnyx/react-native-voice-sdk ^1.2.1` when publishing, for its iOS signaling reconnect and call-reattach fixes and its check that stops an inbound call taking a CallKit UUID owned by another live call.

### Compatibility

- The iOS call audio session now includes `.allowBluetoothA2DP` and `.mixWithOthers`. With `.allowBluetoothA2DP`, iOS can route call audio to an output-only Bluetooth device while the microphone stays on the iPhone.

### Bug Fixing

- Fix iOS call waiting after a push call is answered on the CallKit screen before its INVITE arrives. That call's VoIP push was never cleared, so opening the app processed it again and the next inbound call took the first call's CallKit UUID. CallKit didn't show the second call, and Hold & Accept failed with "Could not hold the current call". The push is now cleared when the call connects, ends or fails, a push for a call that already exists is ignored, and a CallKit answer clears only that call's push.
- Check and clear the stored VoIP push in native code as one locked step, so a push for another call can't be lost between the check and the delete.
- Fix the iOS CallKit speaker indicator staying off after the speaker is turned on in the app. The call audio session configuration is now applied before CallKit activates the session (on VoIP push, start, answer and resume from hold) and set as WebRTC's default.

## [1.2.2-beta.1] (2026-11-03)

### Dependencies

- Publish against `@telnyx/react-native-voice-sdk ^1.2.1-beta.1` for beta validation of the iOS signaling reconnect and call-reattach fixes. This release contains no Commons runtime code changes.

## [1.2.1] (2026-10-30)

### Bug Fixing

- Fix iOS call waiting. In 1.2.0, answering a second call failed while another call was active or still being answered, so the iOS Hold & Accept and End & Accept options did not connect the new call. Answering the same call twice is still ignored.
- `Call.answer()` on iOS now rejects when CallKit fails to answer the call, as `hold()` and `resume()` already do. It previously resolved even though the call was not answered, so apps that await `answer()` should handle the rejection.

## [1.2.0] (2026-10-28)

### Enhancement

- Expose call-quality metrics through `Call.qualityMetrics$`, `currentQualityMetrics`, and the exported metrics and quality-level types.
- Add automatic active-call recovery through the Voice SDK, including signaling-health monitoring, ICE restart, RTP verification, and reconnect/reattach fallback.
- Add `iceServers` to credential and token configurations so applications can provide custom STUN/TURN servers; omitted values use the Voice SDK's Telnyx production defaults.
- Identify Commons signaling as `webrtc-react-native-commons` with the Commons package version while retaining per-client identity isolation and the existing User-Agent format.

### Dependencies

- Require `react-native-webrtc ^155.0.1` (WebRTC M155), matching the Voice SDK's media dependency. Applications must target iOS 14 or newer; the Android minimum remains API 24.
- Require `@telnyx/react-native-voice-sdk ^1.2.0` when publishing so Commons uses the matching signaling security, call recovery, metrics, and ICE-server behavior while staying within the compatible 1.x line.
- Remove the unused direct `expo` dependency. Commons does not require Expo,
  so this avoids installing Expo SDK 53 alongside an application's Expo SDK.

### Security

- Use the Voice SDK's platform-default TLS certificate and hostname validation. On iOS, signaling uses `URLSessionWebSocketTask`; Android retains React Native's OkHttp-backed WebSocket.

### Bug Fixing

- Handle BYE and missed-call pushes that arrive before the incoming WebRTC call exists, dismiss the matching CallKit call, clear pending push state, and show the missed-call notification without treating the original UUID as a collision.
- Serialize CallKit registration completion with missed-call invalidation so a delayed completion cannot restore an already-ended incoming call; PushKit completion remains exactly once.
- Keep the active CallKit UUID claimed until WebRTC answering finishes, share concurrent answer work, and reject a second call while another call owns the answering/active slot.
- Prevent duplicate incoming and reattached-call listeners when the same client-ready callback fires more than once during connection or reconnection.

## [1.1.1] (2026-09-11)

### Bug Fixing

- Improve iOS CallKit audio reliability by routing activation and connected-call verification through a single idempotent recovery path.
- Recover connected calls when CallKit owns an active play-and-record audio session but the WebRTC audio device remains disabled.
- Prevent duplicate CallKit setup from disabling WebRTC audio after a call is already active, and harden failure handling when audio recovery does not succeed.

### Dependencies

- Continues to require `@telnyx/react-native-voice-sdk >= 1.1.0`; no new base Voice SDK release is required.

## [1.1.0] (2026-08-07)

### Enhancement

- Add and persist opt-in `pushWhenActive` support so push routing remains available when an active WebSocket connection would otherwise be prioritized.
- Add Android `incomingCallRingtone` configuration. Apps can provide the name of an audio resource bundled in `android/app/src/main/res/raw`; the setting is retained for incoming FCM calls.
- Add iOS call-waiting support, including UUID-targeted answer, end, hold, resume, and `swapCalls(targetCallId)` operations for two simultaneous CallKit calls.
- Expose the explicitly selected active call through the public client API and re-emit call collections when a tracked call changes state.
- Forward custom SIP headers supplied to `newCall()` in the React Native SDK's expected format.
- Add Android push-notification fallbacks when call notifications are unavailable, and declare the required foreground-service type for active calls.
- Add documentation for `pushWhenActive`, answered-elsewhere handling, Trickle ICE, and Android custom incoming ringtones.

### Bug Fixing

- Play and loop the Android incoming-call ringtone until the call is answered, rejected, ended, or dismissed. The SDK falls back to the device's selected phone ringtone when no valid app resource is configured.
- Preserve iOS CallKit answers that occur before React Native listeners attach during a VoIP-push cold launch, including the case where the app omits a PushKit token while the native token is already available.
- Prevent stale CallKit callbacks and subscription leaks after React re-renders or the active call changes.
- Handle repeated holds, call swaps, rejected pushes, malformed PushKit payloads, Focus/DND-filtered CallKit registrations, and a second incoming call without leaving ghost calls or stuck foreground flags.
- Harden session teardown and reconnection by serializing disposal, cancelling pending connection work, and waiting for socket cleanup before continuing.
- Clear stale fallback push actions and keep incoming-call handling available when notifications are disabled.

## [0.4.3] (2026-04-30)

### Bug Fixing

- **VoIP push always rebuilds the `TelnyxRTC` instance.** `SessionManager.handlePushNotification` now unconditionally disposes any prior client and runs `_connect()` afresh, so the new socket's URL bakes in THIS push's `voice_sdk_id`. Reusing a prior connection would cause the gateway to route this push's INVITE to whichever client announced with the new `voice_sdk_id` (i.e. a different connection), leaving us listening on the wrong socket until CallKit timed out.
- **Dropped the `loginFromStoredConfig()` fallback inside `TelnyxVoipClient.handlePushNotification`.** When SessionManager's push-driven `_connect()` didn't immediately reach `CONNECTED`, the fallback would create a second TelnyxRTC instance with no `voice_sdk_id` awareness. The gateway then `punt`-ed one of the parallel sessions, dropping the active call. SessionManager already loads stored credentials internally for the cold-launch path; the redundant fallback only created races.

### Dependencies

- Now requires `@telnyx/react-native-voice-sdk >= 0.4.5`, which removes the auto-reconnect on socket error/close that was triggering the multi-instance race. See the [voice-sdk 0.4.5 changelog](../package/CHANGELOG.md#045-2026-04-30) for details.

## [0.4.2] (2026-04-27)

### Bug Fixing

- `Call.dtmf()` now sends the full `dialogParams` payload on `telnyx_rtc.info` to match the Android Voice SDK's wire format (via `@telnyx/react-native-voice-sdk@0.4.4`).

## [0.4.1] (2026-04-27)

### Bug Fixing

- **Recover from stale TelnyxRTC client on incoming VoIP push.** `SessionManager.handlePushNotification` now calls `client.isFresh(30_000)` before reusing an existing client. If the socket has been silent past the threshold (typical after an iOS app freeze), the client is disposed, state is flipped to `DISCONNECTED`, and the push falls through to the full `_connect()` path so login runs with the new push's `voice_sdk_id`. This resolves the case where an answered call would hang on "connecting" until CallKit timed out, because `processVoIPNotification()` was being called on a socket that had silently died.
- Widened the reconnect-trigger state check in `handlePushNotification` to include `ERROR`, not only `DISCONNECTED`, so a push that arrives after a failed session re-establishes the connection instead of being dropped.

### Dependencies

- Now requires `@telnyx/react-native-voice-sdk >= 0.4.3`, which adds the `isFresh()` / `connectionIdleMs` API and auto-reconnects on unexpected socket errors. See the [voice-sdk 0.4.3 changelog](../package/CHANGELOG.md#043-2026-04-27) for details.

## [0.4.0] (2026-04-19)

### Enhancement

- **DTMF support.** Added `Call.dtmf(digits: string): Promise<void>` — sends DTMF tones on the current call as Verto `INFO` messages. Accepts a single digit (e.g. `"5"`) or a whole string (e.g. `"1234#"`). Valid characters are `0-9`, `A-D`, `*`, and `#`; anything else is silently dropped by the underlying SDK. Call state must be `ACTIVE` — will throw otherwise.

### Bug Fixing

- **Fixed `IllegalArgumentException: Could not find @ReactModule annotation in VoicePnBridgeModule` crash** on Android when the app is cold-started by a push notification action (Answer/Decline). React Native 0.79+ requires `@ReactModule(name = …)` on native modules that are looked up by class via `ReactContext.getNativeModule(Class)`. The annotation has been added to `VoicePnBridgeModule`, and the module name is now sourced from a single `NAME` constant.

### Dependencies

- Now requires `@telnyx/react-native-voice-sdk >= 0.4.2`, which fixes a bug where every `Call.dtmf()` invocation threw `Invalid DTMF response received` even though the tone was delivered. See the [voice-sdk 0.4.2 changelog](../package/CHANGELOG.md#042-2026-04-19) for details.

## [0.3.1] (2026-04-16)

### Bug Fixing

- Fixed stale `CONNECTED` state during background disconnect: `SessionManager.disconnect()` now emits `DISCONNECTED` before awaiting the underlying client teardown. Previously, observers (including the auto-reconnect logic in `TelnyxVoiceApp`) could read a stale `CONNECTED` value while the socket was being torn down, causing auto-reconnection to be skipped and subsequent `newCall()` attempts to fail with `Cannot make call when connection state is: DISCONNECTED` or `No connection exists. Please connect first.`
- Tracked calls are now cleared on disconnect. Previously, calls left in non-terminal states when the socket was torn down would accumulate across background/foreground cycles, since a dead socket never emits the `ENDED`/`FAILED` events that normally trigger per-call cleanup.

## [0.3.0] (2026-04-15)

### ⚠️ Breaking changes

- **`expo-router` is no longer a dependency of the SDK.** The SDK previously navigated the host app in a few places (`useAppStateHandler` on background disconnect, `CallKitHandler` after CallKit answer/end). Those calls have been removed — navigation is now exclusively the host app's responsibility.
  - **Migration for Expo consumers:** subscribe to `voipClient.connectionState$` and `voipClient.activeCall$` in your app and navigate there. Example:
    ```tsx
    useEffect(() => {
      const sub = voipClient.connectionState$.subscribe((state) => {
        if (state === TelnyxConnectionState.DISCONNECTED) {
          router.replace('/');
        }
      });
      return () => sub.unsubscribe();
    }, []);
    ```
  - `CallKitHandler` already exposed `onNavigateToDialer` / `onNavigateBack` callback props; those are now the only way to wire navigation.
  - The `navigateToLoginOnDisconnect` option on `useAppStateHandler` is retained in the type signature for source compatibility but no longer has any effect.
- **Bare React Native (non-Expo) projects are now supported.** Metro bundling no longer fails on missing `expo-router`; SDK-level behavior is identical for Expo and bare RN consumers.

### Enhancement

- **`react-native-url-polyfill` is now a direct dependency and auto-loaded** from the SDK entry point. Previously, apps running Hermes crashed on the second login attempt with `URLSearchParams.set is not implemented` because the SDK constructs the WebSocket URL via `URLSearchParams`, which is incomplete in Hermes. No action required from consumers.

## [0.2.0](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/commons-sdk-v0.2.0) (2026-04-01)

### Enhancement

- Upgraded low-level SDK dependency from `@telnyx/react-native-voice-sdk@0.4.0` to `@telnyx/react-native-voice-sdk@0.4.1`

### Bug Fixing

- Fixed push notification flags not being reset after call action execution, causing subsequent calls to be auto-answered

## [0.1.9](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.9) (2026-03-19)

### Enhancement

- Upgraded low-level SDK dependency from `@telnyx/react-native-voice-sdk@0.3.0` to `@telnyx/react-native-voice-sdk@0.4.0`
- Commons SDK version now propagates to the low-level SDK User-Agent via `sdkVersion` option
- Added hidden long-press button on status text to disable push notifications for debugging
- Disabled debug logging and call reports by default for production readiness

### Bug Fixing

- Fixed stale push notification state by clearing pending VoIP push data on call end
- Fixed User-Agent inconsistency — all WebSocket messages now use `ReactNative-{version}` format
- Fixed unnecessary JSON-RPC ACK messages (invite, answer, ringing) that were causing issues
- Fixed `telnyxCallControlId` ReferenceError on inbound calls in the low-level SDK

## [0.1.8](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.8) (2026-03-09)

### Bug Fixing

• Fixed duplicate CXProvider overwrite causing `CXEndCallAction` error 4 (unknownCallUUID) — guard `setupCallKit()` to prevent async `setupAutomatically()` from overwriting the provider created by `setupSynchronously()` during VoIP push handling
• Fixed intermittent audio loss on push notification calls — defer `CXAnswerCallAction.fulfill()` until `reportCallConnected()` when the WebRTC peer connection is ready
• Aligned iOS audio session handling with native Telnyx iOS SDK pattern (`RTCAudioSessionConfiguration.webRTC()` with `lockForConfiguration`/`unlockForConfiguration`)
• Fixed endCall not dismissing CallKit UI — check `endCall()` return value and fallback to `reportCallEnded()` when CXEndCallAction fails
• Fixed push notification answer crash when voipClient is not yet initialized — defer to `checkForInitialPushNotification()` instead of failing the call
• Added `voipClient.queueAnswerFromCallKit()` call when handling push notification answer for auto-answer on INVITE arrival
• Fixed call ENDED state not received by subscribers
• Added platform guards for iOS-only VoIP bridge methods on Android
• Fixed push data race condition in Expo apps

## [0.1.8-beta.1](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.8-beta.1) (2026-03-04)

### Bug Fixing

• Fixed duplicate CXProvider overwrite causing `CXEndCallAction` error 4 (unknownCallUUID) — guard `setupCallKit()` to prevent async `setupAutomatically()` from overwriting the provider created by `setupSynchronously()` during VoIP push handling
• Fixed intermittent audio loss on push notification calls — defer `CXAnswerCallAction.fulfill()` until `reportCallConnected()` when the WebRTC peer connection is ready
• Aligned iOS audio session handling with native Telnyx iOS SDK pattern (`RTCAudioSessionConfiguration.webRTC()` with `lockForConfiguration`/`unlockForConfiguration`)
• Fixed endCall not dismissing CallKit UI — check `endCall()` return value and fallback to `reportCallEnded()` when CXEndCallAction fails
• Fixed push notification answer crash when voipClient is not yet initialized — defer to `checkForInitialPushNotification()` instead of failing the call
• Added `voipClient.queueAnswerFromCallKit()` call when handling push notification answer for auto-answer on INVITE arrival

## [0.1.8-beta.0](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.8-beta.0) (2026-02-28)

### Bug Fixing

• Fixed push data race condition in Expo apps

## [0.1.7](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.7) (2026-02-20)

### Enhancement

• Added `TelnyxVoipClient.isLaunchedFromPushNotification()` static method to check if the app was cold-started from a push notification, allowing consumers to skip auto-login and avoid double-login races
• `createTelnyxVoipClient()` now returns a singleton — safe to call inside React component bodies without creating a new instance on every render
• Added `destroyTelnyxVoipClient()` to tear down the singleton when a fresh instance is needed
• `TelnyxVoiceApp` now automatically wires the `voipClient` on the CallKit coordinator on mount — consumers no longer need to manually call `setVoipClient()` at the correct component level

### Bug Fixing

• Fixed cold-start push notification failures caused by double-login race between user auto-login and SDK internal push login
• Fixed CallKit coordinator having no `voipClient` reference when user answered a call via CallKit before navigating to the correct screen
• Fixed `call_id` extraction in `checkForInitialPushNotification` — the double-nested path `pushData.metadata?.metadata?.call_id` never resolved, so the CallKit coordinator was bypassed on iOS
• Refactored `checkForInitialPushNotification` into `getAndroidPushData` and `getIOSPushData` helpers to reduce nesting and improve readability

### Deprecation

• `setVoipClient()` on `CallKitCoordinator` and `useCallKitCoordinator()` hook is now deprecated — `TelnyxVoiceApp` handles this automatically

## [0.1.7-beta.0](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.7-beta.0) (2026-02-18)

### Bug Fixing

• Fixed `call_id` extraction in `checkForInitialPushNotification` — the double-nested path `pushData.metadata?.metadata?.call_id` never resolved, so the CallKit coordinator was bypassed and all iOS push calls fell through to direct handling
• Refactored `checkForInitialPushNotification` into `getAndroidPushData` and `getIOSPushData` helpers to reduce nesting and improve readability

## [0.1.6](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.6) (2025-12-09)

### Enhancement

• Added Android native components to npm package for proper distribution
• Complete Android native integration support for Firebase messaging and call management

### Bug Fixing

• Fixed missing Android directory in npm package files array
• Resolved native component availability issues for Android integrations

## [0.1.5](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.5) (2025-12-08)

### Enhancement

• Updated to use @telnyx/react-native-voice-sdk@0.3.0 with advanced media events support

## [0.1.4](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.4) (2025-11-25)

### Enhancement

• Enhanced 4G/WiFi reconnection mechanism for better network handling
• iOS version integration improvements

## [0.1.3](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.3) (2025-11-20)

### Enhancement

• Fixed background answer functionality for iOS
• Added connecting state to Telnyx client
• Improved reconnection logic for Android using foreground service implementation

## [0.1.2](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.2) (2025-11-04)

### Enhancement

• Comprehensive package README with integration examples
• Documentation for credential-based and token-based authentication
• Native integration guides for Android (MainActivity) and iOS (AppDelegate)
• Examples for push notification setup
• Troubleshooting section

### Bug Fixing

• Package metadata and npm publishing configuration

## [0.1.1](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.1) (2025-11-02)

### Enhancement

• Initial npm package release
• Core VoIP client (`TelnyxVoipClient`)
• TelnyxVoiceApp component for React Native lifecycle management
• CallKit integration for iOS native call UI
• Android ConnectionService support
• Push notification handling (FCM for Android, APNs for iOS)
• Reactive state streams with RxJS
• Call management APIs (make, answer, hold, mute, transfer, hangup)
• Connection state management
• Call state machine
• Automatic reconnection logic
• Session management
• TypeScript type definitions

## [0.1.0](https://github.com/team-telnyx/react-native-voice-commons/releases/tag/0.1.0) (2025-11-01)

### Enhancement

• Initial development version
• Basic VoIP functionality
• Call management
• State management interfaces
