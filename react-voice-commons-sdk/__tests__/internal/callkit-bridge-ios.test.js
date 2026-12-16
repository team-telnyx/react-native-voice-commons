const fs = require('fs');
const path = require('path');

const swiftSource = fs.readFileSync(
  path.join(__dirname, '..', '..', 'ios', 'CallKitBridge.swift'),
  'utf8'
);
const objectiveCSource = fs.readFileSync(
  path.join(__dirname, '..', '..', 'ios', 'CallKitBridge.m'),
  'utf8'
);

function extractFunction(signature) {
  const start = swiftSource.indexOf(signature);
  if (start < 0) {
    throw new Error(`Unable to locate ${signature} in CallKitBridge.swift`);
  }

  const bodyStart = swiftSource.indexOf('{', start);
  if (bodyStart < 0) {
    throw new Error(`Unable to locate body for ${signature}`);
  }

  let depth = 0;
  for (let index = bodyStart; index < swiftSource.length; index += 1) {
    const char = swiftSource[index];
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return swiftSource.slice(start, index + 1);
      }
    }
  }

  throw new Error(`Unable to parse body for ${signature}`);
}

function countOccurrences(source, token) {
  return (source.match(new RegExp(token, 'g')) || []).length;
}

function sliceBetween(source, startToken, endToken) {
  const start = source.indexOf(startToken);
  if (start < 0) {
    throw new Error(`Unable to find start token: ${startToken}`);
  }

  const end = source.indexOf(endToken, start);
  if (end < 0) {
    throw new Error(`Unable to find end token after ${startToken}: ${endToken}`);
  }

  return source.slice(start, end + endToken.length);
}

function createSerialExecutor() {
  let tail = Promise.resolve();

  return (operation) => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
}

const reportAndEndWatchdogCall = extractFunction('fileprivate func reportAndEndWatchdogCall(');
const handleMissedCallPushIfNeeded = extractFunction('public func handleMissedCallPushIfNeeded(');
const endAction = extractFunction(
  'public func provider(_ provider: CXProvider, perform action: CXEndCallAction)'
);
const handleVoipPush = extractFunction('@objc public func handleVoipPush(');
const answerAction = extractFunction(
  'public func provider(_ provider: CXProvider, perform action: CXAnswerCallAction)'
);
const answerCall = extractFunction('@objc func answerCall(');
const handleIncomingVoipPush = extractFunction('@objc public func handleVoipPush(');
const setupCallKit = extractFunction('private func setupCallKit()');
const reportCallConnected = extractFunction('@objc func reportCallConnected(');
const didActivate = extractFunction(
  'public func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession)'
);
const activateWebRTCAudio = extractFunction('fileprivate func activateWebRTCAudio(');
const enableForCallKit = extractFunction('fileprivate func enableWebRTCAudioForCallKitSession(');
const verifyAudio = extractFunction('fileprivate func verifyAudioAfterConnection(');
const didDeactivate = extractFunction(
  'public func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession)'
);
const providerDidReset = extractFunction('public func providerDidReset(');
const performIncomingRegistrationIfOwned = extractFunction(
  'fileprivate func performIncomingRegistrationIfOwned('
);
const invalidateIncomingRegistration = extractFunction(
  'fileprivate func invalidateIncomingRegistration('
);

