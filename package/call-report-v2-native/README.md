# Call report V2 bridge for React Native

This companion is source/codegen only, consuming the published shared module
0.2.7 (`TelnyxSharedModule` pod / JitPack `com.github.team-telnyx.telnyx-shared-module:observability-*`),
which exposes the V2 bridge API. A local candidate XCFramework can still be
opted into via `TELNYX_V2_XCFRAMEWORK`. No release, package publication, or
new dependency version for existing voice-SDK consumers is performed here.

## Composition

The voice SDK exports `CallReportV2Client` and the finite `V2Fact` union. Apps explicitly
install this local companion plus Nitro Modules 0.16.0 (RN >=0.76). Construct a client
with `nativeClientKey`, `sdkInstanceId`, login type, and capture-only/enable options,
then pass it as `ClientOptions.callReportV2`. Omitting it preserves V1-only hosts;
Nitro is lazy-loaded only when `CallReportV2Client` is constructed.

Native adapters adopt `AndroidV2BridgeFactory.registry` / `AppleV2BridgeFactory.registry`.
An OS handler can configure that **same process registry** before JS starts, with the
same immutable tuple (actual voice package version, `react-native` flavor, OS version,
environment, IDs, options). Identical configuration returns the same opaque session
handle; conflicts reject. The first JS Call for an ID adopts an existing native call handle; a subsequent actual
Call for that same ID rotates its lease, while real
peer creation emits a typed fact to reset only replacement-peer metrics baselines.
Engine/component detach never calls shutdown. Explicit `shutdown()` invalidates the
session generation and all old handles. No reducer, socket, or replay queue exists in JS.

## Packaging

- Android: JitPack `com.github.team-telnyx.telnyx-shared-module:observability-api:0.2.7`
  (plus `observability-contract` for direct contract imports; core, proto,
  `observability-transport-ws` and `shared-foundation` arrive transitively).
- iOS: published `TelnyxSharedModule` pod 0.2.7 by default. Opt-in local
  override: set `TELNYX_V2_XCFRAMEWORK` to a candidate
  `TelnyxSharedModule.xcframework` when installing the pod. Missing candidate
  linkage under the override fails explicitly; the pod never silently falls
  back between the two sources. The app must link one shared artifact, not
  separately renamed copies of its registry.
- `npm run generate` regenerates Nitro source using 0.16.0. The script normalizes
  Node26's renamed `Dirent.parentPath` in-process; it does not modify the generator.

The internal Nitro method transports JSON **strings**, preserving NUL escapes.
Native UTF-8 input is capped at 256KiB **before parsing** and admission is limited to
60 data / 64 ordinary process-wide operations **before async task creation**, with
a separate bounded 64 explicit-shutdown lane that cannot be starved by context floods. The typed facade also
caps outstanding operations. Entire fact batches validate before shared side effects;
KMP separately enforces 100 facts, conservative logical byte limits, finite numbers,
canonical enums, scoped handles and timestamps. No credentials are captured as facts.

## Actual SDK hooks and verification

Configured credential selection, per-Connection voice/server IDs, login
`sdk_instance_id`, incoming/outgoing initial and subsequent call state, actual peer
creation, 1Hz WebRTC snapshots, and final stats-before-peer-close are hooked. Final
stats have a 500ms timeout and request a fresh final snapshot after pending periodic
stats; JS/native commands have a 3s deadline and V2 cannot hold peer close beyond 2s; duplicate terminal calls are ignored and old peers cannot
close or contaminate replacements. A terminal observation has one reserved per-call
slot; rejected or deadline-exceeded terminal delivery shuts down V2 fail closed.
V1 reporting stays independent.

### Device observer

Android V2 observes audio device inventory and, on Android 12 and later, the selected
communication output. It announces the call microphone and any known output when a
call starts, and reports output changes in the media records of active calls.
Reports contain session-local IDs and generic device categories. Product names and
hardware addresses are never collected. The reported inventory is capped at 32 devices.
The observer leaves audio routing, focus, and communication mode untouched.

### Native push families bridge (pinned contract extension)

The facade exposes one reporting method per native push family (`push_notification`,
`call_notification`, `push_attachment`, `call_action`, `push_registration`,
`push_diagnostic`). JS validates the pinned contract vocabulary (OS-callback-only
`received`, no `dismissed` on `ios_callkit`, nonnegative durations, object-only
`extra`) and hands each observation to the bridge as a single
`{ kind: 'nativePush', family, payload, timestamp }` record. The adapters forward it
to the shared KMP bridge with one assumed extension:

