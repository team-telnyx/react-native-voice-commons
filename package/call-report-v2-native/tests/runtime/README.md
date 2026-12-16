# Actual RN/Hermes/JSI acceptance fixture

This is a **private local test application**, not another SDK or release target.
It does not use Jest mocks, SIP credentials, the public backend, or a Metro server.
Both platforms load a platform-specific embedded Metro bundle, create the real
Nitro hybrid, reject a stale call lease, invalid state enum, wrong-type stats and
malformed JSON, then submit a valid observation on the same owner. The success
marker is `RN_V2_JSI_PASS rejected=4 valid_same_owner=1 process_survived=true`.

Set these paths to existing local checkouts/candidates:

- `TELNYX_V2_RN_HOST`: RN0.79.6/Nitro0.16 host (the existing KMP native spike).
- `TELNYX_V2_RN_COMPANION`: this `call-report-v2-native` directory.
- `TELNYX_V2_XCFRAMEWORK`: exact local candidate framework/XCFramework (the
  companion podspec now defaults to published `TelnyxSharedModule` 0.2.7; this
  env var opts that fixture back into a local candidate).

Generate the Android and iOS bundles with Node22 and the host's existing Metro:

```sh
node "$TELNYX_V2_RN_COMPANION/tests/runtime/bundle.cjs" android
node "$TELNYX_V2_RN_COMPANION/tests/runtime/bundle.cjs" ios
```

The runBuild fixture includes **both** project root and fixture in watchFolders;
raw Metro `runBuild` does not perform `loadConfig`'s project-root normalization.

## Android

Publish the five shared Android target candidate artifacts into an **isolated local
Maven directory** (API, core, contract, transport-ws and shared-foundation). The
fixture's local repository is POM-only to use the Android-target dependency closure.
From the existing host's `android/` directory, build:

```sh
./gradlew -I "$TELNYX_V2_RN_COMPANION/tests/runtime/include.gradle" \
  :v2-runtime-probe:assembleDebug -PtelnyxV2Local=true -PnewArchEnabled=false \
  -PreactNativeArchitectures=arm64-v8a -Dmaven.repo.local=/tmp/rn-v2-finish-maven
```

The fixture deliberately uses RN's **legacy host architecture**, with actual JSI;
`newArchEnabled=false` must also configure Nitro's native package metadata. Mixing
an old-architecture host with a TurboModule-only Nitro build makes the module
unavailable and is not a transport defect. This fixture does not establish the
separate New Architecture application boot path.

Install the APK on a dedicated arm64 emulator, launch
`com.telnyx.v2jsiprobe/.MainActivity`, and inspect that process's logcat (no `logcat -c`,
no unbounded log stream). Record the PASS marker **and a surviving app PID**.

## iOS

From `ios/`, create the disposable project and install cached local pods:

```sh
ruby create-project.rb
pod install --no-repo-update
xcodebuild -workspace V2Probe.xcworkspace -scheme V2Probe -configuration Debug \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath /tmp/rn-v2-jsi-ios-build -jobs 2 \
  CODE_SIGNING_ALLOWED=NO ARCHS=arm64 ONLY_ACTIVE_ARCH=YES GCC_GENERATE_DEBUGGING_SYMBOLS=NO
```

Use a time limit around all build/device commands. Install the resulting app with
`simctl install`, launch with `--stdout`/`--stderr` files (never `--console`), then
read the files/short historical logs and check the same PASS marker.

Pod installation must consume a **relative** vendored framework pattern. The
companion podspec creates an ignored `LocalArtifacts/` symlink to the explicit
candidate and refuses to overwrite a non-symlink artifact. The private companion
uses numeric0.0.0 so ordinary CocoaPods development-pod resolution does not exclude
a prerelease. Nothing is published or enabled in existing V1-only hosts.

Native build/CMake/Pods/bundles/Xcode products are ignored and excluded from the
parent SDK's npm archive. Preserve logs and final APK/AAR/app evidence before
reclaiming completed generated intermediates on this disk-constrained machine.
