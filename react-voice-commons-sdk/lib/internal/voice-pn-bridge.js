'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
exports.VoicePnBridgeNative = exports.VoicePnBridge = void 0;
const react_native_1 = require('react-native');
/**
 * The native bridge may be absent in plain Node test environments (or when the
 * host has not registered the module); every accessor keeps guarding for that.
 */
const NativeBridge = react_native_1.NativeModules?.VoicePnBridge ?? {};
exports.VoicePnBridgeNative = NativeBridge;
/**
 * Enhanced VoicePnBridge with call control and event handling capabilities
 */
class VoicePnBridge {
  /**
   * Call Report V2: takes (and deletes) every durable pending push receipt so
   * the SDK can replay each delivery exactly once. Ids and timestamps only.
   */
  static async takePendingPushReceipts() {
    try {
      const raw = await NativeBridge.takePendingPushReceipts();
      return parsePendingPushReceipts(raw);
    } catch (error) {
      console.error('VoicePnBridge: Error taking pending push receipts:', error);
      return [];
    }
  }
  /**
   * Call Report V2: takes (and deletes) every durable pending call cleanup so
   * the SDK can replay each missed / answered-elsewhere close exactly once.
   * Ids and timestamps only.
   */
  static async takePendingCallCleanups() {
    try {
      const raw = await NativeBridge.takePendingCallCleanups();
      return parsePendingPushReceipts(raw);
    } catch (error) {
      console.error('VoicePnBridge: Error taking pending call cleanups:', error);
      return [];
    }
  }
  /**
   * The recorded incoming push id for a call id, or null when unknown or
   * expired. Unknown mappings are never synthesized from the call id.
   */
  static async getIncomingPushIdForCall(callId) {
    if (!callId) return null;
    try {
      return (await NativeBridge.getIncomingPushIdForCall(callId)) || null;
    } catch (error) {
      console.error('VoicePnBridge: Error reading the incoming push id:', error);
      return null;
    }
  }
  /**
   * Call Report V2: marks that a call already produced a `call_started`, in the
   * durable native store, so a later missed / answered-elsewhere cleanup replay
   * for the same call never emits a second start record. Best effort.
   */
  static async markCallStarted(callId) {
    if (!callId) return false;
    try {
      return (await NativeBridge.markCallStarted(callId)) || false;
    } catch (error) {
      console.error('VoicePnBridge: Error marking the call started:', error);
      return false;
    }
  }
  /**
   * Call Report V2: resolves whether a call already produced a `call_started`
   * in this or a previous launch, per the durable native store. Unknown is
   * never synthesized from the call id.
   */
  static async hasCallStarted(callId) {
    if (!callId) return false;
    try {
      return (await NativeBridge.hasCallStarted(callId)) || false;
    } catch (error) {
      console.error('VoicePnBridge: Error reading the call started marker:', error);
      return false;
    }
  }
  /**
   * Get any pending push notification action from native side
   */
  static async getPendingPushAction() {
    try {
      const result = await NativeBridge.getPendingPushAction();
      return {
        action: result?.action || undefined,
        metadata: result?.metadata || undefined,
        telemetry: result?.telemetry || undefined,
      };
    } catch (error) {
      console.error('VoicePnBridge: Error getting pending push action:', error);
      return {};
    }
  }
  /**
   * Set a pending push notification action to native side
   */
  static async setPendingPushAction(action, metadata) {
    try {
      return await NativeBridge.setPendingPushAction(action, metadata);
    } catch (error) {
      console.error('VoicePnBridge: Error setting pending push action:', error);
      return false;
    }
  }
  /**
   * Get any pending call action from native side (reliable polling pattern)
   */
  static async getPendingCallAction() {
    try {
      const result = await NativeBridge.getPendingCallAction();
      return {
        action: result?.action || undefined,
        callId: result?.callId || undefined,
        timestamp: result?.timestamp || undefined,
      };
    } catch (error) {
      console.error('VoicePnBridge: Error getting pending call action:', error);
      return {};
    }
  }
  /**
   * Clear any pending call action
   */
  static async clearPendingCallAction() {
    try {
      return await NativeBridge.clearPendingCallAction();
    } catch (error) {
      console.error('VoicePnBridge: Error clearing pending call action:', error);
      return false;
    }
  }
  /**
   * Clear any pending push notification action
   */
  static async clearPendingPushAction() {
    try {
      return await NativeBridge.clearPendingPushAction();
    } catch (error) {
      console.error('VoicePnBridge: Error clearing pending push action:', error);
      return false;
    }
  }
  /**
   * React Native → Android: End/hang up the current call
   * This will hide the ongoing call notification and notify the native side
   */
  static async endCall(callId) {
    try {
      return await NativeBridge.endCall(callId || null);
    } catch (error) {
      console.error('VoicePnBridge: Error ending call:', error);
      return false;
    }
  }
  /**
   * Call Report V2: defer the Android call foreground service stop until the JS
   * layer finishes its bounded flush. Resolves true when the service runs and the
   * stop is now deferred; false when no service runs so the caller may proceed
   * with the immediate cleanup. The native side replaces the ongoing-call
   * notification with a silent "call ended" one immediately and stops the service
   * at the hard cap even when JS is suspended.
   */
  static async deferCallServiceStopForFlush(callId) {
    try {
      return (await NativeBridge.deferCallServiceStopForFlush(callId || null)) || false;
    } catch (error) {
      console.error('VoicePnBridge: Error deferring the call service stop:', error);
      return false;
    }
  }
  /**
   * Call Report V2: signal the pending deferred call service stop that the flush
   * finished (any outcome). The service then stops unless a new call superseded
   * the wait. Best effort; never throws.
   */
  static async signalCallServiceFlushDone() {
    try {
      return (await NativeBridge.signalCallServiceFlushDone()) || false;
    } catch (error) {
      console.error('VoicePnBridge: Error signalling the call service flush done:', error);
      return false;
    }
  }
  /**
   * React Native → Android: Show ongoing call notification to keep app alive
   * Should be called when a call becomes active to prevent background termination
   */
  static async showOngoingCallNotification(callerName, callerNumber, callId) {
    try {
      return await NativeBridge.showOngoingCallNotification(
        callerName || null,
        callerNumber || null,
        callId || null
      );
    } catch (error) {
      console.error('VoicePnBridge: Error showing ongoing call notification:', error);
      return false;
    }
  }
  /**
   * React Native → Android: Hide ongoing call notification
   * Should be called when a call ends to clean up notifications
   */
  static async hideOngoingCallNotification() {
    try {
      return await NativeBridge.hideOngoingCallNotification();
    } catch (error) {
      console.error('VoicePnBridge: Error hiding ongoing call notification:', error);
      return false;
    }
  }
  /**
   * React Native → Android: Hide incoming call notification
   * Useful for dismissing notifications when call is answered/rejected in app
   */
  static async hideIncomingCallNotification() {
    try {
      return await NativeBridge.hideIncomingCallNotification();
    } catch (error) {
      console.error('VoicePnBridge: Error hiding incoming call notification:', error);
      return false;
    }
  }
  /**
   * Configure Android's incoming-call ringtone using an app resource in `res/raw`.
   * Pass no value to use the device's default phone ringtone.
   */
  static async setIncomingCallRingtone(resourceName) {
    if (react_native_1.Platform.OS !== 'android') return true;
    try {
      return await NativeBridge.setIncomingCallRingtone(resourceName?.trim() || null);
    } catch (error) {
      console.error('VoicePnBridge: Error setting incoming call ringtone:', error);
      return false;
    }
  }
  /**
   * Get pending CallKit answer UUID from native storage (iOS only).
   * When the user answers a CallKit call before JS listeners are ready,
   * the native side persists the answer UUID in UserDefaults so JS can detect it.
   */
  static async getPendingCallKitAnswer() {
    if (react_native_1.Platform.OS !== 'ios') return null;
    try {
      return await NativeBridge.getPendingCallKitAnswer();
    } catch (error) {
      console.error('VoicePnBridge: Error getting pending CallKit answer:', error);
      return null;
    }
  }
  /**
   * Clear pending CallKit answer from native storage (iOS only)
   */
  static async clearPendingCallKitAnswer() {
    if (react_native_1.Platform.OS !== 'ios') return true;
    try {
      return await NativeBridge.clearPendingCallKitAnswer();
    } catch (error) {
      console.error('VoicePnBridge: Error clearing pending CallKit answer:', error);
      return false;
    }
  }
  /**
   * Get VoIP token from native storage
   */
  static async getVoipToken() {
    if (react_native_1.Platform.OS !== 'ios') return null;
    try {
      return await NativeBridge.getVoipToken();
    } catch (error) {
      console.error('VoicePnBridge: Error getting VoIP token:', error);
      return null;
    }
  }
  /**
   * Get pending VoIP push from native storage (iOS only)
   */
  static async getPendingVoipPush() {
    if (react_native_1.Platform.OS !== 'ios') return null;
    try {
      return await NativeBridge.getPendingVoipPush();
    } catch (error) {
      console.error('VoicePnBridge: Error getting pending VoIP push:', error);
      return null;
    }
  }
  /**
   * Clear pending VoIP push from native storage (iOS only)
   */
  static async clearPendingVoipPush() {
    if (react_native_1.Platform.OS !== 'ios') return true;
    try {
      return await NativeBridge.clearPendingVoipPush();
    } catch (error) {
      console.error('VoicePnBridge: Error clearing pending VoIP push:', error);
      return false;
    }
  }
  /**
   * Clear pending VoIP push data only if it still belongs to this call (iOS only).
   * Native checks and deletes in one step, so a newer push for another call survives.
   */
  static async clearPendingVoipPushIfMatches(callId) {
    if (react_native_1.Platform.OS !== 'ios') return false;
    try {
      return await NativeBridge.clearPendingVoipPushIfMatches(callId);
    } catch (error) {
      console.error('VoicePnBridge: Error clearing matching pending VoIP push:', error);
      return false;
    }
  }
  /**
   * Get pending VoIP action from native storage (iOS only)
   */
  static async getPendingVoipAction() {
    if (react_native_1.Platform.OS !== 'ios') return null;
    try {
      return await NativeBridge.getPendingVoipAction();
    } catch (error) {
      console.error('VoicePnBridge: Error getting pending VoIP action:', error);
      return null;
    }
  }
  /**
   * Clear pending VoIP action from native storage (iOS only)
   */
  static async clearPendingVoipAction() {
    if (react_native_1.Platform.OS !== 'ios') return true;
    try {
      return await NativeBridge.clearPendingVoipAction();
    } catch (error) {
      console.error('VoicePnBridge: Error clearing pending VoIP action:', error);
      return false;
    }
  }
  /**
   * Enable or disable local missed call notifications on iOS.
   * Missed-call VoIP pushes are still handled through CallKit either way.
   */
  static async setMissedCallNotificationsEnabled(enabled) {
    try {
      return await NativeBridge.setMissedCallNotificationsEnabled(enabled);
    } catch (error) {
      console.error('VoicePnBridge: Error setting missed call notifications:', error);
      return false;
    }
  }
  /**
   * Returns true by default, matching the sample-app behavior for missed calls.
   */
  static async getMissedCallNotificationsEnabled() {
    try {
      return await NativeBridge.getMissedCallNotificationsEnabled();
    } catch (error) {
      console.error('VoicePnBridge: Error getting missed call notifications setting:', error);
      return true;
    }
  }
  /**
   * Route call audio through the loudspeaker when enabled, or back to the
   * platform default voice route when disabled.
   */
  static async setSpeakerEnabled(enabled) {
    try {
      return await NativeBridge.setSpeakerEnabled(enabled);
    } catch (error) {
      console.error('VoicePnBridge: Error setting speaker route:', error);
      throw error;
    }
  }
  /**
   * Returns whether the current audio route is using the loudspeaker.
   */
  static async isSpeakerEnabled() {
    try {
      return await NativeBridge.isSpeakerEnabled();
    } catch (error) {
      console.error('VoicePnBridge: Error getting speaker route:', error);
      throw error;
    }
  }
  /**
   * Toggle between loudspeaker and the platform default voice route.
   */
  static async toggleSpeaker() {
    // This is intentionally read-then-write because route changes can also come from
    // the OS, Bluetooth, wired accessories, or the active call session.
    const enabled = await VoicePnBridge.isSpeakerEnabled();
    return VoicePnBridge.setSpeakerEnabled(!enabled);
  }
  /**
   * iOS: Listen for call audio route changes, including those made from the CallKit screen or by
   * connecting an accessory. Does nothing on other platforms.
   *
   * @returns A function that removes the listener.
   */
  static addSpeakerStateListener(listener) {
    const { CallKitBridge } = react_native_1.NativeModules;
    if (react_native_1.Platform.OS !== 'ios' || !CallKitBridge) {
      return () => {};
    }
    const subscription = new react_native_1.NativeEventEmitter(CallKitBridge).addListener(
      'AudioRouteChanged',
      (event) => listener(event.isSpeakerEnabled)
    );
    return () => subscription.remove();
  }
  /**
   * Android → React Native: Listen for immediate call action events from notification buttons
   * Use this for active calls where immediate response is needed (e.g., ending ongoing calls)
   */
  static addCallActionListener(listener) {
    return react_native_1.DeviceEventEmitter.addListener('TelnyxCallAction', listener);
  }
  /**
   * Remove call action listener
   */
  static removeCallActionListener(subscription) {
    subscription.remove();
  }
  /**
   * Remove all call action listeners
   */
  static removeAllCallActionListeners() {
    react_native_1.DeviceEventEmitter.removeAllListeners('TelnyxCallAction');
  }
}
exports.VoicePnBridge = VoicePnBridge;
/**
 * Parses a stored receipts JSON array. Malformed or non-array input yields no
 * receipts; the replay is skipped rather than guessed.
 */
function parsePendingPushReceipts(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => !!entry && typeof entry === 'object');
  } catch {
    return [];
  }
}
