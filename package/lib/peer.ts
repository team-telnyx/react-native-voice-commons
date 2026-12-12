import { v2PeerConfiguration } from './call-report-v2-media';
import { V2TimingMarks } from './v2-host-events';
import log from 'loglevel';
import {
  mediaDevices,
  RTCPeerConnection,
  RTCSessionDescription,
  MediaStream,
} from 'react-native-webrtc';
import type { MediaTrackConstraints } from 'react-native-webrtc/lib/typescript/Constraints';
import type RTCIceCandidateEvent from 'react-native-webrtc/lib/typescript/RTCIceCandidateEvent';
import type { RTCSessionDescriptionInit } from 'react-native-webrtc/lib/typescript/RTCSessionDescription';
import type RTCTrackEvent from 'react-native-webrtc/lib/typescript/RTCTrackEvent';
import type { CallOptions } from './call-options';
import { redactSensitiveFields } from './redact';
import type { DeferredPromise } from './promise';
import { createDeferredPromise } from './promise';
import type { WebRTCReporter } from './webrtc-reporter';
import { DEFAULT_PROD_ICE_SERVERS } from './ice-servers';

type MediaConstraints = {
  audio?: boolean | MediaTrackConstraints;
  video?: boolean | MediaTrackConstraints;
};

export type TrickleIceCandidate = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
};

export class Peer {
  public static createOffer = async (callOptions: CallOptions, onPeerReady?: (peer: Peer) => void) => {
    const peer = await new Peer(callOptions)
      .createPeerConnection()
      .attachLocalStream({ audio: true, video: false });
    onPeerReady?.(peer);
    await peer.createOffer();

    if (!peer.useTrickleIce) {
      await peer.waitForIceGatheringComplete();
    }

    return peer;
  };

  public mediaConstraints: MediaConstraints;
  private instance: RTCPeerConnection | null;
  private v2Configuration?: ReturnType<typeof v2PeerConfiguration>;

  public get v2MediaConfiguration() {
    return this.v2Configuration;
  }
  private options: CallOptions;
  private iceGatheringComplete: DeferredPromise<boolean> | null;
  private reporter: WebRTCReporter | null = null;
  private pendingRemoteCandidates: TrickleIceCandidate[] = [];
  private pendingLocalCandidates: TrickleIceCandidate[] = [];
  private pendingLocalEndOfCandidates = false;
  private localCandidateDispatchEnabled = false;

  /** Callback for local Trickle ICE candidates. Call owns signaling transport. */
  public onLocalCandidate: ((candidate: TrickleIceCandidate) => void) | null = null;

  /** Callback for local ICE completion when Trickle ICE is enabled. */
  public onLocalEndOfCandidates: (() => void) | null = null;

  /** Callback for logging peer events to call report collector */
  public onPeerEventLog: ((event: string, context: Record<string, unknown>) => void) | null = null;

  /**
   * Callback for ICE connection state changes. Call feeds the signaling
   * health monitor (VSDK-679) with these events.
   */
  public onIceStateChange: ((state: string) => void) | null = null;

  /**
   * Callback for peer connection state changes, kept separate from ICE so
   * the signaling health monitor can tell a peer-connection failure (which
   * can coexist with connected ICE) from an ICE failure.
   */
  public onPeerConnectionStateChange: ((state: string) => void) | null = null;

  /**
   * Callback for every gathered local ICE candidate, for Call Report V2
   * observations. Independent of Trickle ICE: gathered candidates are
   * reported to telemetry even when they are not signaled.
   */
  public onV2LocalCandidate: ((candidate: TrickleIceCandidate) => void) | null = null;
  /** Call Report V2: an ICE or peer connection state transition (native #903 state callbacks). */
  public onV2PeerStateChange: (() => void) | null = null;
  /** B3: getUserMedia granted this peer's stream; read once by the call's V2 report. */
  private v2MediaGranted = false;

  /** B3: true once after this peer's own getUserMedia granted the local stream. */
  public takeV2MediaGranted(): boolean {
    const granted = this.v2MediaGranted;
    this.v2MediaGranted = false;
    return granted;
  }

  /** True while any gathered local candidate has been observed for V2 timing. */
  private v2IceGatheringStartedAtMs: number | null = null;
  private v2IceGatheringStateName: string | null = null;
  /** JS call_timings marks of this peer (performance-mark suffixes); the call merges them. */
  public readonly v2Marks = new V2TimingMarks();

