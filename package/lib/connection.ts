import { EventEmitter } from 'eventemitter3';
import { resolveSignalingHost, type TelnyxEnvironment } from './env';
import { isMessage } from './message';
import { createDeferredPromise } from './promise';
import type { DeferredPromise } from './promise';
import log from 'loglevel';
import { updateVoiceSDKId, VOICE_SDK_ID } from './global';
import { createSignalingSocket, type SignalingSocket } from './signaling-socket';

const REDACTED_VALUE = '[REDACTED]';
// Gateway login credentials and ICE credentials that must never reach a
// debug log line.
const SENSITIVE_FIELDS = new Set(['passwd', 'login_token', 'ice-pwd', 'ice-ufrag']);
// SDP carries ICE credentials as `a=ice-pwd:<value>` / `a=ice-ufrag:<value>`;
// the value runs to end of line. Raw (non-JSON) frames may embed the same
// credentials under JSON keys.
const SDP_CREDENTIAL_RE = /(ice-(?:pwd|ufrag):)[^\r\n"]+/gi;
const RAW_JSON_CREDENTIAL_RE = /("(?:passwd|login_token|ice-pwd|ice-ufrag)"\s*:\s*")[^"]*(")/g;

/**
 * Returns a redacted copy of `value` suitable for logging: sensitive keys are
 * masked and ICE credentials are scrubbed out of any string. The original
 * object is never mutated, so callers keep using it as before — the redacted
 * copy exists only for the log line.
 */
export const redactSensitiveFields = (value: unknown): unknown => {
  const seen = new WeakMap<object, Record<string, unknown>>();

  const walk = (current: unknown): unknown => {
    if (typeof current === 'string') {
      return current
        .replace(SDP_CREDENTIAL_RE, `$1${REDACTED_VALUE}`)
        .replace(RAW_JSON_CREDENTIAL_RE, `$1${REDACTED_VALUE}$2`);
    }
    if (Array.isArray(current)) {
      return current.map(walk);
    }
    if (current !== null && typeof current === 'object') {
      const proto = Object.getPrototypeOf(current);
      const isPlainObjectOrArray = proto === Object.prototype || proto === null;
      if (!isPlainObjectOrArray) {
        return current;
      }
      const cached = seen.get(current);
      if (cached) {
        return cached;
      }
      const source = current as Record<string, unknown>;
      const redacted: Record<string, unknown> = {};
      seen.set(source, redacted);
      for (const key of Object.keys(source)) {
        redacted[key] = SENSITIVE_FIELDS.has(key.toLowerCase())
          ? REDACTED_VALUE
          : walk(source[key]);
      }
      return redacted;
    }
    return current;
  };

  return walk(value);
};

type ConnectionEvents = {
  'telnyx.socket.open': () => void;
  'telnyx.socket.close': () => void;
  'telnyx.socket.error': (ev: Event) => void;
  'telnyx.socket.message': (message: unknown) => void;
};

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

  constructor(voiceSDKId?: string, environment: TelnyxEnvironment = 'production') {
    super();
    this.customVoiceSDKId = voiceSDKId;
    this.signalingHost = resolveSignalingHost(environment);
    const wsUrl = this.buildWebsocketURL();
    log.debug('[Connection]: WebSocket URL:', wsUrl);
    log.debug('[Connection]: Attempting to connect to:', wsUrl);

    // Console logs for release debugging
    console.log('[Connection] RELEASE DEBUG - WebSocket URL:', wsUrl);
    console.log('[Connection] RELEASE DEBUG - Attempting to connect to:', wsUrl);

    // Use the platform's built-in WebSocket so TLS certificate and hostname
    // validation follow platform defaults (VSDK-909). The previous transport
    // unconditionally accepted any certificate for any host.
    log.debug('[Connection]: Using built-in WebSocket with default TLS certificate validation');
    this.socket = createSignalingSocket(wsUrl);

    this.socket.onOpen(() => {
      if (this.isClosed) {
        return;
      }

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

    this.socket.onClose(() => {
      // TODO: Track an explicit close reason instead of inferring intent from `isClosed`.
      // `close()` marks the Connection closed before asking the transport to
      // close. The iOS URLSession adapter completes that close synchronously,
      // so without this guard an intentional teardown is reported as an
      // unexpected socket failure. During network recovery that bubbles up as
      // `telnyx.client.error`, causing Commons to replace the client that owns
      // the pending call reattach.
      const closedIntentionally = this.isClosed;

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

    try {
      log.debug('Sending message to gateway', redactSensitiveFields(msg));
      this.socket.send(JSON.stringify(msg));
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

  public close = () => {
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

    // Console log for release debugging
    console.log('[Connection] RELEASE DEBUG - Final WebSocket URL with params:', result);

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
      log.error('Failed to parse message:', redactSensitiveFields(msg), error);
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
