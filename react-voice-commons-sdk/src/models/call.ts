import { BehaviorSubject, Observable } from 'rxjs';
import { distinctUntilChanged, map } from 'rxjs/operators';
import { TelnyxCallState, CallStateHelpers } from './call-state';
import { Call as TelnyxCall } from '@telnyx/react-native-voice-sdk';
import type { CallQualityMetrics } from '@telnyx/react-native-voice-sdk';
import { Platform } from 'react-native';
import type { CallReportV2Telemetry } from '../internal/call-report-v2';
import { callServiceFlushController } from '../internal/call-service-flush';

/**
 * Represents a call with reactive state streams.
 *
 * This class wraps the underlying Telnyx Call object and provides
 * reactive streams for all call state changes, making it easy to
 * integrate with any state management solution.
 */
export class Call {
  private readonly _callState = new BehaviorSubject<TelnyxCallState>(TelnyxCallState.RINGING);
  private readonly _isMuted = new BehaviorSubject<boolean>(false);
  private readonly _isHeld = new BehaviorSubject<boolean>(false);
  private readonly _duration = new BehaviorSubject<number>(0);
  private readonly _qualityMetrics = new BehaviorSubject<CallQualityMetrics | null>(null);
  private readonly _onQualityMetrics = (metrics: CallQualityMetrics) => {
    this._qualityMetrics.next(metrics);
  };

  private _durationTimer?: NodeJS.Timeout;
  private _startTime?: Date;
  // Kept so lifecycle handlers can tell a freshly dropped call that the SDK
  // may still reattach from one that exhausted its reattach window.
  private _droppedAt: number | null = null;

  constructor(
    private readonly _telnyxCall: TelnyxCall,
    private readonly _callId: string,
    private readonly _destination: string,
    private readonly _isIncoming: boolean,
    isReattached: boolean = false,
    private readonly _originalCallerName?: string,
    private readonly _originalCallerNumber?: string,
    private readonly _callReportV2?: CallReportV2Telemetry
  ) {
    // Set initial state based on whether this is a reattached call
    if (isReattached) {
      console.log('Call: Setting initial state to ACTIVE for reattached call');
      this._callState.next(TelnyxCallState.ACTIVE);
    }

    this._setupCallListeners();
  }

  /**
   * Unique identifier for this call
   */
  get callId(): string {
    return this._callId;
  }

  /**
   * The destination number or SIP URI
   */
  get destination(): string {
    return this._destination;
  }

  /**
   * Whether this is an incoming call
   */
  get isIncoming(): boolean {
    return this._isIncoming;
  }

  /**
   * Whether this is an outgoing call
   */
  get isOutgoing(): boolean {
    return !this._isIncoming;
  }

  /**
   * The original caller name (from_display_name) received in the INVITE message.
   * Falls back to destination if not available.
   */
  get callerName(): string {
    return this._originalCallerName || this._destination;
  }

  /**
   * The original caller number received in the INVITE message.
   * Falls back to destination if not available.
   */
  get callerNumber(): string {
    return this._originalCallerNumber || this._destination;
  }

  /**
   * Current call state (synchronous access)
   */
  get currentState(): TelnyxCallState {
    return this._callState.value;
  }

  /**
   * Timestamp when the call entered the DROPPED state, or null when it did not.
   */
  get droppedAt(): number | null {
    return this._droppedAt;
  }

  /**
   * Current mute state (synchronous access)
   */
  get currentIsMuted(): boolean {
    return this._isMuted.value;
  }

  /**
   * Current hold state (synchronous access)
   */
  get currentIsHeld(): boolean {
    return this._isHeld.value;
  }

  /**
   * Current call duration in seconds (synchronous access)
   */
  get currentDuration(): number {
    return this._duration.value;
  }

  /**
   * Custom headers received from the WebRTC INVITE message.
   * These headers are passed during call initiation and can contain application-specific information.
   * Format: `[{"name": "X-Header-Name", "value": "Value"}]`; header names must start with `X-`.
   */
  get inviteCustomHeaders(): { name: string; value: string }[] | null {
    return this._telnyxCall.inviteCustomHeaders;
  }

