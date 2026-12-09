import { BehaviorSubject, Observable } from 'rxjs';
import { distinctUntilChanged, map } from 'rxjs/operators';
import { TelnyxRTC, Call as TelnyxCall, type CallOptions } from '@telnyx/react-native-voice-sdk';
import { Call } from '../../models/call';
import { TelnyxCallState } from '../../models/call-state';
import { SessionManager } from '../session/session-manager';
import { callKitCoordinator, type RemoteCallEndedReason } from '../../callkit/callkit-coordinator';

const MAX_RECENT_REMOTE_ENDS = 128;

export type CustomHeader = { name: string; value: string };
export type CustomHeaders = Record<string, string> | CustomHeader[];

/**
 * Central state machine for call management.
 *
 * This class manages all active calls, handles call state transitions,
 * and provides reactive streams for call-related state changes.
 */
export class CallStateController {
  private readonly _calls = new BehaviorSubject<Call[]>([]);
  private readonly _callMap = new Map<string, Call>();
  private readonly _callsDroppedWhileRinging = new WeakSet<Call>();
  private readonly _remotelyEndedRingingCalls = new Set<string>();
  private _disposed = false;
  private _listenerClient?: TelnyxRTC;

  // Callbacks for waiting for invite logic (used for push notifications)
  private _isWaitingForInvite?: () => boolean;
  private _onInviteAutoAccepted?: () => void;

  // Explicitly-tracked active call ID for multi-call scenarios.
  // When set, activeCall$/currentActiveCall prefer this call over the
  // first-match heuristic. Cleared automatically when the call reaches
  // a terminal state, or manually via clearActiveCall().
  private _activeCallId: string | null = null;

  constructor(private readonly _sessionManager: SessionManager) {
    console.log('CallStateController: Constructor called - instance created');
    // Don't set up client listeners here - client doesn't exist yet
    // Will be called when client is available
  }

  /**
   * Observable stream of all current calls
   */
  get calls$(): Observable<Call[]> {
    return this._calls.asObservable().pipe(distinctUntilChanged());
  }

  /**
   * Observable stream of the currently active call
   */
  get activeCall$(): Observable<Call | null> {
    return this.calls$.pipe(
      map((calls) => {
        const call = this._selectActiveCall(calls);
        return {
          call,
          callId: call?.callId ?? null,
          state: call?.currentState ?? null,
        };
      }),
      distinctUntilChanged(
        (previous, current) =>
          previous.callId === current.callId && previous.state === current.state
      ),
      map(({ call }) => call)
    );
  }

  /**
   * Current list of calls (synchronous access)
   */
  get currentCalls(): Call[] {
    return this._calls.value;
  }

  /**
   * Current active call (synchronous access)
   */
  get currentActiveCall(): Call | null {
    return this._selectActiveCall(this.currentCalls);
  }

  /**
   * Access any active call tracked by the client.
   * A call will be accessible until it has ended (transitioned to the ENDED state).
   * This matches the TelnyxRTC `getCall(callId)` method for multi-call support.
   *
   * @param callId The unique identifier of a call.
   * @returns The Call object that matches the requested callId, or null if not found.
   */
  getCall(callId: string): Call | null {
    return this._callMap.get(callId) || null;
  }

  /**
   * Set a call to connecting state (used for push notification calls when answered via CallKit)
   * @param callId The ID of the call to set to connecting state
   */
  setCallConnecting(callId: string): void {
    const call = this._callMap.get(callId);
    if (call) {
      console.log('CallStateController: Setting call to connecting state:', callId);
      call.setConnecting();
    } else {
      console.warn('CallStateController: Could not find call to set connecting:', callId);
    }
  }

  /**
   * Explicitly set the active call for multi-call scenarios.
   * When set, activeCall$ and currentActiveCall prefer this call over
   * the first-match heuristic. The ID is cleared automatically when the
   * call reaches a terminal state.
   * @param callId The ID of the call to mark as active
   */
  setActiveCall(callId: string): void {
    const call = this._callMap.get(callId);
    if (call) {
      this._activeCallId = callId;
      this._calls.next([...this.currentCalls]);
    } else {
      console.warn('CallStateController: Cannot set active call - call not found:', callId);
    }
  }

  /**
   * Clear the explicitly-tracked active call ID, reverting to the
   * first-match heuristic for active call selection.
   */
  clearActiveCall(): void {
    if (this._activeCallId !== null) {
      this._activeCallId = null;
      this._calls.next([...this.currentCalls]);
    }
  }

