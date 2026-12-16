import { EventEmitter } from 'eventemitter3';
import { resolveSignalingHost, type TelnyxEnvironment } from './env';
import { isMessage } from './message';
import { createDeferredPromise } from './promise';
import type { DeferredPromise } from './promise';
import log from 'loglevel';
import { updateVoiceSDKId, VOICE_SDK_ID } from './global';
import { createSignalingSocket, type SignalingSocket } from './signaling-socket';
import { redactPushDeviceToken, redactSensitiveFields } from './redact';

// Re-exported for backwards compatibility with in-package importers that
// reference the redaction helper off the connection module.
export { redactSensitiveFields };

type ConnectionEvents = {
  'telnyx.socket.open': () => void;
  'telnyx.socket.close': () => void;
  'telnyx.socket.error': (ev: Event) => void;
  'telnyx.socket.message': (message: unknown) => void;
};

const LOGIN_METHODS = new Set(['login', 'anonymous_login']);

/** Gap #2: what the client knows about one signaling socket attempt, for socket_failed. */
export interface V2SocketContext {
  /** 1-based socket attempt in the current connect/reconnect chain. */
  attempt?: number;
  /** Whether the SDK will connect again after this attempt fails. */
  willRetry?: () => boolean;
  /** The host's last known online state (NetInfo); unknown stays absent. */
  online?: () => boolean | null | undefined;
  /** The client's JS-style connect chain (session_timings, gateway_check_*). */
  timeline?: import('./v2-host-events').V2SessionTimeline | null;
}

/** JS SessionTelemetry.socketEnded: the canonical error of a socket that never opened. */
/** RFC 6455 7.1.5: the connection closed without a Close frame (JS CloseEvent.code of a failed connect). */
const V2_SOCKET_ABNORMAL_CLOSURE = 1006;
/**
 * A client-initiated close: RFC 6455 1000, the code React Native's WebSocket.close() sends by
 * default. Native Android #903 (TxSocket.destroy) reports the same code with reason
 * `client_disconnect` for the client's own close.
 */
const V2_SOCKET_NORMAL_CLOSURE = 1000;
const V2_SOCKET_CLIENT_CLOSE_REASON = 'client_disconnect';
const V2_SOCKET_FAILED_ERROR = {
  name: 'SocketError',
  message: 'WebSocket closed before the connection was established',
  code: '45001',
} as const;

export class Connection extends EventEmitter<ConnectionEvents> {
  public socket: SignalingSocket;
  private isSocketConnected: boolean = false;
  private customVoiceSDKId?: string;
  public _client: any = null; // Reference to the client for CallKit UUID storage
  private reconnectEnabled: boolean = true;
  private reconnectAttempts: number = 0;
  private reconnectTimer: any = null;
  private isClosed: boolean = false;
  private hasEmittedClose: boolean = false;
  private readonly signalingHost: string;

  // Track last time we observed live traffic in either direction. Used by
  // callers to decide whether the socket is trustworthy after the app has
  // been frozen by iOS (which can leave the JS side thinking it's still
  // connected while the kernel has already discarded the TLS session).
  private _lastActivityAt: number = 0;
  private _lastInboundAt: number = 0;
  private _lastConfirmedOutboundAt: number = 0;

  private transactions: Map<string, DeferredPromise<unknown>>;
  private messageQueue: unknown[];

  public callReportV2?: import('./call-report-v2').CallReportV2Client;
  public reportedVoiceSdkId: string | null = null;
  private v2Context?: { generation: number; sessionId: string; loginType: import('./call-report-v2').V2LoginType };
  public setCallReportV2Context(generation: number, sessionId: string, loginType: import('./call-report-v2').V2LoginType): void {
    this.v2Context = { generation, sessionId, loginType };
    this.publishV2Context();
  }
  private publishV2Context(): void {
    if (!this.v2Context || !this.callReportV2) return;
    const { generation, sessionId, loginType } = this.v2Context;
    void this.callReportV2.updateSignalingContext(generation, this.reportedVoiceSdkId, sessionId, loginType)
      .catch(() => log.warn('[CallReportV2] Signaling context rejected'));
  }
  public observeV2(fact: import('./call-report-v2').V2Fact): void {
    void this.callReportV2?.submit([fact]).catch(() => log.warn('[CallReportV2] Signaling fact rejected'));
  }
  /**
   * Gap #7: the telemetry copy of a raw signaling frame never carries the push device
   * token. `text` is only ever this copy; the frame on the socket is untouched.
   */
  private observeV2SignalingFrame(text: string, outbound: boolean): void {
    if (!this.callReportV2) return;
    const timestamp = new Date().toISOString();
    this.observeV2({ kind: 'signalingFrame', text: redactPushDeviceToken(text), outbound, timestamp });
  }
  private readonly v2Socket: V2SocketContext;
  /** The client's connect chain, when Call Report V2 is on. */
  public get v2Timeline(): import('./v2-host-events').V2SessionTimeline | null {
    return this.callReportV2 ? this.v2Socket.timeline ?? null : null;
  }
  private v2Opened = false;
  private v2Ended = false;
  private v2StartedAt = 0;