  /**
   * Custom headers received from the WebRTC ANSWER message.
   * These headers are passed during call acceptance and can contain application-specific information.
   * Format: `[{"name": "X-Header-Name", "value": "Value"}]`; header names must start with `X-`.
   */
  get answerCustomHeaders(): { name: string; value: string }[] | null {
    return this._telnyxCall.answerCustomHeaders;
  }

  /**
   * Get the underlying Telnyx Call object (for internal use)
   * @internal
   */
  get telnyxCall(): TelnyxCall {
    return this._telnyxCall;
  }

  /**
   * The app refused the microphone before answering this call (Android RECORD_AUDIO denied):
   * records the call's media_permission denial and error 42001 in the V2 call report, like JS
   * answer() does when getUserMedia is denied. Telemetry only; the app still declines the call.
   */
  noteMicrophoneDenied(): void {
    try {
      (
        this._telnyxCall as unknown as { observeV2MicrophoneDenied?: () => void }
      ).observeV2MicrophoneDenied?.();
    } catch {
      // Reporting never affects the call flow.
    }
  }

  /**
   * Inject an ICE failure into the underlying SDK recovery flow for manual
   * testing. The underlying SDK accepts this only when debug mode is enabled.
   *
   * @returns true when a recovery episode was started.
   */
  simulateIceFailureForTesting(): boolean {
    const testableCall = this._telnyxCall as TelnyxCall & {
      simulateIceFailureForTesting?: () => boolean;
    };
    return testableCall.simulateIceFailureForTesting?.() ?? false;
  }

  /**
   * Observable stream of call state changes
   */
  get callState$(): Observable<TelnyxCallState> {
    return this._callState.asObservable().pipe(distinctUntilChanged());
  }

  /**
   * Observable stream of mute state changes
   */
  get isMuted$(): Observable<boolean> {
    return this._isMuted.asObservable().pipe(distinctUntilChanged());
  }

  /**
   * Observable stream of hold state changes
   */
  get isHeld$(): Observable<boolean> {
    return this._isHeld.asObservable().pipe(distinctUntilChanged());
  }

  /**
   * Observable stream of call duration changes (in seconds)
   */
  get duration$(): Observable<number> {
    return this._duration.asObservable().pipe(distinctUntilChanged());
  }

  /**
   * Observable stream of call quality metrics updates.
   * Emits `null` initially, then a {@link CallQualityMetrics} object
   * each time the underlying SDK collects a new sample.
   */
  get qualityMetrics$(): Observable<CallQualityMetrics | null> {
    return this._qualityMetrics.asObservable().pipe(distinctUntilChanged());
  }

  /**
   * Current call quality metrics (synchronous access).
   * Returns `null` until the first metrics sample is collected.
   */
  get currentQualityMetrics(): CallQualityMetrics | null {
    return this._qualityMetrics.value;
  }

  /**
   * Observable that emits true when the call can be answered
   */
  get canAnswer$(): Observable<boolean> {
    return this.callState$.pipe(
      map((state) => CallStateHelpers.canAnswer(state)),
      distinctUntilChanged()
    );
  }

  /**
   * Observable that emits true when the call can be hung up
   */
  get canHangup$(): Observable<boolean> {
    return this.callState$.pipe(
      map((state) => CallStateHelpers.canHangup(state)),
      distinctUntilChanged()
    );
  }

  /**
   * Observable that emits true when the call can be put on hold
   */
  get canHold$(): Observable<boolean> {
    return this.callState$.pipe(
      map((state) => CallStateHelpers.canHold(state)),
      distinctUntilChanged()
    );
  }

  /**
   * Observable that emits true when the call can be resumed from hold
   */
  get canResume$(): Observable<boolean> {
    return this.callState$.pipe(
      map((state) => CallStateHelpers.canResume(state)),
      distinctUntilChanged()
    );
  }