  /**
   * Find a call by its underlying Telnyx call ID
   * @param telnyxCall The Telnyx call object to find
   */
  findCallByTelnyxCall(telnyxCall: any): Call | null {
    for (const call of this._callMap.values()) {
      if (call.telnyxCall === telnyxCall || call.telnyxCall.callId === telnyxCall.callId) {
        return call;
      }
    }
    return null;
  }

  /**
   * Select the active call, preferring the explicitly-tracked call ID
   * over the first-match heuristic.
   */
  private _selectActiveCall(calls: Call[]): Call | null {
    if (this._activeCallId) {
      const tracked = calls.find((c) => c.callId === this._activeCallId);
      if (tracked && this._isNonTerminal(tracked)) {
        return tracked;
      }
    }
    // Fall back to first non-terminal call (backward compatible)
    return calls.find((c) => this._isNonTerminal(c)) || null;
  }

  /**
   * Check if a call is in a non-terminal (active or connecting) state.
   */
  private _isNonTerminal(call: Call): boolean {
    return (
      call.currentState === TelnyxCallState.RINGING ||
      call.currentState === TelnyxCallState.CONNECTING ||
      call.currentState === TelnyxCallState.ACTIVE ||
      call.currentState === TelnyxCallState.HELD
    );
  }

  /**
   * Initialize client listeners when the Telnyx client becomes available
   * This should be called by the session manager after client creation
   */
  initializeClientListeners(): void {
    const telnyxClient = this._sessionManager.telnyxClient;

    console.log('CallStateController: initializeClientListeners called');
    console.log('CallStateController: Current client exists:', !!telnyxClient);

    if (!telnyxClient) {
      console.log('CallStateController: No telnyxClient available, skipping listener setup');
      return;
    }

    // Skip redundant listener setup — SessionManager calls _onClientReady
    // twice during connect/reconnect (once before connection, once on
    // telnyx.client.ready event). _setupClientListeners() already
    // removes old listeners before re-adding, so this guard skips the
    // redundant off→on churn rather than preventing actual duplicates.
    if (this._listenerClient === telnyxClient) {
      console.log(
        'CallStateController: Listeners already registered for this client instance, skipping'
      );
      return;
    }

    this._setupClientListeners();

    // CallKit integration now handled by CallKitCoordinator
    console.log('CallStateController: Using CallKitCoordinator for CallKit integration');
  }

  /**
   * Initiate a new outgoing call
   */
  async newCall(
    destination: string,
    callerName?: string,
    callerNumber?: string,
    customHeaders?: CustomHeaders
  ): Promise<Call> {
    if (this._disposed) {
      throw new Error('CallStateController has been disposed');
    }

    if (!this._sessionManager.telnyxClient) {
      throw new Error('Telnyx client not available');
    }

    try {
      // Create the call using the Telnyx SDK
      const callOptions: CallOptions = {
        destinationNumber: destination,
        callerIdName: callerName,
        callerIdNumber: callerNumber,
        customHeaders: this._normalizeCustomHeaders(customHeaders),
        peerConnectionOptions: {
          useTrickleIce: this._sessionManager.useTrickleIce,
        },
      };
      const telnyxCall = await this._sessionManager.telnyxClient.newCall(callOptions);

      // Create our wrapper Call object
      const call = new Call(
        telnyxCall,
        telnyxCall.callId || this._generateCallId(),
        destination,
        false, // outgoing call
        false, // not reattached
        callerName || destination, // use destination as fallback for caller name
        callerNumber // original caller number
      );

      // Add to our call tracking
      this._addCall(call);

      return call;
    } catch (error) {
      console.error('Failed to create new call:', error);
      throw error;
    }
  }

  /**
   * Normalize public custom headers into the format expected by the underlying SDK.
   */
  private _normalizeCustomHeaders(customHeaders?: CustomHeaders): CustomHeader[] | undefined {
    if (!customHeaders) {
      return undefined;
    }

    if (Array.isArray(customHeaders)) {
      return customHeaders;
    }

    return Object.entries(customHeaders).map(([name, value]) => ({ name, value }));
  }

  /**
   * Set callbacks for waiting for invite logic (used for push notifications)
   */
  setWaitingForInviteCallbacks(callbacks: {
    isWaitingForInvite: () => boolean;
    onInviteAutoAccepted: () => void;
  }): void {
    this._isWaitingForInvite = callbacks.isWaitingForInvite;
    this._onInviteAutoAccepted = callbacks.onInviteAutoAccepted;
  }