  /**
   * Gap #2 (JS SessionTelemetry.socketEnded): a socket that never opened ends as
   * socket_failed (coded 45001 SocketError with attempt, will_retry and
   * extra.elapsed_ms/online/was_clean), never as socket_closed; an opened socket
   * keeps its socket_closed record. Reported once per socket.
   */
  /** The host's last known reachability (JS navigator.onLine), when known. */
  public v2Online(): boolean | undefined {
    const online = this.v2Socket.online?.();
    return typeof online === 'boolean' ? online : undefined;
  }

  private observeV2SocketEnded(closed: {
    failed: boolean;
    byClient: boolean;
    wasClean?: boolean;
    code?: number | null;
    reason?: string | null;
  }): void {
    if (this.v2Ended) return;
    this.v2Ended = true;
    const timestamp = new Date().toISOString();
    const { wasClean, code, reason, ...ended } = closed;
    if (this.v2Opened) {
      // JS extra.was_clean: React Native's Android WebSocket has no CloseEvent.wasClean; its
      // `close` without a preceding `error` is OkHttp onClosed (closing handshake completed) and
      // `error` is onFailure. A client-initiated close is reported before the handshake ends,
      // so it carries no was_clean.
      // JS socketEnded close_code/reason: the CloseEvent's code and reason for a close frame
      // (native #903 e9bb9141 reports a server close the same way), the client's own close code
      // and reason for a client close (native TxSocket.destroy), and none for a socket lost
      // without a close frame. An empty reason is absent (native `reason.ifEmpty { null }`).
      this.observeV2({ kind: 'socketClosed', code: typeof code === 'number' ? code : null,
        reason: typeof reason === 'string' && reason !== '' ? reason : null, ...ended,
        ...(wasClean !== undefined && { payload_extra: { was_clean: wasClean } }), timestamp });
      return;
    }
    const online = this.v2Socket.online?.();
    this.observeV2({
      kind: 'socketFailed',
      attempt: Math.max(1, this.v2Socket.attempt ?? 1),
      will_retry: this.v2Socket.willRetry?.() === true,
      // JS CloseEvent.code: a socket that never opened cannot have received a Close frame, so its
      // close is RFC 6455 1006 (abnormal closure) — the code React Native's own WebSocket
      // dispatches on websocketFailed (CLOSE_ABNORMAL) and native Android c069b635 reports.
      close_code: V2_SOCKET_ABNORMAL_CLOSURE,
      error_name: V2_SOCKET_FAILED_ERROR.name,
      error_message: V2_SOCKET_FAILED_ERROR.message,
      error_code: V2_SOCKET_FAILED_ERROR.code,
      was_clean: false,
      elapsed_ms: Math.max(0, Date.now() - this.v2StartedAt),
      ...(typeof online === 'boolean' && { online }),
      timestamp,
    });
  }
  constructor(voiceSDKId?: string, environment: TelnyxEnvironment = 'production', callReportV2?: import('./call-report-v2').CallReportV2Client, v2Socket: V2SocketContext = {}) {
    super();
    this.callReportV2 = callReportV2;
    this.v2Socket = v2Socket;
    this.customVoiceSDKId = voiceSDKId;
    this.signalingHost = resolveSignalingHost(environment);
    const wsUrl = this.buildWebsocketURL();
    log.debug('[Connection]: WebSocket URL:', wsUrl);
    log.debug('[Connection]: Attempting to connect to:', wsUrl);

    // Release debug console logs: dev builds only so release builds log
    // nothing sensitive (VSDK-1316)
    if (__DEV__) {
      console.log('[Connection] RELEASE DEBUG - WebSocket URL:', wsUrl);
      console.log('[Connection] RELEASE DEBUG - Attempting to connect to:', wsUrl);
    }

    // Use the platform's built-in WebSocket so TLS certificate and hostname
    // validation follow platform defaults (VSDK-909). The previous transport
    // unconditionally accepted any certificate for any host.
    log.debug('[Connection]: Using built-in WebSocket with default TLS certificate validation');
    this.v2StartedAt = Date.now();
    this.v2Timeline?.socketStarting();
    this.observeV2({ kind: 'socketStarting', url: wsUrl, timestamp: new Date().toISOString() });
    this.socket = createSignalingSocket(wsUrl);

    this.socket.onOpen(() => {
      if (this.isClosed) {
        return;
      }

      this.v2Opened = true;
      this.v2Timeline?.socketOpened();
      this.observeV2({ kind: 'socketOpened', url: wsUrl, timestamp: new Date().toISOString() });
      log.debug('[Connection]: WebSocket connection opened');
      this.isSocketConnected = true;
      this._lastActivityAt = Date.now();
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectAttempts = 0;
      try {
        this.emit('telnyx.socket.open');
      } catch (error) {
        log.error(
          '[Connection]: Failed to emit socket.open event - bridge may be disconnected:',
          error
        );
      }
      this.flushMessageQueue();
    });

    this.socket.onError((error: string) => {
      if (this.isClosed) {
        return;
      }

      this.observeV2SocketEnded({ failed: true, byClient: false, wasClean: false });
      log.error('[Connection]: WebSocket error occurred', error);
      this.rejectPendingTransactions(new Error('Connection error'));
      try {
        this.emit('telnyx.socket.error', error as any);
      } catch (emitError) {
        log.error(
          '[Connection]: Failed to emit socket.error event - bridge may be disconnected:',
          emitError
        );
      }
    });

    this.socket.onClose((event) => {
      // TODO: Track an explicit close reason instead of inferring intent from `isClosed`.
      // `close()` marks the Connection closed before asking the transport to
      // close. The iOS URLSession adapter completes that close synchronously,
      // so without this guard an intentional teardown is reported as an
      // unexpected socket failure. During network recovery that bubbles up as
      // `telnyx.client.error`, causing Commons to replace the client that owns
      // the pending call reattach.
      const closedIntentionally = this.isClosed;
      if (!closedIntentionally) {
        this.observeV2SocketEnded({ failed: false, byClient: false, wasClean: true,
          code: event?.code, reason: event?.reason });
      }

      log.debug('[Connection]: WebSocket connection closed');
      this.isClosed = true;
      this.isSocketConnected = false;
      this.rejectPendingTransactions(new Error('Connection closed'));
      this.messageQueue = [];
      if (!closedIntentionally) {
        this.emitConnectionClose();
      }
    });

    this.socket.onMessage((message: string) => {
      if (this.isClosed) {
        return;
      }

      this.observeV2SignalingFrame(message, false);
      const parsedMessage = this.safeParseMessage(message);
      log.debug('Received message:', redactSensitiveFields(parsedMessage));
      const now = Date.now();
      this._lastActivityAt = now;
      // Inbound leg only: client-initiated sends never refresh this.
      this._lastInboundAt = now;

      if (isMessage(parsedMessage)) {
        const transaction = this.transactions.get(parsedMessage.id);
        if (transaction) {
          // The response confirms the outbound leg of the correlated request
          // end-to-end. One-way sends (heartbeats, queue flushes) deliberately
          // don't count toward confirmed-outbound freshness.
          this._lastConfirmedOutboundAt = now;
          transaction.resolve(parsedMessage);
          this.transactions.delete(parsedMessage.id);
        }
      }

      if (parsedMessage.voice_sdk_id) {
        if (typeof parsedMessage.voice_sdk_id === 'string') {
          this.reportedVoiceSdkId = parsedMessage.voice_sdk_id;
          this.publishV2Context();
        }
        updateVoiceSDKId(parsedMessage.voice_sdk_id);
      }
      try {
        this.emit('telnyx.socket.message', parsedMessage);
      } catch (error) {
        log.error(
          '[Connection]: Failed to emit socket.message event - bridge may be disconnected:',
          error
        );
      }
    });

    this.transactions = new Map();
    this.messageQueue = [];

    // Initiate connection
    this.socket.connect().catch((error) => {
      log.error('[Connection]: Failed to connect WebSocket', error);
    });
  }

