import { EmitterSubscription } from 'react-native';
export interface CallActionEvent {
  action: string;
  callId?: string;
  timestamp: number;
}
/** One durable push-delivery receipt persisted by the native push callback. */
export interface PendingPushReceiptRecord {
  push_id?: string;
  call_id?: string;
  message_kind?: string;
  channel?: string;
  provider?: string;
  received_at_ms?: number;
}
/**
 * One durable call cleanup a missed_call / answered_elsewhere push performed
 * while JS was not necessarily running: the incoming-call notification was
 * removed, so the SDK replays the removal record and closes the call exactly
 * once at its next start.
 */
export interface PendingCallCleanupRecord {
  push_id?: string;
  call_id?: string;
  message_kind?: string;
  removed_at_ms?: number;
}
interface VoicePnBridgeInterface {
  takePendingPushReceipts(): Promise<string | null>;
  takePendingCallCleanups(): Promise<string | null>;
  getIncomingPushIdForCall(callId: string): Promise<string | null>;
  markCallStarted(callId: string): Promise<boolean>;
  hasCallStarted(callId: string): Promise<boolean>;
  getPendingPushAction(): Promise<{
    action: string | null;
    metadata: string | null;
    /** Call Report V2 push-delivery record for the most recent voice push (Android). */
    telemetry?: string | null;
  }>;
  setPendingPushAction(action: string, metadata: string): Promise<boolean>;
  clearPendingPushAction(): Promise<boolean>;
  getPendingCallAction(): Promise<{
    action: string | null;
    callId: string | null;
    timestamp: number | null;
  }>;
  clearPendingCallAction(): Promise<boolean>;
  endCall(callId: string | null): Promise<boolean>;
  deferCallServiceStopForFlush(callId: string | null): Promise<boolean>;
  signalCallServiceFlushDone(): Promise<boolean>;
  showOngoingCallNotification(
    callerName: string | null,
    callerNumber: string | null,
    callId: string | null
  ): Promise<boolean>;
  hideOngoingCallNotification(): Promise<boolean>;
  hideIncomingCallNotification(): Promise<boolean>;
  setIncomingCallRingtone(resourceName: string | null): Promise<boolean>;
  getPendingCallKitAnswer(): Promise<string | null>;
  clearPendingCallKitAnswer(): Promise<boolean>;
  getVoipToken(): Promise<string | null>;
  getPendingVoipPush(): Promise<string | null>;
  clearPendingVoipPush(): Promise<boolean>;
  clearPendingVoipPushIfMatches(callId: string): Promise<boolean>;
  getPendingVoipAction(): Promise<string | null>;
  clearPendingVoipAction(): Promise<boolean>;
  setMissedCallNotificationsEnabled(enabled: boolean): Promise<boolean>;
  getMissedCallNotificationsEnabled(): Promise<boolean>;
  setSpeakerEnabled(enabled: boolean): Promise<boolean>;
  isSpeakerEnabled(): Promise<boolean>;
}
/**
 * The native bridge may be absent in plain Node test environments (or when the
 * host has not registered the module); every accessor keeps guarding for that.
 */
declare const NativeBridge: VoicePnBridgeInterface;
/**
 * Enhanced VoicePnBridge with call control and event handling capabilities
 */