  /**
   * Clear all tracked calls. Called when the session disconnects so that
   * calls left in non-terminal states (because the socket died before
   * their ENDED/FAILED events could arrive) don't accumulate as ghosts
   * across reconnect cycles.
   */
  clearAllCalls(): void {
    if (this._callMap.size === 0) {
      return;
    }

    console.log(
      `CallStateController: Clearing ${this._callMap.size} tracked call(s) on disconnect`
    );

    for (const call of this._callMap.values()) {
      try {
        call.dispose();
      } catch (error) {
        console.warn('CallStateController: Error disposing call during clear:', error);
      }
    }
    this._callMap.clear();
    this._activeCallId = null;
    this._calls.next([]);
  }

  /**
   * Dispose of the controller and clean up resources
   */
  dispose(): void {
    if (this._disposed) {
      return;
    }

    this._disposed = true;
    this._removeClientListeners();

    // Dispose of all calls
    this.currentCalls.forEach((call) => call.dispose());
    this._callMap.clear();
    this._activeCallId = null;

    // CallKit cleanup is now handled by CallKitCoordinator automatically

    this._calls.complete();
  }

  /**
   * Set up event listeners for the Telnyx client
   */
  private _setupClientListeners(): void {
    console.log('CallStateController: Setting up client listeners...');

    const telnyxClient = this._sessionManager.telnyxClient;

    if (!telnyxClient) {
      console.log('CallStateController: No telnyxClient available yet, skipping listener setup');
      return;
    }

    this._removeClientListeners();
    this._listenerClient = telnyxClient;

    console.log('CallStateController: TelnyxClient found, setting up incoming call listener');
    console.log('CallStateController: Client instance:', telnyxClient.constructor.name);

    // Listen for incoming calls
    telnyxClient.on('telnyx.call.incoming', this._handleTelnyxIncomingCall);

    // Listen for reattached calls (after network reconnection)
    telnyxClient.on('telnyx.call.reattached', this._handleTelnyxReattachedCall);

    // Verify listeners are set up
    const incomingListeners = telnyxClient.listenerCount('telnyx.call.incoming');
    const reattachedListeners = telnyxClient.listenerCount('telnyx.call.reattached');
    console.log(
      'CallStateController: Listeners registered - incoming:',
      incomingListeners,
      'reattached:',
      reattachedListeners
    );

    // Listen for call state changes from the TelnyxRTC client (multi-call support)
    telnyxClient.on('telnyx.call.stateChanged', this._handleTelnyxCallStateChanged);

    // Listen for call removal events from TelnyxRTC (multi-call support)
    telnyxClient.on('telnyx.call.removed', this._handleTelnyxCallRemoved);

    // A caller can hang up while PushKit is reconnecting the socket, before
    // an INVITE creates a Call object. Forward that terminal event so the
    // already-presented CallKit call is dismissed.
    telnyxClient.on('telnyx.call.remoteEnded', this._handleRemoteCallEnded);

    console.log('CallStateController: Client listeners set up successfully');
  }

  private _removeClientListeners(): void {
    if (!this._listenerClient) {
      return;
    }

    this._listenerClient.off('telnyx.call.incoming', this._handleTelnyxIncomingCall);
    this._listenerClient.off('telnyx.call.reattached', this._handleTelnyxReattachedCall);
    this._listenerClient.off('telnyx.call.stateChanged', this._handleTelnyxCallStateChanged);
    this._listenerClient.off('telnyx.call.removed', this._handleTelnyxCallRemoved);
    this._listenerClient.off('telnyx.call.remoteEnded', this._handleRemoteCallEnded);
    this._listenerClient = undefined;
  }

  private _handleTelnyxIncomingCall = (telnyxCall: TelnyxCall, msg: any): void => {
    console.log('CallStateController: Incoming call received:', telnyxCall.callId);
    this._handleIncomingCall(telnyxCall, msg, false);
  };

  private _handleTelnyxReattachedCall = (telnyxCall: TelnyxCall, msg: any): void => {
    console.log('CallStateController: Reattached call received:', telnyxCall.callId);
    this._handleIncomingCall(telnyxCall, msg, true);
  };