  /**
   * Answer the incoming call
   * @param customHeaders Optional custom headers to include with the answer
   */
  async answer(customHeaders?: { name: string; value: string }[]): Promise<void> {
    if (!CallStateHelpers.canAnswer(this.currentState)) {
      throw new Error(`Cannot answer call in state: ${this.currentState}`);
    }

    try {
      // On iOS, use CallKit coordinator for proper audio session handling
      if (Platform.OS === 'ios') {
        const { callKitCoordinator } = await import('../callkit/callkit-coordinator');
        if (callKitCoordinator.isAvailable()) {
          console.log('Call: Using CallKit coordinator to answer call (iOS)');
          const answered = await callKitCoordinator.answerCallFromUI(this._telnyxCall);
          if (!answered) {
            throw new Error('CallKit failed to answer call');
          }
          return;
        }
      }

      // Fallback for Android or when CallKit is not available. The SDK-boundary
      // answer request is reported once from the app UI.
      this.noteV2CallAction('answer', 'host_ui');
      console.log('Call: Setting state to CONNECTING before answering');
      this._callState.next(TelnyxCallState.CONNECTING);

      // Pass custom headers to the underlying Telnyx call
      await this._telnyxCall.answer(customHeaders);
    } catch (error) {
      console.error('Failed to answer call:', error);
      throw error;
    }
  }

  /**
   * Call Report V2: report the answer/end requested through this wrapper when the
   * CallKit coordinator is not the one fulfilling it. Unknown stays absent.
   */
  private noteV2CallAction(action: 'answer' | 'end', interactionSource: string): void {
    if (!this._callReportV2) return;
    void this._callReportV2
      .noteCallAction({
        action,
        observationSource: 'sdk_entry',
        interactionSource,
        callId: this._callId,
      })
      .catch(() => undefined);
  }

  /**
   * Hang up the call
   * @param customHeaders Optional custom headers to include with the hangup request
   */
  async hangup(customHeaders?: { name: string; value: string }[]): Promise<void> {
    if (!CallStateHelpers.canHangup(this.currentState)) {
      throw new Error(`Cannot hang up call in state: ${this.currentState}`);
    }

    try {
      // On iOS, use CallKit coordinator for proper CallKit cleanup
      if (Platform.OS === 'ios') {
        const { callKitCoordinator } = await import('../callkit/callkit-coordinator');
        if (callKitCoordinator.isAvailable()) {
          console.log('Call: Using CallKit coordinator to end call (iOS)');
          await callKitCoordinator.endCallFromUI(this._telnyxCall);
          return;
        }
      }

      // Fallback for Android or when CallKit is not available. The SDK-boundary
      // end request is reported once from the app UI (notification buttons
      // included — they are host UI surfaces too).
      this.noteV2CallAction('end', 'host_ui');
      await this._telnyxCall.hangup(customHeaders);

      // On Android, end the call service after the Call Report V2 flush
      if (Platform.OS === 'android') {
        try {
          await callServiceFlushController.endCall(this._callId, this._callReportV2);
          console.log('Call: Android call service stop deferred for the Call Report V2 flush');
        } catch (error) {
          console.error('Call: Failed to end the Android call service:', error);
          // Don't fail the hangup if the service stop fails
        }
      }
    } catch (error) {
      console.error('Failed to hang up call:', error);
      throw error;
    }
  }

  /**
   * Put the call on hold
   */
  async hold(): Promise<void> {
    if (!CallStateHelpers.canHold(this.currentState)) {
      throw new Error(`Cannot hold call in state: ${this.currentState}`);
    }

    try {
      if (Platform.OS === 'ios') {
        const { callKitCoordinator } = await import('../callkit/callkit-coordinator');
        if (callKitCoordinator.isAvailable()) {
          const success = await callKitCoordinator.setHeldFromUI(this._telnyxCall, true);
          if (!success) {
            throw new Error('CallKit failed to hold call');
          }
          return;
        }
      }

      await this._telnyxCall.hold();
    } catch (error) {
      console.error('Failed to hold call:', error);
      throw error;
    }
  }

  /**
   * Resume the call from hold
   */
  async resume(): Promise<void> {
    if (!CallStateHelpers.canResume(this.currentState)) {
      throw new Error(`Cannot resume call in state: ${this.currentState}`);
    }

    try {
      if (Platform.OS === 'ios') {
        const { callKitCoordinator } = await import('../callkit/callkit-coordinator');
        if (callKitCoordinator.isAvailable()) {
          const success = await callKitCoordinator.setHeldFromUI(this._telnyxCall, false);
          if (!success) {
            throw new Error('CallKit failed to resume call');
          }
          return;
        }
      }

      await this._telnyxCall.unhold();
    } catch (error) {
      console.error('Failed to resume call:', error);
      throw error;
    }
  }

