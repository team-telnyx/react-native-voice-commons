#!/usr/bin/env python3
"""Compile real push-lease methods with Foundation and exercise ownership on macOS.

Run: python3 scripts/test-ios-push-lease.py (requires swiftc).
This is host-side storage/synchronization coverage, not a CallKit/device test.
Methods are extracted unchanged except UserDefaults.standard is redirected to an
isolated suite. No React or CallKit stubs replace the production lease methods.
"""
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = (ROOT / "ios" / "CallKitBridge.swift").read_text()


def extract(signature):
    start = SOURCE.index(signature)
    body = SOURCE.index("{", start)
    depth = 0
    for index in range(body, len(SOURCE)):
        depth += (SOURCE[index] == "{") - (SOURCE[index] == "}")
        if depth == 0:
            return SOURCE[start:index + 1]
    raise RuntimeError(f"Unterminated Swift declaration: {signature}")


SIGNATURES = [
    "func clearPendingPushData(",
    "private func clearPendingPushKeysLocked(",
    "private func hasPendingPushData(",
    "private func pendingPushIdentitiesLocked(",
    "fileprivate func storePendingPushAction(",
    "func replacePendingPushAction(",
    "func clearPendingPushAction()",
    "fileprivate func writePendingVoipPush(",
    "private func recordPendingPushLeaseLocked(",
    "struct PendingPushSnapshot",
    "func pendingPushSnapshot()",
    "private func pendingPushLeaseExpiredLocked(",
    "func clearPendingVoipPush(ifMatches",
    "private func pendingCallId(",
    "private func callId(",
]
methods = "\n".join(extract(signature) for signature in SIGNATURES)
methods = methods.replace("UserDefaults.standard", "testDefaults")
program = '''import Foundation
import Dispatch
let suiteName = "telnyx-push-lease-test-" + UUID().uuidString
let testDefaults = UserDefaults(suiteName: suiteName)!
''' + extract("enum TelnyxPushLease") + '''
final class Lease {
    let pendingVoipPushLock = NSLock()
''' + methods + '''
}
let lease = Lease()
let a = "b6801c89-0451-4aa6-afd7-24b317da66a3"
let b = "15302e4a-5efc-40fd-aacb-a049360c1188"
let uuidB = "5c823fbb-4150-42e3-85fc-d6ce32880ed7"
func metadata(_ id: String) -> String {
    return "{\\"call_id\\":\\"" + id + "\\",\\"voice_sdk_id\\":\\"route-" + id + "\\"}"
}
func voip(_ id: String) -> String { return "{\\"payload\\":" + metadata(id) + "}" }
func reset() { testDefaults.removePersistentDomain(forName: suiteName) }
func write(_ id: String, owner: String? = nil) {
    lease.writePendingVoipPush(voip(id), metadata: metadata(id), ownerCallId: owner ?? id, pushCallId: id)
}
func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fatalError(message) }
}
func expectB() {
    let snapshot = lease.pendingPushSnapshot()
    expect(snapshot.action == "incoming_call", "B action missing")
    expect(snapshot.metadata == metadata(b), "B metadata missing")
    expect(snapshot.voipPush == voip(b), "B payload missing")
    expect(testDefaults.string(forKey: TelnyxPushLease.callKitUUIDKey) == uuidB, "B UUID missing")
}

// Valid aliases belong to a single lease; either alias may finish that flow.
reset(); write(b, owner: uuidB)
lease.clearPendingPushData(for: b.uppercased())
expect(lease.pendingPushSnapshot().metadata == nil, "Telnyx alias must clear its own lease")
write(b, owner: uuidB)
lease.clearPendingPushData(for: uuidB.uppercased())
expect(lease.pendingPushSnapshot().voipPush == nil, "CallKit alias must clear its own lease")
print("PASS: case-insensitive CallKit and Telnyx aliases")

// Reproduce a mixed snapshot left by older/split writers. A stale payload cannot
// authorize delete-all cleanup after B's owner and action have been published.
reset(); write(a)
testDefaults.set(metadata(b), forKey: TelnyxPushLease.metadataKey)
testDefaults.set(uuidB, forKey: TelnyxPushLease.callKitUUIDKey)
testDefaults.set(uuidB, forKey: TelnyxPushLease.ownerKey)
testDefaults.set(b, forKey: TelnyxPushLease.pushCallIdKey)
lease.clearPendingPushData(for: a)
expect(lease.pendingPushSnapshot().metadata == metadata(b), "A erased B through its old payload")
expect(testDefaults.string(forKey: TelnyxPushLease.callKitUUIDKey) == uuidB, "A erased B UUID")
print("PASS: old payload cannot authorize cleanup of a newer owner")

// Legacy snapshots without owner keys still must not mix the current action
// with an unrelated old payload or global UUID.
reset()
testDefaults.set(metadata(b), forKey: TelnyxPushLease.metadataKey)
testDefaults.set(voip(a), forKey: TelnyxPushLease.voipPushKey)
testDefaults.set(a, forKey: TelnyxPushLease.callKitUUIDKey)
lease.clearPendingPushData(for: a)
expect(lease.pendingPushSnapshot().metadata == metadata(b), "Legacy cleanup erased B")
print("PASS: legacy metadata takes precedence over stale slots")

// The action-only legacy writer must not retain a previous call's payload/UUID.
reset(); write(a)
lease.storePendingPushAction(metadata: metadata(b), ownerCallId: uuidB, pushCallId: b)
lease.clearPendingPushData(for: a)
expect(lease.pendingPushSnapshot().metadata == metadata(b), "Legacy writer lost B")
expect(lease.pendingPushSnapshot().voipPush == nil, "Legacy writer retained A payload")
print("PASS: action-only replacement releases foreign payload")

// Publishing B is one operation. Sequential completion/bridge cleanup for A
// cannot remove B, and consuming B's action does not prematurely drop its call.
reset(); write(a); write(b, owner: uuidB)
lease.clearPendingPushData(for: a)
expectB()
expect(!lease.clearPendingVoipPush(ifMatches: a), "Foreign conditional clear removed B")
lease.clearPendingPushAction()
expect(lease.pendingPushSnapshot().voipPush == voip(b), "Action consumption removed pending B")
expect(testDefaults.string(forKey: TelnyxPushLease.callKitUUIDKey) == uuidB, "Action consumption removed B UUID")
print("PASS: complete publication and action-consumption lifetime")

reset(); write(b, owner: uuidB)
testDefaults.set(Date().timeIntervalSince1970 - 601, forKey: TelnyxPushLease.issuedAtKey)
expect(lease.pendingPushSnapshot().voipPush == nil, "Expired lease survived")
write(b, owner: uuidB)
lease.clearPendingPushData(for: nil)
expect(lease.pendingPushSnapshot().metadata == nil, "Provider reset did not clear lease")
print("PASS: expiry and unconditional provider reset")

// Real Foundation/NSLock concurrency: regardless of which operation acquires
// the lock first, completing A while B is published must leave a coherent B.
for _ in 0..<1000 {
    reset(); write(a)
    let group = DispatchGroup()
    group.enter()
    DispatchQueue.global().async { write(b, owner: uuidB); group.leave() }
    group.enter()
    DispatchQueue.global().async { lease.clearPendingPushData(for: a); group.leave() }
    expect(group.wait(timeout: .now() + 5) == .success, "Lease operations deadlocked")
    expectB()
}
print("PASS: 1000 concurrent B-publication / A-cleanup rounds")
reset()
'''

with tempfile.TemporaryDirectory(prefix="telnyx-push-lease-") as directory:
    source = pathlib.Path(directory) / "LeaseTest.swift"
    executable = pathlib.Path(directory) / "lease-test"
    source.write_text(program)
    subprocess.run(["swiftc", str(source), "-o", str(executable)], check=True)
    result = subprocess.run([str(executable)], capture_output=True, text=True)
    print(result.stdout, end="")
    if result.returncode:
        raise RuntimeError(result.stderr)