  public send = (msg: unknown) => {
    if (this.isClosed) {
      log.warn('[Connection]: Ignoring message send after connection closed');
      return;
    }

    if (!this.isConnected) {
      this.messageQueue.push(msg);
      return;
    }

    // The log copy must never gate delivery, and it must never read the
    // original's accessors: redactSensitiveFields walks enumerable own
    // properties, so redacting `msg` directly would evaluate every stateful
    // getter BEFORE `JSON.stringify` reads it — a second read can throw
    // inside `JSON.stringify` (dropping a previously successful send) or
    // return an incrementing value (changing the transmitted payload), even
    // when debug logging is disabled. Serialize the original exactly once
    // and derive the redacted copy from the parsed wire: plain data with no
    // getters or hooks left to run. A redaction failure still fails closed
    // to the marker and never silently drops the message, and the
    // un-redactable original must never reach the log either.
    try {
      const value = msg as { method?: string; params?: Record<string, unknown> };
      const transmitted = this.callReportV2 && value?.method && LOGIN_METHODS.has(value.method) && value.params
        ? { ...value, params: { ...value.params, sdk_instance_id: this.callReportV2.sdkInstanceId } } : msg;
      const wire = JSON.stringify(transmitted);
      let logCopy: unknown = '[REDACTED]';
      try {
        logCopy = redactSensitiveFields(JSON.parse(wire));
      } catch (error) {
        log.debug('Sending message to gateway (redaction failed)');
      }

      log.debug('Sending message to gateway', logCopy);
      this.socket.send(wire);
      this.observeV2SignalingFrame(wire, true);
      // Only stamp activity AFTER a successful send so a throwing/queued
      // send doesn't make a dead socket look fresh to isFresh() callers.
      this._lastActivityAt = Date.now();
    } catch (error) {
      log.error(
        '[Connection]: Failed to send WebSocket message - bridge may be disconnected:',
        error
      );
      // Don't throw the error, just log it to prevent app crashes during app state transitions
      // The message will be lost, but this is better than crashing the entire app
    }
  };