  /**
   * Mute the call
   */
  async mute(): Promise<void> {
    if (!CallStateHelpers.canToggleMute(this.currentState)) {
      throw new Error(`Cannot mute call in state: ${this.currentState}`);
    }

    try {
      this._telnyxCall.mute();
      this._isMuted.next(true);
    } catch (error) {
      console.error('Failed to mute call:', error);
      throw error;
    }
  }

  /**
   * Unmute the call
   */
  async unmute(): Promise<void> {
    if (!CallStateHelpers.canToggleMute(this.currentState)) {
      throw new Error(`Cannot unmute call in state: ${this.currentState}`);
    }

    try {
      this._telnyxCall.unmute();
      this._isMuted.next(false);
    } catch (error) {
      console.error('Failed to unmute call:', error);
      throw error;
    }
  }

  /**
   * Toggle mute state
   */
  async toggleMute(): Promise<void> {
    if (this.currentIsMuted) {
      await this.unmute();
    } else {
      await this.mute();
    }
  }

  /**
   * Send DTMF tones on this call.
   *
   * Each character in `digits` is sent as a Verto INFO message to the Telnyx
   * platform. Valid characters are `0-9`, `A-D`, `*`, and `#`; any other
   * characters are silently dropped by the underlying SDK.
   *
   * Only valid while the call is `ACTIVE` — will throw otherwise. Safe to call
   * with a single digit (e.g. for IVR dialpad presses) or a whole string
   * (e.g. `"123#"`).
   */
  async dtmf(digits: string): Promise<void> {
    if (this.currentState !== TelnyxCallState.ACTIVE) {
      throw new Error(`Cannot send DTMF in state: ${this.currentState}`);
    }

    try {
      await this._telnyxCall.dtmf(digits);
    } catch (error) {
      console.error('Failed to send DTMF:', error);
      throw error;
    }
  }

  /**
   * Set the call to connecting state (used for push notification calls when answered via CallKit)
   * @internal
   */
  setConnecting(): void {
    console.log('Call: Setting state to CONNECTING for push notification answer');
    this._droppedAt = null;
    this._callState.next(TelnyxCallState.CONNECTING);
  }

  /**
   * Clean up resources when the call is disposed
   */
  dispose(): void {
    this._stopDurationTimer();
    this._telnyxCall.off?.('telnyx.call.qualityMetrics', this._onQualityMetrics);
    this._callState.complete();
    this._isMuted.complete();
    this._isHeld.complete();
    this._duration.complete();
    this._qualityMetrics.complete();
  }