export declare class VoicePnBridge {
  /**
   * Call Report V2: takes (and deletes) every durable pending push receipt so
   * the SDK can replay each delivery exactly once. Ids and timestamps only.
   */
  static takePendingPushReceipts(): Promise<PendingPushReceiptRecord[]>;
  /**
   * Call Report V2: takes (and deletes) every durable pending call cleanup so
   * the SDK can replay each missed / answered-elsewhere close exactly once.
   * Ids and timestamps only.
   */
  static takePendingCallCleanups(): Promise<PendingCallCleanupRecord[]>;
  /**
   * The recorded incoming push id for a call id, or null when unknown or
   * expired. Unknown mappings are never synthesized from the call id.
   */
  static getIncomingPushIdForCall(callId: string): Promise<string | null>;
  /**
   * Call Report V2: marks that a call already produced a `call_started`, in the
   * durable native store, so a later missed / answered-elsewhere cleanup replay
   * for the same call never emits a second start record. Best effort.
   */
  static markCallStarted(callId: string): Promise<boolean>;
  /**
   * Call Report V2: resolves whether a call already produced a `call_started`
   * in this or a previous launch, per the durable native store. Unknown is
   * never synthesized from the call id.
   */
  static hasCallStarted(callId: string): Promise<boolean>;
  /**
   * Get any pending push notification action from native side
   */
  static getPendingPushAction(): Promise<{
    action?: string;
    metadata?: string;
    telemetry?: string;
  }>;
  /**
   * Set a pending push notification action to native side
   */
  static setPendingPushAction(action: string, metadata: string): Promise<boolean>;
  /**
   * Get any pending call action from native side (reliable polling pattern)
   */
  static getPendingCallAction(): Promise<{
    action?: string;
    callId?: string;
    timestamp?: number;
  }>;
  /**
   * Clear any pending call action
   */
  static clearPendingCallAction(): Promise<boolean>;
  /**
   * Clear any pending push notification action
   */
  static clearPendingPushAction(): Promise<boolean>;
  /**
   * React Native → Android: End/hang up the current call
   * This will hide the ongoing call notification and notify the native side
   */
  static endCall(callId?: string): Promise<boolean>;
  /**
   * Call Report V2: defer the Android call foreground service stop until the JS
   * layer finishes its bounded flush. Resolves true when the service runs and the
   * stop is now deferred; false when no service runs so the caller may proceed
   * with the immediate cleanup. The native side replaces the ongoing-call
   * notification with a silent "call ended" one immediately and stops the service
   * at the hard cap even when JS is suspended.
   */
  static deferCallServiceStopForFlush(callId?: string): Promise<boolean>;
  /**
   * Call Report V2: signal the pending deferred call service stop that the flush
   * finished (any outcome). The service then stops unless a new call superseded
   * the wait. Best effort; never throws.
   */
  static signalCallServiceFlushDone(): Promise<boolean>;
  /**
   * React Native → Android: Show ongoing call notification to keep app alive
   * Should be called when a call becomes active to prevent background termination
   */
  static showOngoingCallNotification(
    callerName?: string,
    callerNumber?: string,
    callId?: string
  ): Promise<boolean>;
  /**
   * React Native → Android: Hide ongoing call notification
   * Should be called when a call ends to clean up notifications
   */
  static hideOngoingCallNotification(): Promise<boolean>;
  /**
   * React Native → Android: Hide incoming call notification
   * Useful for dismissing notifications when call is answered/rejected in app
   */
  static hideIncomingCallNotification(): Promise<boolean>;
  /**
   * Configure Android's incoming-call ringtone using an app resource in `res/raw`.
   * Pass no value to use the device's default phone ringtone.
   */
  static setIncomingCallRingtone(resourceName?: string): Promise<boolean>;
  /**
   * Get pending CallKit answer UUID from native storage (iOS only).
   * When the user answers a CallKit call before JS listeners are ready,
   * the native side persists the answer UUID in UserDefaults so JS can detect it.
   */
  static getPendingCallKitAnswer(): Promise<string | null>;
  /**
   * Clear pending CallKit answer from native storage (iOS only)
   */
  static clearPendingCallKitAnswer(): Promise<boolean>;
  /**
   * Get VoIP token from native storage
   */
  static getVoipToken(): Promise<string | null>;
  /**
   * Get pending VoIP push from native storage (iOS only)
   */
  static getPendingVoipPush(): Promise<string | null>;
  /**
   * Clear pending VoIP push from native storage (iOS only)
   */
  static clearPendingVoipPush(): Promise<boolean>;
  /**
   * Clear pending VoIP push data only if it still belongs to this call (iOS only).
   * Native checks and deletes in one step, so a newer push for another call survives.
   */
  static clearPendingVoipPushIfMatches(callId: string): Promise<boolean>;
  /**
   * Get pending VoIP action from native storage (iOS only)
   */
  static getPendingVoipAction(): Promise<string | null>;
  /**
   * Clear pending VoIP action from native storage (iOS only)
   */
  static clearPendingVoipAction(): Promise<boolean>;
  /**
   * Enable or disable local missed call notifications on iOS.
   * Missed-call VoIP pushes are still handled through CallKit either way.
   */
  static setMissedCallNotificationsEnabled(enabled: boolean): Promise<boolean>;
  /**
   * Returns true by default, matching the sample-app behavior for missed calls.
   */
  static getMissedCallNotificationsEnabled(): Promise<boolean>;
  /**
   * Route call audio through the loudspeaker when enabled, or back to the
   * platform default voice route when disabled.
   */
  static setSpeakerEnabled(enabled: boolean): Promise<boolean>;
  /**
   * Returns whether the current audio route is using the loudspeaker.
   */
  static isSpeakerEnabled(): Promise<boolean>;
  /**
   * Toggle between loudspeaker and the platform default voice route.
   */
  static toggleSpeaker(): Promise<boolean>;
  /**
   * iOS: Listen for call audio route changes, including those made from the CallKit screen or by
   * connecting an accessory. Does nothing on other platforms.
   *
   * @returns A function that removes the listener.
   */
  static addSpeakerStateListener(listener: (enabled: boolean) => void): () => void;
  /**
   * Android → React Native: Listen for immediate call action events from notification buttons
   * Use this for active calls where immediate response is needed (e.g., ending ongoing calls)
   */
  static addCallActionListener(listener: (event: CallActionEvent) => void): EmitterSubscription;
  /**
   * Remove call action listener
   */
  static removeCallActionListener(subscription: EmitterSubscription): void;
  /**
   * Remove all call action listeners
   */
  static removeAllCallActionListeners(): void;
}
export { NativeBridge as VoicePnBridgeNative };