  public sendAndWait = (msg: { id: string }): Promise<unknown> => {
    if (this.isClosed) {
      return Promise.reject(new Error('Connection closed'));
    }

    const deferred = createDeferredPromise<unknown>();
    this.transactions.set(msg.id, deferred);
    this.send(msg);
    return deferred.promise;
  };

  /**
   * Closes the signaling socket. `closedByNetwork` marks a teardown forced by
   * NetInfo reporting connectivity loss: the V2 `socket_closed` record then says
   * `closed_by: network` (failed, not client-initiated) instead of `client`.
   */
  public close = (options: { closedByNetwork?: boolean } = {}) => {
    const byNetwork = options.closedByNetwork === true;
    // A client close reports the client's own close code and reason (native #903
    // TxSocket.destroy: 1000 client_disconnect). A NetInfo-forced teardown is a socket lost to
    // the network: like native onFailure, it carries no close frame code or reason.
    if (!this.isClosed) {
      this.observeV2SocketEnded(byNetwork
        ? { failed: true, byClient: false }
        : { failed: false, byClient: true, code: V2_SOCKET_NORMAL_CLOSURE, reason: V2_SOCKET_CLIENT_CLOSE_REASON });
    }
    this.isClosed = true;
    this.isSocketConnected = false;
    this.reconnectEnabled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPendingTransactions(new Error('Connection closed'));
    this.runCloseStep('close WebSocket', () => this.socket.close());
    this.runCloseStep('remove open listener', () => this.socket.removeOnOpenListener());
    this.runCloseStep('remove error listener', () => this.socket.removeOnErrorListener());
    this.runCloseStep('remove close listener', () => this.socket.removeOnCloseListener());
    this.runCloseStep('remove message listener', () => this.socket.removeOnMessageListener());
    this.runCloseStep('remove event listeners', () => this.removeAllListeners());
    this.messageQueue = [];
  };
  public get isConnected() {
    return this.isSocketConnected;
  }