  private _handleRemoteCallEnded = (callId: string, reason: RemoteCallEndedReason): void => {
    console.log('CallStateController: Pending push call ended remotely', {
      callId,
      reason,
    });

    const pendingPushEnd = callKitCoordinator
      .handlePendingPushCallRemoteEnded(callId, reason)
      .catch((error) => {
        console.error('CallStateController: Failed to end pending push CallKit call:', error);
        return false;
      });

    const identity = callId.toLowerCase();
    const call = [...this._callMap.values()].find(
      (tracked) =>
        tracked.callId.toLowerCase() === identity ||
        callKitCoordinator.getCallKitUUID(tracked.telnyxCall)?.toLowerCase() === identity
    );
    if (!call || !this._canRecoverRingingCall(call)) {
      return;
    }

    this._remotelyEndedRingingCalls.add(call.callId);
    if (this._remotelyEndedRingingCalls.size > MAX_RECENT_REMOTE_ENDS) {
      const oldest = this._remotelyEndedRingingCalls.values().next();
      if (!oldest.done) {
        this._remotelyEndedRingingCalls.delete(oldest.value);
      }
    }

    // The client emits remoteEnded before the current signaling call consumes
    // the BYE. Let its regular state listener publish ENDED first. A call left
    // over from a disconnected socket may never receive that transition.
    void Promise.resolve()
      .then(async () => {
        if (this._callMap.get(call.callId) !== call || !this._canRecoverRingingCall(call)) {
          return;
        }

        call.markRemoteEnded();
        if (!(await pendingPushEnd)) {
          await callKitCoordinator.endStaleRingingCall(call.telnyxCall);
        }
      })
      .catch((error) => {
        console.error('CallStateController: Failed to finish an interrupted incoming call:', error);
      });
  };

  private _canRecoverRingingCall(call: Call): boolean {
    return (
      call.isIncoming &&
      (call.currentState === TelnyxCallState.RINGING ||
        (call.currentState === TelnyxCallState.DROPPED && this._callsDroppedWhileRinging.has(call)))
    );
  }

  private _handleTelnyxCallStateChanged = (telnyxCall: TelnyxCall, state: string): void => {
    console.log(
      'CallStateController: Call state changed from TelnyxRTC:',
      telnyxCall.callId,
      state
    );
    // Find our wrapper call and update if needed
    const call = this.findCallByTelnyxCall(telnyxCall);
    if (call) {
      console.log(
        'CallStateController: Found wrapper call, state sync handled by Call subscription'
      );
    }
  };

  private _handleTelnyxCallRemoved = (callId: string): void => {
    console.log('CallStateController: Call removed from TelnyxRTC:', callId);
    // The call cleanup is already handled by our call state subscription.
    // This event is informational for logging/debugging.
  };

  /**
   * Handle incoming call or reattached call
   */
  private _handleIncomingCall(
    telnyxCall: TelnyxCall,
    inviteMsg?: any,
    isReattached: boolean = false
  ): void {
    const callId = telnyxCall.callId || this._generateCallId();
    if (this._remotelyEndedRingingCalls.has(callId)) {
      return;
    }

    console.log(
      'CallStateController: Handling incoming call:',
      callId,
      'isReattached:',
      isReattached
    );
    console.log('CallStateController: TelnyxCall object:', telnyxCall);
    console.log('CallStateController: Invite message:', inviteMsg);

    // For reattached calls, remove existing call and create new one
    if (isReattached && this._callMap.has(callId)) {
      console.log('CallStateController: Removing existing call for reattachment');
      const existingCall = this._callMap.get(callId);
      if (existingCall) {
        console.log(
          'CallStateController: Existing call state before removal:',
          existingCall.currentState
        );
        this._removeCall(callId);
      }
    }

    // Check if we already have this call (for non-reattached calls)
    if (this._callMap.has(callId) && !isReattached) {
      const existingCall = this._callMap.get(callId);
      if (
        !existingCall ||
        existingCall.telnyxCall === telnyxCall ||
        !this._canRecoverRingingCall(existingCall)
      ) {
        console.log('Call already exists:', callId);
        return;
      }

      // An INVITE for a call still tracked as RINGING or DROPPED is a
      // re-delivery from the gateway after a network interruption
      // (VSDK-1423): the socket was re-established and the still-pending
      // incoming call was offered again. Adopt the replacement call instead
      // of ignoring it, so the call is answerable again with the same
      // CallKit presentation it already had.
      console.log(
        'CallStateController: Re-delivered INVITE for a pending call, recovering:',
        callId
      );
      this._removeCall(callId);
      const existingCallKitUUID = callKitCoordinator.isAvailable()
        ? callKitCoordinator.getCallKitUUID(existingCall.telnyxCall)
        : null;
      if (existingCallKitUUID && !(telnyxCall as any)._callKitUUID) {
        // Keep answering the CallKit call that is already ringing for this
        // pending call instead of reporting a second incoming call.
        (telnyxCall as any)._callKitUUID = existingCallKitUUID;
      }
    }

    // Get caller information from the invite message (preferred) or fallback to TelnyxCall
    let callerNumber = '';
    let callerName = '';

    if (inviteMsg && inviteMsg.params) {
      callerNumber = inviteMsg.params.caller_id_number || '';
      callerName = inviteMsg.params.caller_id_name || '';
      console.log(
        'CallStateController: Extracted caller info from invite - Number:',
        callerNumber,
        'Name:',
        callerName
      );
    } else {
      // Fallback to TelnyxCall properties
      callerNumber = telnyxCall.remoteCallerIdNumber || '';
      callerName = telnyxCall.remoteCallerIdName || '';
      console.log(
        'CallStateController: Extracted caller info from TelnyxCall - Number:',
        callerNumber,
        'Name:',
        callerName
      );
    }

    // Use smart fallbacks - prefer caller number over "Unknown"
    const finalCallerNumber = callerNumber || 'Unknown Number';
    const finalCallerName = callerName || callerNumber || 'Unknown Caller';

    // Create our wrapper Call object
    const call = new Call(
      telnyxCall,
      callId,
      finalCallerNumber, // Use caller number as destination for incoming calls
      true, // incoming call
      isReattached, // pass the reattached flag
      finalCallerName, // use caller name or fallback to number
      finalCallerNumber // use caller number
    );

    // Add to our call tracking - CallKit integration happens in _addCall
    this._addCall(call);
  }