- Kotlin: `V2BridgeFacts.nativePush(family, payloadJson, timestamp)`
- Swift: `V2BridgeFacts.shared.nativePush(name:family, json:payloadJson, timestamp:)`

The payload JSON is exactly the shared contract's typed payload
(`NativePushPayloads.kt`), so the KMP-side decoder (`NativePushEvents.decode`)
remains the single source of wire truth. If the candidate bridge exposes a different
surface for push families, these two call sites are the only ones to align. The
commons SDK (push owners: FCM service on Android, PushKit/CallKit on iOS) reports the
observed boundaries through these hooks with one push id per delivery, correlated to
the resulting call by call id; unlinked observations carry no fabricated correlation.

Tests include typed facade/adoption/UTF8/admission boundaries, actual SDK Call final
stats/timeout/replacement regressions, and a native iOS simulator command-processor
probe (`tests/main.swift`) against the actual KMP framework. Native generated Swift
and Kotlin adapter compilation and JNI/C++ syntax validation are separate evidence.
The native probe is **not a React Native JS-runtime test**.

Remaining validation: New Architecture host coverage and real pre-JS
OS ingress through a real push, real SIP/media/backend acceptance, complete event and
stats-extraction parity, resource overhead, and wider consumer app/autolink configurations.
SDK-created, application state, socket start/open/close/error, sanitized signaling,
login-ready and gateway observations are wired in this local host slice. Detailed
peer setup/device/console/audio-route event coverage remains incomplete. Baseline whole-SDK TypeScript errors in trickle-event narrowing and
`webrtc-reporter.ts` are separate from the strict new facade/spec checks.

## Local verification record (2026-11-04)

- Strict facade/spec TypeScript passed. Whole SDK tests: 31 suites / 350 tests passed
  before the final seven adversarial additions; the changed V2 suites then passed all
  14 tests. Baseline trickle-event/RTCStatsReport whole-SDK type errors remain.
- Current generated Kotlin/autolink provider + adapter compiled with Kotlin1.9.23,
  real RN0.79.6/Nitro0.16 classes and rebuilt candidate shared outputs.
- Generated Swift spec + Nitro implementation typechecked against actual built
  NitroModules and the rebuilt shared framework.
- Simulator native processor probe passed adoption, actual repeated-call lease
  replacement, original timestamps, NUL/emoji, whole-batch rejection, UTF8 limits,
  admission limits, shutdown under saturated ordinary controls, stale handles and
  typed call_started options. It does not execute RN JS/JSI.
- Actual generated JNI/C++ arm64 syntax checked against RN/fbjni/Nitro headers.

The per-facade active identity map is bounded to 256 call IDs and retires only the
matching handle after a successfully submitted callEnded; exhaustion
rejects new telemetry identities without changing SDK call operation. Real engine
adoption and mobile runtime dependency packaging still need acceptance validation.

## Continuation verification (2026-11-04)

Local only: no client SDK PRs opened, no commits pushed, no packages published.

- The facade now serializes native command execution (not merely Promise admission),
  so credential changes, signaling context, call leases and observations cannot be
  reordered by concurrent native dispatchers. Shutdown retains its independent lane.
  A configure that completes after the JS deadline explicitly reclaims its late handle.
- Actual `Connection` constructor receives the owner before connecting, preserving
  synchronous start/open callbacks. Sent signaling is observed only after native send
  succeeds; the same transmitted `sdk_instance_id` is captured. Whole signaling frames
  are parsed and sanitized inside KMP before capture/console, not in a second JS codec.
- Explicit disconnect suspends telemetry; transport recovery does not. Reconnect
  configures the current account before resuming and a generation check prevents a
  late authentication callback from undoing an explicit disconnect.
- AppState subscription reports actual foreground/background transitions and is
  removed on explicit disconnect. Synchronous native `getStats` failures no longer
  escape call teardown. Existing final-snapshot/old-peer/timeout regressions remain.
- Generated Nitro sources regenerated with Nitro0.16. Kotlin source + generated
  bindings compile against the candidate; Swift command processor typechecks and
  runs on the iOS simulator, including native sanitizer password-redaction coverage.
- Local Maven candidate target artifacts are isolated under
  `/tmp/rn-v2-finish-maven`. Android consumes target-specific POMs, avoiding a
  same-process AGP8.7.3/8.8.2 composite-plugin conflict and unpublished root metadata.