describe('iOS CallKitBridge audio lifecycle', () => {
  it('reports CallKit audio activation, its result and interruptions to JS', () => {
    expect(swiftSource).toContain('"CallAudioEvent",\n            ]');
    expect(setupCallKit).toContain('AVAudioSession.interruptionNotification');
    expect(didActivate).toContain('"callkit_audio_activation", fields: ["active": true]');
    expect(didDeactivate).toContain('"callkit_audio_activation", fields: ["active": false]');
    for (const body of [activateWebRTCAudio, enableForCallKit]) {
      expect(body).toContain('activationError = error');
      expect(body.indexOf('emitAudioActivationResult(')).toBeGreaterThan(
        body.indexOf('unlockForConfiguration()')
      );
    }
    expect(didDeactivate).toContain('error: deactivationError');
  });

  it('does not reset audio when CallKit is already installed', () => {
    const providerGuard = setupCallKit.indexOf('guard callKitProvider == nil');
    const initialDisable = setupCallKit.indexOf('isAudioEnabled = false');

    expect(providerGuard).toBeGreaterThanOrEqual(0);
    expect(initialDisable).toBeGreaterThan(providerGuard);
  });

  it('verifies audio once after connecting, for answered and outgoing calls alike', () => {
    // VSDK-1396: answered calls fail the same way as outgoing ones, so the deferred-answer
    // branch must not skip verification.
    const fulfilledIndex = reportCallConnected.indexOf('pendingAction.fulfill()');
    const verifyIndex = reportCallConnected.indexOf(
      'manager.verifyAudioAfterConnection(for: uuid)'
    );

    expect(fulfilledIndex).toBeGreaterThanOrEqual(0);
    expect(verifyIndex).toBeGreaterThan(fulfilledIndex);
    expect(countOccurrences(reportCallConnected, 'verifyAudioAfterConnection')).toBe(1);
    expect(reportCallConnected).not.toContain('} else {');
  });

  it('hands every CallKit activation to WebRTC without depending on its own setActive', () => {
    expect(didActivate).toContain('setCallKitAudioSessionActive(true)');
    expect(didActivate).toContain('enableWebRTCAudioForCallKitSession(audioSession');
    expect(didActivate).not.toContain('activateWebRTCAudio(');
    // A pending connected-call verification must survive activation.
    expect(didActivate).not.toContain('advanceAudioLifecycleGeneration');

    // WebRTC is told about the activation first and unconditionally: it clears a stale
    // interruption, which otherwise keeps capture stopped.
    const didActivateIndex = enableForCallKit.indexOf('audioSessionDidActivate(audioSession)');
    const lockIndex = enableForCallKit.indexOf('lockForConfiguration()');
    expect(didActivateIndex).toBeGreaterThanOrEqual(0);
    expect(lockIndex).toBeGreaterThan(didActivateIndex);
    expect(enableForCallKit).not.toContain('if activationSucceeded');
    expect(enableForCallKit).not.toContain('if !wasAudioEnabled');

    // Audio is enabled whatever the bookkeeping setActive call returns.
    const catchIndex = enableForCallKit.indexOf('} catch {');
    const enableIndex = enableForCallKit.indexOf('rtcAudioSession.isAudioEnabled = true');
    expect(catchIndex).toBeGreaterThanOrEqual(0);
    expect(enableIndex).toBeGreaterThan(catchIndex);
  });

  it('tracks whether CallKit currently owns an active audio session', () => {
    expect(didDeactivate).toContain('setCallKitAudioSessionActive(false)');
    expect(providerDidReset).toContain('setCallKitAudioSessionActive(false)');
  });

  it('waits for CallKit activation before activating the session itself', () => {
    const passedIndex = verifyAudio.indexOf('audio verification passed');
    const callKitActiveIndex = verifyAudio.indexOf('self.isCallKitAudioSessionActive()');
    const retryIndex = verifyAudio.indexOf(
      'attempt < TelnyxCallKitManager.audioVerificationMaxAttempts'
    );
    const fallbackIndex = verifyAudio.indexOf('self.activateWebRTCAudio(');

    expect(passedIndex).toBeGreaterThanOrEqual(0);
    expect(callKitActiveIndex).toBeGreaterThan(passedIndex);
    expect(retryIndex).toBeGreaterThan(callKitActiveIndex);
    expect(fallbackIndex).toBeGreaterThan(retryIndex);
    expect(verifyAudio).toContain(
      'self.verifyAudioAfterConnection(for: callUUID, attempt: attempt + 1)'
    );
    // Repairing a CallKit-activated session goes through the CallKit path, not a new activation.
    expect(verifyAudio.slice(callKitActiveIndex, retryIndex)).toContain(
      'self.enableWebRTCAudioForCallKitSession('
    );
  });

  it('does not report audio enabled when activation fails', () => {
    expect(activateWebRTCAudio).toContain('var activationSucceeded = false');
    expect(activateWebRTCAudio).toContain('if activationSucceeded {');
    expect(activateWebRTCAudio).toContain('} else if !wasAudioEnabled {');
    expect(activateWebRTCAudio).toContain('if activationSucceeded && !wasAudioEnabled');
  });
});

