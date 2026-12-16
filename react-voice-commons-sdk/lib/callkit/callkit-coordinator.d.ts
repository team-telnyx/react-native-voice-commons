import { Call } from '@telnyx/react-native-voice-sdk';
import type { TelnyxVoipClient } from '../telnyx-voip-client';
export type RemoteCallEndedReason = {
  cause?: string;
  causeCode?: number;
  sipCode?: number;
  sipReason?: string;
  sipCallId?: string;
};
/**
 * CallKit Coordinator - Manages the proper CallKit-first flow for iOS
 *
 * This coordinator ensures that all call actions go through CallKit first,
 * which then triggers the appropriate WebRTC actions. This follows Apple's
 * guidelines for proper CallKit integration.
 */
declare class CallKitCoordinator {
  private static instance;
  private callMap;
  private processingCalls;
  private endedCalls;
  private connectedCalls;
  private isCallFromPush;
  private pendingPushCallUUIDs;
  private selectedCallKitUUID;
  private restoreHeldCallPromise;
  private pendingSwap;
  private pendingHeldRequests;
  private autoAnswerCallUUIDs;
  private reportedV2Actions;
  private iceRecoveryWatchers;
  private audioResetTimers;
  private lastCallStates;
  private voipClient;
  static getInstance(): CallKitCoordinator;
  private constructor();
  private setupCallKitListeners;
  /**
   * Report an incoming call to CallKit (from push notification or socket)
   * For push notifications, the call is already reported - we just need to map it
   */
  reportIncomingCall(call: Call, callerName: string, callerNumber: string): Promise<string | null>;
  /**
   * Start an outgoing call through CallKit
   */
  startOutgoingCall(
    call: Call,
    destinationNumber: string,
    displayName?: string
  ): Promise<string | null>;
  /**
   * Answer a call from the app UI (CallKit-first approach)
   */
  answerCallFromUI(call: Call): Promise<boolean>;
  /**
   * Change held state from app UI through CallKit, then wait for signaling and
   * the corresponding CXSetHeldCallAction to complete.
   */
  setHeldFromUI(call: Call, isOnHold: boolean): Promise<boolean>;
  /**
   * Swap an active call with a held call through one CallKit transaction.
   * The promise settles only after both corresponding WebRTC state changes
   * have completed and their CallKit actions have been fulfilled.
   */
  swapCallsFromUI(activeCall: Call, heldCall: Call): Promise<boolean>;
  /**
   * End a call from the app UI (CallKit-first approach)
   */
  endCallFromUI(call: Call): Promise<boolean>;
  /**
   * Handle CallKit answer action (triggered by CallKit)
   */
  handleCallKitAnswer(callKitUUID: string, event?: any): Promise<void>;
  /** Handle a UUID-targeted CallKit hold or resume action. */
  handleCallKitHeld(callKitUUID: string, isOnHold: boolean): Promise<void>;
  /**
   * Handle CallKit end action (triggered by CallKit)
   */
  private handleCallKitEnd;
  /**
   * Handle CallKit start action (triggered by CallKit for outgoing calls)
   */
  private handleCallKitStart;
  /**
   * Handle CallKit push received event
   * This allows us to coordinate between the push notification and any subsequent WebRTC calls
   *
   * Returns `true` when the push was accepted and call processing was started,
   * or `false` when the push was filtered, rejected, or otherwise ignored so
   * that callers can clean up any foreground-push lifecycle flags they set
   * before calling this method.
   */
  handleCallKitPushReceived(callKitUUID: string, event?: any): Promise<boolean>;
  /** End a still-pending PushKit CallKit call after a remote hangup. */
  handlePendingPushCallRemoteEnded(
    callKitUUID: string,
    reason?: RemoteCallEndedReason
  ): Promise<boolean>;
  /**
   * Handle push notification answer - when user answers from CallKit but we don't have a WebRTC call yet
   * This is the iOS equivalent of the Android FCM handler
   */
  private handlePushNotificationAnswer;
  /**
   * Handle push notification reject - when user rejects from CallKit but we don't have a WebRTC call yet
   * This is the iOS equivalent of the Android FCM handler reject
   */
  private handlePushNotificationReject;
  /**
   * Set up listeners for WebRTC call state changes
   */
  private setupWebRTCCallListeners;
  private startIceRecoveryWatch;
  private stopIceRecoveryWatch;
  /** Rebuilds the audio device after the network comes back, as the native SDK does. */
  private scheduleAudioReset;
  /** Handle a mute or unmute from the CallKit call screen. */
  handleCallKitMuted(callKitUUID: string, isMuted: boolean): Promise<void>;
  /**
   * Clean up call mappings and listeners
   */
  private cleanupCall;
  /**
   * Get CallKit UUID for a WebRTC call
   */
  getCallKitUUID(call: Call): string | null;
  /**
   * Get WebRTC call for a CallKit UUID
   */
  getWebRTCCall(callKitUUID: string): Call | null;
  /**
   * Link an existing CallKit call (from push notification) with a WebRTC call
   * This should be called when a WebRTC call arrives that corresponds to an existing CallKit call
   */
  linkExistingCallKitCall(call: Call, callKitUUID: string): void;
  /**
   * Set the VoIP client reference for triggering reconnection.
   *
   * @deprecated No longer needed — TelnyxVoiceApp now auto-wires the voipClient
   * on mount. Kept for backwards compatibility.
   */
  setVoipClient(voipClient: TelnyxVoipClient): void;
  /**
   * Helper method to clean up push notification state
   */
  private cleanupPushNotificationState;
  private rejectUnregisteredIncomingCall;
  private clearMatchingPendingVoipPush;
  /**
   * Get reference to the SDK client (for queuing actions when call doesn't exist yet)
   */
  private getSDKClient;
  /**
   * Call Report V2: a genuine CallKit action callback observed on the notification
   * surface. CallKit is not a notification dismissal. One action is reported once.
   */
  private noteCallKitNotificationAction;
  /** Call Report V2: the answer/end requested through the CallKit bridge. */
  private noteCallKitCallAction;
  /** Returns true only for the first report of one observed action on one call. */
  private beginV2ActionReport;
  /** Call Report V2: the CallKit presentation request for an SDK-presented call. */
  private noteCallKitPresentationRequested;
  /** Call Report V2: the CallKit presentation API result for a presented call. */
  private noteCallKitPresentation;
  private normalizeUUID;
  private actionKey;
  private selectCall;
  private isSelectedCall;
  private recordPendingSwapAction;
  private createPendingSwap;
  private beginSwapRollback;
  private restoreOriginalWebRTCStates;
  private finishPendingSwap;
  private finishPendingHeldRequest;
  private restoreRemainingHeldCall;
  /**
   * Check if app is in background and disconnect client if no active calls
   */
  private checkBackgroundDisconnection;
  /**
   * Reset only flags (keeping active call mappings intact)
   */
  resetFlags(): void;
  /**
   * Check if there are any calls currently being processed by CallKit
   * This helps prevent premature flag resets during CallKit operations
   */
  hasProcessingCalls(): boolean;
  /**
   * Check if there's currently a call from push notification being processed
   * This helps prevent disconnection during push call handling
   */
  getIsCallFromPush(): boolean;
  /**
   * Check if CallKit is available and coordinator is active
   */
  isAvailable(): boolean;
}
export declare const callKitCoordinator: CallKitCoordinator;
export default callKitCoordinator;