  /**
   * Set up listeners for the underlying Telnyx call
   */
  private _setupCallListeners(): void {
    // Map Telnyx call states to our simplified states
    this._telnyxCall.on('telnyx.call.state', (call: any, state: any) => {
      const telnyxState = this._mapToTelnyxCallState(state);

      if (telnyxState === TelnyxCallState.DROPPED) {
        if (this._droppedAt === null) {
          this._droppedAt = Date.now();
        }
      } else {
        this._droppedAt = null;
      }

      this._callState.next(telnyxState);

      // Keep the dedicated held observable derived from call state. Updating
      // this only after the low-level SDK emits its successful transition
      // preserves the previous value when hold/unhold signaling fails.
      if (telnyxState === TelnyxCallState.HELD) {
        this._isHeld.next(true);
      } else if (
        telnyxState === TelnyxCallState.ACTIVE ||
        CallStateHelpers.isTerminated(telnyxState)
      ) {
        this._isHeld.next(false);
      }

      // Start duration timer when call becomes active
      if (telnyxState === TelnyxCallState.ACTIVE && !this._startTime) {
        this._startDurationTimer();

        // Show ongoing call notification on Android when call becomes active
        // This covers both locally answered calls and calls that become active from remote side
        if (Platform.OS === 'android') {
          // A call (re)starting keeps the service up: any pending flush-driven stop
          // is superseded so the ended call's service stop cannot fire for it.
          callServiceFlushController.keepServiceForNewCall();
          (async () => {
            try {
              const { VoicePnBridge } = await import('../internal/voice-pn-bridge');

              // Extract caller information based on call direction
              let callerNumber: string | undefined;
              let callerName: string | undefined;

              if (this._isIncoming) {
                // For incoming calls, use the remote caller ID (who's calling us)
                callerNumber = this._telnyxCall.remoteCallerIdNumber;
                callerName = this._telnyxCall.remoteCallerIdName;
              } else {
                // For outgoing calls, use our own caller ID (what we're showing to them)
                // These are the values we set when making the call
                callerNumber = this._telnyxCall.localCallerIdNumber || this._originalCallerNumber;
                callerName = this._telnyxCall.localCallerIdName || this._originalCallerName;
              }

              // Fallback logic for better notification display - avoid "Unknown" when possible
              let displayName: string;
              let displayNumber: string;

              if (this._isIncoming) {
                // For incoming calls: use caller name or fall back to caller number, then destination
                displayName = callerName || callerNumber || this._destination;
                displayNumber = callerNumber || this._destination;
              } else {
                // For outgoing calls: use our caller ID or descriptive text
                displayName = callerName || `${this._destination}`;
                displayNumber = callerNumber || this._destination;
              }

              await VoicePnBridge.showOngoingCallNotification(
                displayName,
                displayNumber,
                this._callId
              );
              console.log('Call: Showed ongoing call notification on Android (call active)', {
                isIncoming: this._isIncoming,
                callerName: displayName,
                callerNumber: displayNumber,
              });
            } catch (error) {
              console.error('Call: Failed to show ongoing call notification on active:', error);
            }
          })();
        }
      }

      // Stop duration timer when call ends
      if (CallStateHelpers.isTerminated(telnyxState)) {
        this._stopDurationTimer();

        // Clean up ongoing call notification on Android when call ends
        if (Platform.OS === 'android') {
          (async () => {
            try {
              await callServiceFlushController.endCall(this._callId, this._callReportV2);
              console.log('Call: Android call service stop deferred for the Call Report V2 flush');
            } catch (error) {
              console.error('Call: Failed to end the Android call service on termination:', error);
            }
          })();
        }
      }
    });

    // Forward quality metrics from the underlying SDK
    // Subscribe to the event rather than the single onQualityMetrics slot, so
    // an app can still set that callback on the underlying call.
    this._telnyxCall.on('telnyx.call.qualityMetrics', this._onQualityMetrics);
  }

  /**
   * Map Telnyx SDK call states to our simplified call states
   */
  private _mapToTelnyxCallState(telnyxState: any): TelnyxCallState {
    // This mapping will depend on the actual Telnyx SDK call states
    // For now, using a basic mapping - this should be updated based on actual SDK
    switch (telnyxState) {
      case 'ringing':
      case 'new':
        return TelnyxCallState.RINGING;
      case 'connecting':
        return TelnyxCallState.CONNECTING;
      case 'active':
      case 'answered':
        return TelnyxCallState.ACTIVE;
      case 'held':
        return TelnyxCallState.HELD;
      case 'ended':
      case 'hangup':
        return TelnyxCallState.ENDED;
      case 'failed':
      case 'rejected':
        return TelnyxCallState.FAILED;
      case 'dropped':
        return TelnyxCallState.DROPPED;
      default:
        console.warn(`Unknown call state: ${telnyxState}`);
        return TelnyxCallState.RINGING;
    }
  }

  /**
   * Start the duration timer
   */
  private _startDurationTimer(): void {
    this._startTime = new Date();
    this._durationTimer = setInterval(() => {
      if (this._startTime) {
        const duration = Math.floor((Date.now() - this._startTime.getTime()) / 1000);
        this._duration.next(duration);
      }
    }, 1000);
  }

  /**
   * Stop the duration timer
   */
  private _stopDurationTimer(): void {
    if (this._durationTimer) {
      clearInterval(this._durationTimer);
      this._durationTimer = undefined;
    }
  }
}