  /**
   * Add a call to our tracking
   */
  private _addCall(call: Call): void {
    this._callMap.set(call.callId, call);

    // Auto-track as active if no active call is currently set
    if (this._activeCallId === null) {
      this._activeCallId = call.callId;
    }

    const currentCalls = this.currentCalls;
    currentCalls.push(call);
    this._calls.next([...currentCalls]);

    // Integrate with CallKit using CallKitCoordinator
    if (callKitCoordinator.isAvailable()) {
      // Get the underlying TelnyxCall for CallKitCoordinator
      const telnyxCall = call.telnyxCall;

      // Check if this call already has CallKit integration (e.g., from push notification)
      const existingCallKitUUID = callKitCoordinator.getCallKitUUID(telnyxCall);

      if (existingCallKitUUID) {
        console.log(
          'CallStateController: Linking push-created CallKit call to its signaling call:',
          existingCallKitUUID
        );
        callKitCoordinator.linkExistingCallKitCall(telnyxCall, existingCallKitUUID);
      } else if (call.isIncoming) {
        // Handle incoming call with CallKit (only if not already integrated)
        console.log('CallStateController: Reporting incoming call to CallKitCoordinator');
        callKitCoordinator.reportIncomingCall(telnyxCall, call.callerName, call.callerNumber);
      } else {
        // Handle outgoing call with CallKit
        console.log('CallStateController: Starting outgoing call with CallKitCoordinator');
        callKitCoordinator.startOutgoingCall(telnyxCall, call.destination, call.destination);
      }
    }

    // Listen for call state changes - CallKitCoordinator handles this automatically
    let previousState: TelnyxCallState | undefined;
    call.callState$.subscribe((state) => {
      if (state === TelnyxCallState.DROPPED && previousState === TelnyxCallState.RINGING) {
        this._callsDroppedWhileRinging.add(call);
      } else {
        this._callsDroppedWhileRinging.delete(call);
      }
      previousState = state;

      // CallKitCoordinator automatically updates CallKit via setupWebRTCCallListeners
      console.log('CallStateController: Call state changed to:', state);

      // Re-emit the call list so calls$/activeCall$ subscribers see state changes.
      // distinctUntilChanged uses reference equality; without a new array
      // reference, non-terminal transitions leave activeCall$ stale.
      this._calls.next([...this.currentCalls]);

      // Clean up when call ends - delay to next tick so external subscribers
      // receive the ENDED/FAILED state before the call is disposed
      if (state === TelnyxCallState.ENDED || state === TelnyxCallState.FAILED) {
        // Clear active call ID if the ending call was the tracked active call
        if (this._activeCallId === call.callId) {
          this._activeCallId = null;
        }

        setTimeout(() => {
          if (this._callMap.get(call.callId) === call) {
            this._removeCall(call.callId);
          }
        }, 0);
      }
    });
  }

  /**
   * Remove a call from our tracking
   */
  private _removeCall(callId: string): void {
    const call = this._callMap.get(callId);
    if (call) {
      console.log('CallStateController: Removing call:', callId);

      // CallKit cleanup is handled automatically by CallKitCoordinator

      call.dispose();
      this._callMap.delete(callId);

      const currentCalls = this.currentCalls.filter((c) => c.callId !== callId);
      this._calls.next(currentCalls);
    }
  }

  /**
   * Generate a unique call ID
   */
  private _generateCallId(): string {
    return `call_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }
}