  /** True while an ICE restart exchange is in progress on this peer. */
  public isIceRestarting = false;
  private restartIceTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private static readonly ICE_RESTART_TIMEOUT_MS = 15000;

  constructor(options: CallOptions) {
    this.instance = null;
    this.iceGatheringComplete = null;
    this.mediaConstraints = { audio: true, video: false };
    this.options = options;
  }

  /**
   * Set the WebRTC reporter for debug stats collection
   */
  public setReporter(reporter: WebRTCReporter | null): void {
    this.reporter = reporter;
  }

  /**
   * Get the underlying RTCPeerConnection instance
   */
  public getPeerConnection(): RTCPeerConnection | null {
    return this.instance;
  }

  /**
   * Get the ICE servers configuration
   */
  public getIceServers(): RTCIceServer[] {
    return this.getIceServersInternal();
  }

  public close = () => {
    log.debug('[Peer] Closing peer connection');
    if (this.restartIceTimeoutId) {
      clearTimeout(this.restartIceTimeoutId);
      this.restartIceTimeoutId = null;
    }
    this.isIceRestarting = false;
    if (this.instance) {
      this.instance.close();
      this.instance = null;
    }
    if (this.iceGatheringComplete) {
      // Inbound pre-accept flows may never await ICE completion. Attach a handler
      // before rejecting so close() is marked handled while awaited callers still reject.
      this.iceGatheringComplete.promise.catch(() => {});
      this.iceGatheringComplete.reject(new Error('Peer connection closed'));
      this.iceGatheringComplete = null;
    }
    this.options.localStream?.getTracks().forEach((track) => {
      track.stop();
    });
    this.options.localStream = undefined;
    this.options.remoteStream?.getTracks().forEach((track) => {
      track.stop();
    });
    this.options.remoteStream = undefined;
    this.pendingRemoteCandidates = [];
    this.pendingLocalCandidates = [];
    this.pendingLocalEndOfCandidates = false;
    this.localCandidateDispatchEnabled = false;
    return this;
  };

  public setRemoteDescription = async (session: RTCSessionDescriptionInit) => {
    try {
      return await this.setRemoteDescriptionStrict(session);
    } catch (error) {
      log.error('[Peer] Error setting remote description', error);
      return this;
    }
  };

  public setRemoteDescriptionStrict = async (session: RTCSessionDescriptionInit) => {
    if (!this.instance) {
      throw new Error('[Peer] Peer connection not created');
    }
    // The log copy is derived from a materialized snapshot of the two
    // dictionary members the description constructor reads, never from a
    // fresh walk of the original: redactSensitiveFields walks enumerable
    // own properties, so redacting `session` directly would evaluate every
    // stateful own accessor BEFORE `new RTCSessionDescription(session)`
    // reads it — a second read can throw (failing remote-description
    // setup) or return an incrementing value (making the logged and applied
    // SDP differ), even when debug logging is disabled. Materializing
    // `type` and `sdp` exactly once — each read replacing the read the
    // constructor itself would perform — keeps every accessor at one read
    // total, and it keeps prototype-backed inits working (a bare
    // JSON.stringify only covers own enumerable properties, so a
    // prototype-getter init serializes to {} and would lose its SDP). The
    // redacted log copy derives from the snapshot; a redaction failure
    // fails closed to the marker and never gates setup.
    const snapshot: Record<string, unknown> = {};
    for (const member of ['type', 'sdp'] as const) {
      if (member in session) {
        snapshot[member] = (session as Record<string, unknown>)[member];
      }
    }
    let logCopy: unknown = '[REDACTED]';
    try {
      logCopy = redactSensitiveFields(snapshot);
    } catch (error) {
      log.debug('Setting remote description (redaction failed)');
    }

    log.debug('[Peer] Setting remote description', logCopy);
    await this.instance.setRemoteDescription(
      new RTCSessionDescription(snapshot as RTCSessionDescriptionInit)
    );
    this.v2Marks.mark('set-remote-description');
    await this.flushPendingRemoteCandidates();
    return this;
  };
  public get remoteDescription() {
    if (!this.instance) {
      throw new Error('[Peer] Peer connection not created');
    }
    return this.instance.remoteDescription;
  }