describe('iOS CallKitBridge PushKit watchdog handling', () => {
  it('reports exactly one placeholder call, ends it, cleans state, then completes', () => {
    expect(countOccurrences(reportAndEndWatchdogCall, 'reportNewIncomingCall')).toBe(1);
    expect(reportAndEndWatchdogCall).toContain('"watchdogPlaceholder": true');

    const reportIndex = reportAndEndWatchdogCall.indexOf('reportNewIncomingCall');
    const endIndex = reportAndEndWatchdogCall.indexOf(
      'reportCall(with: callUUID, endedAt: Date(), reason: endedReason)'
    );
    const cleanupIndex = reportAndEndWatchdogCall.indexOf(
      'activeCalls.removeValue(forKey: callUUID)'
    );
    const completionIndex = reportAndEndWatchdogCall.indexOf('completion?()');

    expect(reportIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(reportIndex);
    expect(cleanupIndex).toBeGreaterThan(endIndex);
    expect(completionIndex).toBeGreaterThan(cleanupIndex);
  });

  it('routes malformed or missing call_id through failed placeholder cleanup only', () => {
    expect(countOccurrences(handleVoipPush, 'reportNewIncomingCall')).toBe(1);

    const malformedBranch = sliceBetween(
      handleVoipPush,
      'guard let callIdString = callId, let callUUID = UUID(uuidString: callIdString) else {',
      'return'
    );
    const storeIndex = handleVoipPush.indexOf('self.storePendingVoipPush(');
    const malformedReturnIndex = handleVoipPush.indexOf(
      'return',
      handleVoipPush.indexOf('source: "malformed_push_watchdog"')
    );

    expect(malformedBranch).toContain('reportAndEndWatchdogCall(');
    expect(malformedBranch).toContain('callUUID: UUID()');
    expect(malformedBranch).toContain('source: "malformed_push_watchdog"');
    expect(malformedBranch).toContain('endedReason: .failed');
    expect(malformedBranch).toContain('completion: completion');
    expect(malformedBranch).not.toContain('UserDefaults.standard.set');
    expect(malformedBranch).not.toContain('emitCallEvent');
    expect(storeIndex).toBeGreaterThan(malformedReturnIndex);
  });

  it('keeps missed-call duplicate suppression behind PushKit report/end satisfaction', () => {
    expect(countOccurrences(handleMissedCallPushIfNeeded, 'reportNewIncomingCall')).toBe(1);

    const duplicateBranch = sliceBetween(
      handleMissedCallPushIfNeeded,
      'if hasProcessedMissedCall(id: missedCallId) {',
      'return true'
    );
    const collisionBranch = sliceBetween(
      handleMissedCallPushIfNeeded,
      'guard activeSource == "missed_call_push" else {',
      'return true'
    );
    const activeBranch = sliceBetween(
      handleMissedCallPushIfNeeded,
      'reportAndEndWatchdogCall(\n                    callUUID: UUID(),\n                    callerName: callerName,\n                    callerNumber: callerNumber,\n                    payload: payload,\n                    source: "missed_call_active_watchdog"',
      'return true'
    );

    expect(duplicateBranch).toContain('source: "missed_call_duplicate_watchdog"');
    expect(duplicateBranch).toContain('reportAndEndWatchdogCall(');
    expect(duplicateBranch).not.toContain('completion?()');

    expect(collisionBranch).toContain('markMissedCallProcessed(id: missedCallId)');
    expect(collisionBranch).toContain('source: "missed_call_collision_watchdog"');
    expect(collisionBranch).toContain('reportAndEndWatchdogCall(');
    expect(collisionBranch).not.toContain('completion?()');

    expect(activeBranch).toContain('reportAndEndWatchdogCall(');
    expect(activeBranch).toContain('finishMissedCall()');
  });

  it('reports a matched missed-call push before ending and clearing the original call', () => {
    const matchingIncomingPushBranch = sliceBetween(
      handleMissedCallPushIfNeeded,
      'if activeSource == "push_notification" || activeSource == "terminated_app_push"',
      'return true'
    );
    const finishMissedCall = sliceBetween(
      handleMissedCallPushIfNeeded,
      'let finishMissedCall = {',
      'if let activeCall = activeCalls[callUUID] {'
    );
    const watchdogReportIndex = matchingIncomingPushBranch.indexOf('reportAndEndWatchdogCall(');
    const registrationInvalidationIndex = matchingIncomingPushBranch.indexOf(
      'invalidateIncomingRegistration(callUUID)'
    );
    const originalFinishIndex = matchingIncomingPushBranch.indexOf('finishMissedCall()');

    expect(registrationInvalidationIndex).toBeGreaterThanOrEqual(0);
    expect(watchdogReportIndex).toBeGreaterThanOrEqual(0);
    expect(registrationInvalidationIndex).toBeLessThan(watchdogReportIndex);
    expect(matchingIncomingPushBranch).toContain('callUUID: UUID()');
    expect(matchingIncomingPushBranch).toContain('source: "missed_call_matched_watchdog"');
    expect(matchingIncomingPushBranch).toContain('endedReason: .remoteEnded');
    expect(originalFinishIndex).toBeGreaterThan(watchdogReportIndex);
    expect(matchingIncomingPushBranch).not.toContain('completion: completion');
    expect(matchingIncomingPushBranch).not.toContain('markMissedCallProcessed');

    expect(finishMissedCall).toContain(
      'callKitProvider.reportCall(with: callUUID, endedAt: Date(), reason: .remoteEnded)'
    );
    expect(finishMissedCall).toContain('self.activeCalls.removeValue(forKey: callUUID)');
    expect(finishMissedCall).toContain('self.clearPendingPushData(for: callId)');
    expect(countOccurrences(finishMissedCall, 'completion\\?\\(\\)')).toBe(1);
  });

  it('fails placeholder answer actions instead of emitting normal RN answer events', () => {
    const placeholderIndex = answerAction.indexOf('"watchdogPlaceholder"');
    const failIndex = answerAction.indexOf('action.fail()');
    const emitIndex = answerAction.indexOf('emitCallEvent');

    expect(placeholderIndex).toBeGreaterThanOrEqual(0);
    expect(failIndex).toBeGreaterThan(placeholderIndex);
    expect(emitIndex).toBeGreaterThan(failIndex);
  });
});

describe('iOS CallKitBridge call waiting contract', () => {
  it('checks and clears a pending VoIP push as one locked step', () => {
    const clear = extractFunction('func clearPendingVoipPush(ifMatches callId: String)');
    const write = extractFunction('fileprivate func writePendingVoipPush');

    expect(clear).toContain('pendingVoipPushLock.lock()');
    expect(clear.indexOf('caseInsensitiveCompare')).toBeLessThan(
      clear.indexOf('removeObject(forKey: "pending_voip_push")')
    );
    expect(write).toContain('pendingVoipPushLock.lock()');
    // Every write must take the lock, or a push could land between the check and the delete.
    expect(swiftSource.match(/\.set\([^\n]*forKey: "pending_voip_push"\)/g)).toHaveLength(1);
    expect(write).toContain('forKey: "pending_voip_push"');
  });

  it('allows two one-call groups and advertises holding', () => {
    expect(swiftSource).toContain('configuration.maximumCallGroups = 2');
    expect(swiftSource).toContain('configuration.maximumCallsPerCallGroup = 1');
    expect(swiftSource).toContain('callUpdate.supportsHolding = true');
  });

  it('keeps answer and held actions keyed by UUID', () => {
    expect(swiftSource).toContain('LockedDictionary<UUID, CXAnswerCallAction>');
    expect(swiftSource).toContain('heldActionsAwaitingSignaling = LockedDictionary<UUID, Bool>');
    expect(swiftSource).toContain('pendingAnswerActions.removeValue(forKey: uuid)');
    expect(swiftSource).toContain('heldActionsAwaitingSignaling.removeValue(forKey: uuid)');
  });

  it('rejects programmatic answers before submitting a transaction for an unknown UUID', () => {
    const registrationGuard = answerCall.indexOf('guard manager.isCallKitRegistered(uuid)');
    const transaction = answerCall.indexOf('CXAnswerCallAction(call: uuid)');

    expect(objectiveCSource).toContain('RCT_EXTERN_METHOD(isCallRegistered:');
    expect(registrationGuard).toBeGreaterThanOrEqual(0);
    expect(transaction).toBeGreaterThan(registrationGuard);
    expect(answerAction).toContain('guard isCallKitRegistered(action.callUUID)');
  });

  it('persists PushKit data only after CallKit accepts incoming registration', () => {
    const errorBranch = sliceBetween(handleIncomingVoipPush, 'if let error = error {', '} else {');
    const successStart = handleIncomingVoipPush.indexOf('} else {');
    const persistIndex = handleIncomingVoipPush.indexOf('self.storePendingVoipPush(');
    const registrationIndex = handleIncomingVoipPush.indexOf(
      'callKitManager.markCallKitRegistered(callUUID)'
    );

    expect(errorBranch).toContain('clearPendingPushData(for: callUUID.uuidString)');
    expect(errorBranch).not.toContain('storePendingVoipPush');
    expect(registrationIndex).toBeGreaterThan(successStart);
    expect(persistIndex).toBeGreaterThan(registrationIndex);
    expect(persistIndex).toBeGreaterThan(successStart);
  });

  it('does not revive an ended push when incoming registration completes late', () => {
    const tokenCreationIndex = handleIncomingVoipPush.indexOf(
      'let registrationToken = UUID().uuidString'
    );
    const tokenStorageIndex = handleIncomingVoipPush.indexOf(
      '"incomingRegistrationToken": registrationToken'
    );
    const reportIndex = handleIncomingVoipPush.indexOf('reportNewIncomingCall');
    const completionDeferIndex = handleIncomingVoipPush.indexOf('defer { completion() }');
    const serializedCompletionIndex = handleIncomingVoipPush.indexOf(
      'callKitManager.performIncomingRegistrationIfOwned('
    );
    const persistIndex = handleIncomingVoipPush.indexOf('self.storePendingVoipPush(');
    const emitIndex = handleIncomingVoipPush.indexOf('callKitBridge.emitCallEvent(');

    const queueIndex = performIncomingRegistrationIfOwned.indexOf('incomingRegistrationQueue.sync');
    const ownershipGuardIndex = performIncomingRegistrationIfOwned.indexOf(
      'callData["incomingRegistrationToken"] as? String == token'
    );
    const effectsIndex = performIncomingRegistrationIfOwned.indexOf('effects()');

    expect(queueIndex).toBeGreaterThanOrEqual(0);
    expect(ownershipGuardIndex).toBeGreaterThan(queueIndex);
    expect(effectsIndex).toBeGreaterThan(ownershipGuardIndex);
    expect(invalidateIncomingRegistration).toContain('incomingRegistrationQueue.sync');
    expect(invalidateIncomingRegistration).toContain(
      'callData.removeValue(forKey: "incomingRegistrationToken")'
    );
    expect(invalidateIncomingRegistration).toContain('activeCalls[callUUID] = callData');
    expect(invalidateIncomingRegistration).not.toContain('activeCalls.removeValue');
    expect(handleMissedCallPushIfNeeded).toContain(
      'self.activeCalls.removeValue(forKey: callUUID)'
    );
    expect(tokenCreationIndex).toBeGreaterThanOrEqual(0);
    expect(tokenStorageIndex).toBeGreaterThan(tokenCreationIndex);
    expect(reportIndex).toBeGreaterThan(tokenStorageIndex);
    expect(completionDeferIndex).toBeGreaterThan(reportIndex);
    expect(serializedCompletionIndex).toBeGreaterThan(completionDeferIndex);
    expect(persistIndex).toBeGreaterThan(serializedCompletionIndex);
    expect(emitIndex).toBeGreaterThan(serializedCompletionIndex);
  });

  it('serializes invalidation attempted between ownership validation and effects', async () => {
    const executeSerially = createSerialExecutor();
    let storedToken = 'registration-token';
    let persistedPushes = 0;
    let emittedPushes = 0;
    let pushKitCompletions = 0;
    let invalidations = 0;
    let signalOwnershipChecked;
    let allowEffects;
    const ownershipChecked = new Promise((resolve) => {
      signalOwnershipChecked = resolve;
    });
    const effectsAllowed = new Promise((resolve) => {
      allowEffects = resolve;
    });

    const delayedCompletion = executeSerially(async () => {
      try {
        if (storedToken !== 'registration-token') {
          return;
        }
        signalOwnershipChecked();
        await effectsAllowed;
        persistedPushes += 1;
        emittedPushes += 1;
      } finally {
        pushKitCompletions += 1;
      }
    });

    await ownershipChecked;
    const delayedInvalidation = executeSerially(() => {
      storedToken = null;
      invalidations += 1;
    });

    await Promise.resolve();
    expect(invalidations).toBe(0);

    allowEffects();
    await Promise.all([delayedCompletion, delayedInvalidation]);

    expect(persistedPushes).toBe(1);
    expect(emittedPushes).toBe(1);
    expect(pushKitCompletions).toBe(1);
    expect(invalidations).toBe(1);
  });

  it('suppresses delayed registration effects when invalidation wins the serial queue', async () => {
    const executeSerially = createSerialExecutor();
    let storedToken = 'registration-token';
    let persistedPushes = 0;
    let emittedPushes = 0;
    let pushKitCompletions = 0;

    const invalidation = executeSerially(() => {
      storedToken = null;
    });
    const delayedCompletion = executeSerially(() => {
      try {
        if (storedToken !== 'registration-token') {
          return;
        }
        persistedPushes += 1;
        emittedPushes += 1;
      } finally {
        pushKitCompletions += 1;
      }
    });

    await Promise.all([invalidation, delayedCompletion]);

    expect(persistedPushes).toBe(0);
    expect(emittedPushes).toBe(0);
    expect(pushKitCompletions).toBe(1);
  });

  it('fulfils held actions once emitted, without waiting for the server', () => {
    const heldAction = extractFunction(
      'public func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction)'
    );
    const completion = extractFunction('@objc func completeHeldCallAction(');

    const emit = heldAction.indexOf('emitHeldCallEvent(');
    const fulfill = heldAction.indexOf('action.fulfill()');
    expect(emit).toBeGreaterThan(-1);
    expect(fulfill).toBeGreaterThan(emit);
    // A failed emit still fails the action, and no timer can fail it later.
    expect(heldAction.slice(emit, fulfill)).toContain('action.fail()');
    expect(heldAction).not.toContain('asyncAfter');
    // Resuming re-checks audio in case CallKit does not reactivate the session.
    expect(heldAction.slice(fulfill)).toContain('verifyAudioAfterConnection(for: action.callUUID)');

    expect(completion).not.toContain('action.fulfill()');
    expect(completion).not.toContain('action.fail()');
    expect(completion).toContain('heldActionsAwaitingSignaling.removeValue(forKey: uuid)');
  });

  it('passes CallKit mute actions to JavaScript', () => {
    const muted = extractFunction(
      'public func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction)'
    );
    const emit = muted.indexOf('emitMutedCallEvent(');
    expect(emit).toBeGreaterThan(-1);
    expect(muted.indexOf('action.fail()')).toBeGreaterThan(emit);
    expect(muted.lastIndexOf('action.fulfill()')).toBeGreaterThan(muted.indexOf('action.fail()'));
    expect(swiftSource).toContain('"CallKitDidPerformSetMutedCallAction",');
  });

  it('tells WebRTC about deactivation before resetting the session, like the native SDK', () => {
    const deactivate = extractFunction(
      'public func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession)'
    );
    const tellWebRTC = deactivate.indexOf(
      'rtcAudioSession.audioSessionDidDeactivate(audioSession)'
    );
    expect(tellWebRTC).toBeGreaterThan(-1);
    expect(deactivate.indexOf('setCategory(.playback')).toBeGreaterThan(tellWebRTC);
    expect(deactivate.indexOf('rtcAudioSession.setActive(false)')).toBeGreaterThan(tellWebRTC);
  });

  it('starts each call with WebRTC audio off unless CallKit already has a session active', () => {
    const reset = extractFunction('fileprivate func resetWebRTCAudioForNewCall(');
    const guardInactive = reset.indexOf('guard !isCallKitAudioSessionActive() else { return }');
    expect(guardInactive).toBeGreaterThan(-1);
    expect(reset.indexOf('rtcAudioSession.isAudioEnabled = false')).toBeGreaterThan(guardInactive);
    expect(reset).not.toContain('isAudioEnabled = true');

    for (const [signature, reason] of [
      [
        'public func provider(_ provider: CXProvider, perform action: CXStartCallAction)',
        'CXStartCallAction',
      ],
      [
        'public func provider(_ provider: CXProvider, perform action: CXAnswerCallAction)',
        'CXAnswerCallAction',
      ],
    ]) {
      const handler = extractFunction(signature);
      const resetCall = handler.indexOf(`resetWebRTCAudioForNewCall(reason: "${reason}")`);
      expect(resetCall).toBeGreaterThan(-1);
      expect(handler.indexOf(`configureCallAudioSession(reason: "${reason}")`)).toBeGreaterThan(
        resetCall
      );
    }
  });

  it('restarts WebRTC audio only on an active CallKit session, with a balanced activation', () => {
    const restart = extractFunction('fileprivate func restartWebRTCAudio(');
    const guardActive = restart.indexOf('guard isCallKitAudioSessionActive()');
    const disable = restart.indexOf('rtcAudioSession.isAudioEnabled = false');
    const deactivate = restart.indexOf('rtcAudioSession.audioSessionDidDeactivate(audioSession)');
    const activate = restart.indexOf('rtcAudioSession.audioSessionDidActivate(audioSession)');
    const enable = restart.indexOf('rtcAudioSession.isAudioEnabled = true');

    expect(guardActive).toBeGreaterThan(-1);
    expect(restart.slice(guardActive, disable)).toContain(
      'verifyAudioAfterConnection(for: callUUID)'
    );
    expect(disable).toBeGreaterThan(guardActive);
    expect(deactivate).toBeGreaterThan(disable);
    expect(activate).toBeGreaterThan(deactivate);
    expect(enable).toBeGreaterThan(activate);
    expect(restart).not.toContain('setActive(');
    expect(objectiveCSource).toContain('RCT_EXTERN_METHOD(restartAudioDevice:');
  });

  it('requests an atomic two-action transaction when swapping calls', () => {
    const swapCalls = extractFunction('@objc func swapCalls(');

    expect(objectiveCSource).toContain('RCT_EXTERN_METHOD(swapCalls:');
    expect(swapCalls).toContain('CXSetHeldCallAction(call: activeUUID, onHold: true)');
    expect(swapCalls).toContain('CXSetHeldCallAction(call: heldUUID, onHold: false)');
    expect(swapCalls).toContain('CXTransaction(actions: actions)');
  });

  it('requests a CallKit transaction for app-originated hold changes', () => {
    const setCallHeld = extractFunction('@objc func setCallHeld(');

    expect(objectiveCSource).toContain('RCT_EXTERN_METHOD(setCallHeld:');
    expect(setCallHeld).toContain('CXSetHeldCallAction(call: uuid, onHold: isOnHold)');
    expect(setCallHeld).toContain('CXTransaction(action: action)');
  });

  it('fails an end action for an unknown UUID before emitting or removing anything', () => {
    const guardIndex = endAction.indexOf('guard let callData = activeCalls[action.callUUID]');
    const failIndex = endAction.indexOf('action.fail()');
    const returnIndex = endAction.indexOf('return', failIndex);
    const emitIndex = endAction.indexOf('emitCallEvent(');
    const removeIndex = endAction.indexOf('activeCalls.removeValue(forKey: action.callUUID)');

    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(failIndex).toBeGreaterThan(guardIndex);
    expect(returnIndex).toBeGreaterThan(failIndex);
    expect(emitIndex).toBeGreaterThan(returnIndex);
    expect(removeIndex).toBeGreaterThan(returnIndex);
  });
});