  public get host(): string {
    return this.signalingHost;
  }

  /**
   * Milliseconds since the last observed traffic on the socket (open, send,
   * or receive). Returns `Infinity` if we've never seen traffic. Used to
   * detect silently-dead sockets when iOS thaws the app after a freeze.
   */
  public get idleMs(): number {
    if (this._lastActivityAt === 0) return Infinity;
    return Date.now() - this._lastActivityAt;
  }

  /**
   * Milliseconds since the last message received from the gateway. Returns
   * `Infinity` if nothing inbound has ever been observed. Unlike `idleMs`,
   * this is never refreshed by client-initiated sends, so it reflects the
   * inbound leg of the link only.
   */
  public get inboundIdleMs(): number {
    if (this._lastInboundAt === 0) return Infinity;
    return Date.now() - this._lastInboundAt;
  }

  /**
   * Milliseconds since the last inbound message resolved a pending outbound
   * request (a `sendAndWait` transaction). Returns `Infinity` when no request
   * has ever been confirmed. This distinguishes a live request/response link
   * from a socket that merely accepts one-way sends.
   */
  public get confirmedOutboundIdleMs(): number {
    if (this._lastConfirmedOutboundAt === 0) return Infinity;
    return Date.now() - this._lastConfirmedOutboundAt;
  }

  private buildWebsocketURL = () => {
    const url = new URL(this.signalingHost);

    // Use custom voice_sdk_id from push notification if available, otherwise use global one
    const voiceSDKIdToUse = this.customVoiceSDKId || VOICE_SDK_ID;
    if (voiceSDKIdToUse) {
      url.searchParams.set('voice_sdk_id', voiceSDKIdToUse);
      if (this.customVoiceSDKId) {
        log.debug(
          '[Connection]: Using custom voice_sdk_id from push notification:',
          this.customVoiceSDKId
        );
      }
    }

    const result = url.toString();
    log.debug('[Connection]: Final WebSocket URL:', result);

    // Release debug console log: dev builds only so release builds log
    // nothing sensitive (VSDK-1316)
    if (__DEV__) {
      console.log('[Connection] RELEASE DEBUG - Final WebSocket URL with params:', result);
    }

    return result;
  };
  private flushMessageQueue = () => {
    if (this.isClosed || this.messageQueue.length === 0) {
      return;
    }
    this.messageQueue.forEach((msg) => this.send(msg));
    this.messageQueue = [];
  };

  private rejectPendingTransactions(error: Error) {
    this.transactions.forEach((transaction) => transaction.reject(error));
    this.transactions.clear();
  }

  private emitConnectionClose() {
    if (this.hasEmittedClose) {
      return;
    }

    this.hasEmittedClose = true;
    try {
      this.emit('telnyx.socket.close');
    } catch (error) {
      log.error(
        '[Connection]: Failed to emit socket.close event during explicit close:',
        error
      );
    }
  }

  private runCloseStep(description: string, step: () => void) {
    try {
      step();
    } catch (error) {
      log.error(`[Connection]: Failed to ${description} during close:`, error);
    }
  }

  private safeParseMessage = (msg: string) => {
    try {
      return JSON.parse(msg);
    } catch (error) {
      // The parser error's own message can embed a slice of the original
      // input (V8 formats it as `Unexpected token 'u', "..." is not valid
      // JSON`), so the raw error object must never reach the logger: even
      // though `msg` is redacted here, the error's message would carry the
      // credential. The error name is safe metadata and is enough to
      // classify the failure.
      log.error(
        'Failed to parse message:',
        redactSensitiveFields(msg),
        error instanceof Error ? error.name : 'non-error thrown'
      );
      return msg;
    }
  };

  private scheduleReconnect = () => {
    if (this.isClosed || !this.reconnectEnabled || this.isSocketConnected || this.reconnectTimer) {
      return;
    }
    const attempt = this.reconnectAttempts;
    const delay = Math.min(1000 * Math.pow(2, attempt), 30000);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (!this.reconnectEnabled || this.isSocketConnected) {
        return;
      }
      try {
        await this.socket.connect();
      } catch (e) {
        log.error('[Connection]: Reconnect attempt failed', e);
        this.reconnectAttempts = attempt + 1;
        this.scheduleReconnect();
      }
    }, delay);
  };
}