  public get localDescription() {
    if (!this.instance) {
      throw new Error('[Peer] Peer connection not created');
    }
    return this.instance.localDescription;
  }

  public createPeerConnection = () => {
    log.debug('[Peer] Creating peer connection');

    this.iceGatheringComplete = createDeferredPromise(1000);
    const configuration: NonNullable<ConstructorParameters<typeof RTCPeerConnection>[0]> = {
      bundlePolicy: this.options.peerConnectionOptions?.bundlePolicy || 'max-compat',
      iceServers: this.getIceServers(),
      iceTransportPolicy: this.options.peerConnectionOptions?.iceTransportPolicy || 'all',
      rtcpMuxPolicy: this.options.peerConnectionOptions?.rtcpMuxPolicy || 'require',
      iceCandidatePoolSize: this.options.peerConnectionOptions?.prefetchIceCandidates ? 10 : 0,
    };
    this.v2Configuration = v2PeerConfiguration(configuration);
    const instance = new RTCPeerConnection(configuration);

    this.instance = instance;
    this.v2Marks.mark('new-peer');
    this.instance.addEventListener('icecandidate', this.onIceCandidate);
    this.instance.addEventListener('icecandidateerror', this.onIceCandidateError);
    this.instance.addEventListener('icegatheringstatechange', this.onIceGatheringStateChange);

    this.instance.addEventListener('connectionstatechange', this.onConnectionStateChange);
    this.instance.addEventListener('iceconnectionstatechange', this.onIceConnectionStateChange);
    this.instance.addEventListener('signalingstatechange', this.onSignalingStateChange);
    this.instance.addEventListener('track', this.onTrackEvent);

    return this;
  };