- New `.npmignore` excludes native build/CMake/local-binary outputs even when this
  private companion is archived inside the parent SDK package.

Evidence logs: `/tmp/rn-v2-finish-tests.log`, `rn-v2-finish-typecheck.log`,
`rn-v2-finish-kotlin.log`, `rn-v2-finish-native-probe-build.log`,
`rn-v2-finish-native-probe-run.log`, `rn-v2-full-assemble-online.log`, and
`rn-v2-finish-pack.json` (all under `/tmp`). Exact final outcomes are recorded below.

Final verification outcomes:

- **32 Jest suites / 364 tests pass** across the complete voice SDK.
- Strict facade + Nitro spec TypeScript pass; Nitro0.16 regeneration passes.
- Full **arm64 Android AAR assemble passes**, including real generated C++/JNI,
  prefab linking, native Kotlin and Android packaging. Archive inspection verifies
  the generated spec/implementation/package classes and only the companion-owned
  `libTelnyxCallReportV2RN.so`; RN/Nitro supply their own dependency libraries.
- Updated Swift command processor compiles and its simulator executable passes:
  native registry adoption, stale leases, invalid batch atomicity, NUL/emoji,
  admission limits, credential redaction and original callback login timing.
- Actual **npm pack dry-run passes** on official Node22: 75 archive entries,
  native/codegen/autolink sources included, no build/CMake/local binary outputs.
  The host Node26/npm11 `Exit handler never called` failure is tooling-specific;
  no global Node/npm configuration was changed.
- `git diff --check` clean. Tracked files remain 467 (no tracked deletions);
  all new source/codegen/runtime-test files remain local/untracked, not discarded.

Not proven by these checks: RN New Architecture host boot, real pre-JS push ingress,
real SIP/media calls/backend rendered
reports, full detailed peer/audio/device/console event parity and resource overhead.
The native simulator processor is not mislabeled as an RN JS runtime test. This
local work does not enable V2 for existing published V1-only consumers.

## Real JSI consumer acceptance (2026-11-04, completed)

- **Android RN0.79.6/Hermes/Nitro0.16 app built, installed and passed on emulator5556.**
  Native log marker: `RN_V2_JSI_PASS rejected=4 valid_same_owner=1 process_survived=true`.
  A surviving PID was independently checked after the marker.
- **iOS RN0.79.6/Hermes/Nitro0.16 full CocoaPods consumer built, installed and passed**
  on the iPhone17Pro simulator. The same four rejection cases and subsequent valid
  same-owner operation pass through the actual generated Swift/C++ JSI bridge.
  Info-level unified logging records the PASS marker; a surviving PID was checked.
- Real iOS execution exposed a process abort missed by native-only tests: Nitro0.16
  cannot propagate a synchronous Swift throw through its generated C++ thunk.
  `HybridTelnyxCallReportV2.execute` now catches malformed-input/admission errors and
  returns `Promise.rejected(withError:)`. Async validation failures already reject.
  The exact fixed adapter recompiled and the full real-runtime probe then passed.
- Real CocoaPods resolution also exposed and fixed absolute vendored-framework
  patterns and prerelease local-version resolution. The pod now consumes an ignored
  **relative** candidate symlink and the private companion uses numeric0.0.0.
- Both fixtures deliberately use legacy RN hosts with **actual JSI**, not Jest mocks.
  Nitro's build architecture flag must match its host. New Architecture application
  boot remains distinct acceptance work; this does not mislabel a legacy-host test.
- SDK verification is now **32 suites / 364 tests passing**, including failed-auth
  queue fencing, late-configure owner reclamation, original state/final stats,
  synchronous native stats failure, explicit-disconnect resume cancellation, and
  early server-confirmed session identity before clientReady/gateway events.

Reproducible private fixture: `tests/runtime/README.md`. Additional evidence:
`/tmp/rn-v2-jsi-android.log`, `/tmp/rn-v2-jsi-ios-runtime-fixed.log`,
`/tmp/rn-v2-jsi-ios-build5.log` (exact fixed adapter), and
`/tmp/rn-v2-jsi-ios-pods.log`. Final APK `/tmp/rn-v2-jsi-probe.apk`, own-JNI-only AAR
`/tmp/rn-v2-final.aar`, and simulator app `/tmp/rn-v2-jsi-ios-app.app` were preserved
before reclaiming regenerable compiler products. Probe apps were stopped after
recording process survival. No foreground Metro/build/log stream remains.