  public createAnswer = async () => {
    if (!this.instance) {
      throw new Error('[Peer] Cannot create answer before peer connection');
    }
    this.v2Marks.mark('start-negotiation');
    const answer = await this.instance.createAnswer();
    this.v2Marks.mark('create-answer');
    await this.instance.setLocalDescription(answer).then(() => this.v2Marks.mark('set-local-description')).catch((error) => {
      log.error('[Peer] Error setting local description', error);
    });

    return this;
  };
  public createOffer = async () => {
    if (!this.instance) {
      throw new Error('[Peer] Cannot create offer before peer connection');
    }
    this.v2Marks.mark('start-negotiation');
    const offer = await this.instance.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: false,
    });
    this.v2Marks.mark('create-offer');

    await this.instance.setLocalDescription(offer).then(() => this.v2Marks.mark('set-local-description')).catch((error) => {
      log.error('[Peer] Error setting local description', error);
    });

    return this;
  };

  public attachLocalStream = async (constraints: MediaConstraints) => {
    log.debug('[Peer] Attaching local stream', constraints);
    if (!this.instance) {
      throw new Error('[Peer] Peer connection not created');
    }
    this.mediaConstraints = constraints;

    if (this.options.localStream == null) {
      this.options.localStream = await mediaDevices.getUserMedia(constraints);
      this.v2MediaGranted = true;
      this.v2Marks.mark('get-user-media');
    }

    this.options.localStream.getTracks().forEach((track) => {
      log.debug('[Peer] Adding track', track);
      this.instance?.addTrack(track, this.options.localStream!);
    });
    this.v2Marks.mark('peer-creation-end');

    return this;
  };

  public waitForIceGatheringComplete = async () => {
    if (!this.iceGatheringComplete) {
      throw new Error('Ice gathering not started');
    }
    await this.iceGatheringComplete.promise;
    log.debug('[Peer] ICE gathering complete');
    return this;
  };

  public get useTrickleIce(): boolean {
    return Boolean(this.options.peerConnectionOptions?.useTrickleIce);
  }

  public flushPendingLocalCandidates = () => {
    this.localCandidateDispatchEnabled = true;
    while (this.pendingLocalCandidates.length > 0) {
      const candidate = this.pendingLocalCandidates.shift()!;
      this.onLocalCandidate?.(candidate);
    }
    if (this.pendingLocalEndOfCandidates) {
      this.pendingLocalEndOfCandidates = false;
      this.onLocalEndOfCandidates?.();
    }
    return this;
  };

  public clearPendingLocalCandidates = () => {
    this.pendingLocalCandidates = [];
    this.pendingLocalEndOfCandidates = false;
    return this;
  };

  public addRemoteCandidate = async (candidate: TrickleIceCandidate) => {
    if (!this.instance) {
      throw new Error('[Peer] Peer connection not created');
    }
    if (!this.instance.remoteDescription) {
      log.debug('[Peer] Queueing remote ICE candidate until remote description is set');
      this.pendingRemoteCandidates.push(candidate);
      return this;
    }
    // react-native-webrtc accepts RTCIceCandidateInit here, but its TS surface
    // can lag the native implementation.
    await (this.instance as any).addIceCandidate(candidate).catch((error: unknown) => {
      log.error('[Peer] Error adding remote ICE candidate', error);
    });
    return this;
  };

  public addRemoteEndOfCandidates = async () => {
    if (!this.instance) {
      throw new Error('[Peer] Peer connection not created');
    }
    if (!this.instance.remoteDescription) {
      return this;
    }
    if (typeof (this.instance as any).addIceCandidate === 'function') {
      // Some RN WebRTC versions ignore or reject null end-of-candidates.
      // Treat that as non-fatal because candidates have already been delivered.
      await (this.instance as any).addIceCandidate(null).catch((error: unknown) => {
        log.debug('[Peer] Remote end-of-candidates ignored by peer connection', error);
      });
    }
    return this;
  };

  private flushPendingRemoteCandidates = async () => {
    while (this.pendingRemoteCandidates.length > 0) {
      const candidate = this.pendingRemoteCandidates.shift()!;
      await this.addRemoteCandidate(candidate);
    }
  };

  private emitOrQueueLocalCandidate(candidate: TrickleIceCandidate) {
    if (this.localCandidateDispatchEnabled) {
      this.onLocalCandidate?.(candidate);
      return;
    }
    this.pendingLocalCandidates.push(candidate);
  }

  private emitOrQueueLocalEndOfCandidates() {
    if (this.localCandidateDispatchEnabled) {
      this.onLocalEndOfCandidates?.();
      return;
    }
    this.pendingLocalEndOfCandidates = true;
  }

  public setMediaStreamState = (stream: MediaStream, enabled: boolean) => {
    log.debug('[Peer] Setting media stream state', { enabled, stream });
    if (!stream) {
      throw new Error('[Peer] No media stream to set state');
    }
    stream.getTracks().forEach((track) => {
      log.debug('[Peer] Track state set', { track, enabled });
      track.enabled = enabled;
    });
    return this;
  };

  /**
   * Restart ICE on the live peer connection and produce a renegotiation offer.
   *
   * Mirrors the production JS SDK Peer.restartIce(): applies the underlying
   * restartIce capability when available, creates a new offer with
   * `iceRestart`, applies it as the local description, and (for non-trickle
   * calls) waits for ICE gathering to complete so the full SDP can be sent.
   *
   * The caller (Call/RecoveryCoordinator) owns the signaling exchange and
   * the answer application; this method only covers the local side.
   *
   * @returns The local offer SDP after the restart was applied.
   * @throws When no peer connection exists or the offer cannot be created.
   */
  public restartIce = async (): Promise<string> => {
    const instance = this.instance;
    if (!instance) {
      log.warn('[Peer] ICE restart: no peer connection instance');
      throw new Error('[Peer] ICE restart: no peer connection instance');
    }
    if (this.isIceRestarting) {
      log.debug('[Peer] ICE restart: already in progress, skipping');
      throw new Error('[Peer] ICE restart: already in progress');
    }

    this.isIceRestarting = true;

    // Safety net: if the Modify exchange never completes, clear the flag so
    // a later recovery attempt is not permanently blocked. The recovery
    // coordinator owns the actual fallback decision on its own timer.
    this.restartIceTimeoutId = setTimeout(() => {
      if (this.isIceRestarting) {
        log.warn('[Peer] ICE restart: exchange timed out, clearing restarting flag');
        this.isIceRestarting = false;
      }
      this.restartIceTimeoutId = null;
    }, Peer.ICE_RESTART_TIMEOUT_MS);

    try {
      // Recreate the ICE-gathering deferred for this restart: the one created
      // in createPeerConnection was resolved and cleared once the initial
      // gathering completed, so without a fresh deferred
      // waitForIceGatheringComplete() throws 'Ice gathering not started' for
      // every restart when useTrickleIce is disabled (the default) and the
      // coordinator falls back to reconnect/reattach unnecessarily. Created
      // before the restart exchange so every gathering event fired by
      // restartIce()/createOffer/setLocalDescription resolves it.
      this.iceGatheringComplete = createDeferredPromise(1000);

      // Newer react-native-webrtc versions expose restartIce(); older ones
      // restart ICE implicitly via createOffer({ iceRestart: true }).
      if (typeof (instance as any).restartIce === 'function') {
        (instance as any).restartIce();
      }

      const offer = await instance.createOffer({ iceRestart: true } as any);
      await instance.setLocalDescription(offer);

      if (!this.useTrickleIce) {
        log.debug('[Peer] ICE restart offer applied, waiting for ICE gathering');
        await this.waitForIceGatheringComplete();
      }

      const sdp = this.instance?.localDescription?.sdp ?? offer.sdp;
      if (!sdp) {
        throw new Error('[Peer] ICE restart: local SDP not available after restart');
      }

      log.info('[Peer] ICE restart offer applied');
      return sdp;
    } catch (error) {
      this.isIceRestarting = false;
      if (this.restartIceTimeoutId) {
        clearTimeout(this.restartIceTimeoutId);
        this.restartIceTimeoutId = null;
      }
      throw error;
    }
  };

  /**
   * End the current ICE restart cycle (clears the flag and pending timer).
   * Safe to call multiple times — only the first invocation has an effect.
   */
  public finishIceRestart = (): void => {
    if (!this.isIceRestarting) {
      return;
    }
    this.isIceRestarting = false;
    if (this.restartIceTimeoutId) {
      clearTimeout(this.restartIceTimeoutId);
      this.restartIceTimeoutId = null;
    }
  };

  public getIceConnectionState = (): string | null => {
    return this.instance?.iceConnectionState ?? null;
  };

  public getConnectionState = (): string | null => {
    return this.instance?.connectionState ?? null;
  };

  /**
   * Milliseconds since V2-visible ICE gathering started, or null before the
   * first gathered candidate or gathering transition.
   */
  public get sinceIceGatheringStartedMs(): number | null {
    if (this.v2IceGatheringStartedAtMs == null) return null;
    return Math.min(Math.max(0, Date.now() - this.v2IceGatheringStartedAtMs), 2147483647);
  }

  public get iceGatheringStateName(): string | null {
    return this.v2IceGatheringStateName;
  }

  private onIceGatheringStateChange = () => {
    const iceGatheringState = this.instance?.iceGatheringState;
    log.debug('[Peer] ICE gathering state change', iceGatheringState);

    if (typeof iceGatheringState === 'string' && iceGatheringState.length > 0) {
      this.v2IceGatheringStateName = iceGatheringState.toLowerCase();
      if (this.v2IceGatheringStateName === 'gathering') {
        this.v2IceGatheringStartedAtMs ??= Date.now();
      }
    }

    // Report to WebRTCReporter if available
    if (this.reporter && iceGatheringState) {
      this.reporter.onIceGatheringStateChange(iceGatheringState);
    }

    // Log to call report collector
    if (iceGatheringState) {
      this.onPeerEventLog?.('ICE gathering state changed', { state: iceGatheringState });
    }

    if (iceGatheringState === 'complete') {
      log.debug('[Peer] ICE gathering complete');
      this.iceGatheringComplete?.resolve(true);
      this.iceGatheringComplete = null;
    }
  };

  private onIceCandidate = (ev: RTCIceCandidateEvent<'icecandidate'>) => {
    log.debug('[Peer] ICE candidate', redactSensitiveFields(ev));

    if (ev.candidate) {
      // V2 telemetry observes every gathered candidate, signaled or not.
      this.v2IceGatheringStartedAtMs ??= Date.now();
      this.v2Marks.mark('ice-gathering-started');
      this.v2Marks.mark('first-candidate');
      const line = String((ev.candidate as unknown as TrickleIceCandidate).candidate ?? '');
      if (/ typ (srflx|relay|prflx)\b/.test(line)) this.v2Marks.mark('first-non-host-candidate');
      this.onV2LocalCandidate?.(ev.candidate as unknown as TrickleIceCandidate);
    } else {
      this.v2Marks.mark('ice-gathering-completed');
    }

    // Report to WebRTCReporter if available
    if (this.reporter && ev.candidate) {
      this.reporter.onIceCandidate(ev.candidate as unknown as RTCIceCandidate);
    }

    if (this.useTrickleIce) {
      if (ev.candidate) {
        const candidate = ev.candidate as unknown as TrickleIceCandidate;
        this.emitOrQueueLocalCandidate({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
        });
      } else {
        this.emitOrQueueLocalEndOfCandidates();
        this.iceGatheringComplete?.resolve(true);
      }
      return;
    }

    this.iceGatheringComplete?.resolve(true);
    return;
  };

  private onIceCandidateError = (event: RTCIceCandidateEvent<'icecandidateerror'>) => {
    // JS BaseCall/native Peer: the line starts with "ICE candidate error" so the report files
    // it under the ice_candidate_error log category.
    const failure = event as unknown as { errorCode?: number; errorText?: string; url?: string };
    log.debug(`ICE candidate error: ${failure?.errorCode ?? ''} ${(failure?.errorText ?? '').slice(0, 256)} ${failure?.url ?? ''}`.trim());
  };

  private getIceServersInternal() {
    if (
      this.options.peerConnectionOptions?.iceServers &&
      this.options.peerConnectionOptions?.iceServers.length > 0
    ) {
      return this.options.peerConnectionOptions.iceServers;
    }
    // Fall back to Telnyx production default ICE servers (STUN → TURN UDP →
    // TURN TCP → TURNS 443) instead of the Google-only STUN fallback used
    // previously. This matches the JS, iOS, Android, and Flutter SDKs.
    return DEFAULT_PROD_ICE_SERVERS;
  }

  private onTrackEvent = (event: RTCTrackEvent<'track'>) => {
    log.debug('[Peer] Remote track event', event);
    this.v2Marks.mark('first-remote-media-track');
    if (event.streams && event.streams.length > 0) {
      this.options.remoteStream = event.streams[0];
    }

    // Report to WebRTCReporter if available
    if (this.reporter && event.track) {
      this.reporter.onTrack(event.track as unknown as MediaStreamTrack);
    }
  };

  private onSignalingStateChange = () => {
    const signalingState = this.instance?.signalingState;
    // JS Peer.handleSignalingStateChangeEvent logs this at info.
    log.info('[Peer] Signaling state change', signalingState);

    // Report to WebRTCReporter if available
    if (this.reporter && signalingState) {
      this.reporter.onSignalingStateChange(signalingState);
    }

    // Log to call report collector
    if (signalingState) {
      this.onPeerEventLog?.('Signaling state changed', { state: signalingState });
    }
  };

  private onIceConnectionStateChange = () => {
    const iceConnectionState = this.instance?.iceConnectionState;
    log.debug('[Peer] ICE connection state change', iceConnectionState);

    // Report to WebRTCReporter if available
    if (this.reporter && iceConnectionState) {
      this.reporter.onIceConnectionStateChange(iceConnectionState);
    }

    // Log to call report collector
    if (iceConnectionState) {
      this.onPeerEventLog?.('ICE connection state changed', { state: iceConnectionState });
    }

    // Feed the signaling health monitor (VSDK-679)
    if (iceConnectionState) {
      if (iceConnectionState === 'checking') this.v2Marks.mark('cr2-ice-checking');
      if (iceConnectionState === 'connected' || iceConnectionState === 'completed') this.v2Marks.mark('ice-connected');
      this.onIceStateChange?.(iceConnectionState);
    }
    this.notifyV2PeerStateChange();
  };

  private notifyV2PeerStateChange(): void {
    try {
      this.onV2PeerStateChange?.();
    } catch { /* reporting never affects the call */ }
  }

  private onConnectionStateChange = () => {
    const connectionState = this.instance?.connectionState;
    log.debug('[Peer] Connection state change', connectionState);

    // Feed the signaling health monitor (VSDK-679): peer connection
    // failures must trigger recovery even when ICE still reports connected.
    if (connectionState) {
      if (connectionState === 'connecting') this.v2Marks.mark('cr2-peer-connecting');
      if (connectionState === 'connected') this.v2Marks.mark('dtls-connected');
      this.onPeerConnectionStateChange?.(connectionState);
    }
    this.notifyV2PeerStateChange();
  };
}
