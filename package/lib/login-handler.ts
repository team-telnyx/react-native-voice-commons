import log from 'loglevel';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ClientOptions } from './client-options';
import type { SDKIdentity } from './env';
import { Connection } from './connection';
import {
  createGetGatewayStateMessage,
  isClientReadyEvent,
  isValidGatewayStateResponse,
} from './messages/gateway';
import { updateCallReportId } from './global';
import {
  createPasswordLoginMessage,
  createTokenLoginMessage,
  createLoginUserVariables,
  isLoginSuccessResponse,
} from './messages/login';
import { createDeferredPromise } from './promise';
import type { DeferredPromise } from './promise';
export class LoginHandler {
  private connection: Connection;
  private clientIsReady: DeferredPromise<boolean> | null;
  private waitingForClientReady: boolean = false;
  private shouldAttachCall: boolean = false;
  private isFromPush: boolean = false;
  private lastSessionId: string | null = null; // Store sessid from login response
  private readonly sdkIdentity: SDKIdentity;

  // AsyncStorage key for persisting sessid
  private static readonly SESSID_STORAGE_KEY = '@telnyx_last_sessid';

  constructor(con: Connection, sdkIdentity: SDKIdentity) {
    this.connection = con;
    this.sdkIdentity = sdkIdentity;
    this.connection.addListener('telnyx.socket.message', this.onSocketMessage);
    this.connection.addListener('telnyx.socket.close', this.onSocketClose);
    this.connection.addListener('telnyx.socket.error', this.onSocketError);
    this.clientIsReady = null;
  }

  /**
   * Load previously stored sessid from AsyncStorage
   */
  private async loadPersistedSessionId() {
    try {
      const storedSessid = await AsyncStorage.getItem(LoginHandler.SESSID_STORAGE_KEY);
      if (storedSessid) {
        this.lastSessionId = storedSessid;
        log.debug('[LoginHandler] Loaded persisted sessid:', storedSessid);
      } else {
        log.debug('[LoginHandler] No persisted sessid found');
      }
    } catch (error) {
      log.error('[LoginHandler] Failed to load persisted sessid:', error);
    }
  }

  /**
   * Persist sessid to AsyncStorage
   */
  private async persistSessionId(sessid: string) {
    try {
      await AsyncStorage.setItem(LoginHandler.SESSID_STORAGE_KEY, sessid);
      log.debug('[LoginHandler] Persisted sessid to AsyncStorage:', sessid);
    } catch (error) {
      log.error('[LoginHandler] Failed to persist sessid:', error);
    }
  }

  public setAttachCall(shouldAttach: boolean) {
    this.shouldAttachCall = shouldAttach;
    console.log('[LoginHandler] Set attach call flag to:', shouldAttach);
  }

  public setFromPush(fromPush: boolean) {
    this.isFromPush = fromPush;
    console.log('[LoginHandler] Set from push flag to:', fromPush);
  }

  /** The sessid the next login resumes when nothing newer is in memory (read-only). */
  public static async persistedSessionId(): Promise<string | null> {
    try {
      return await AsyncStorage.getItem(LoginHandler.SESSID_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  /**
   * @param rpcId the RPC id chosen when Call Report V2 announced this login (JS loginStarted's
   *   rpcId); the login frame uses it so login_started.extra.rpc_id names this frame.
   */
  public login = async (
    options: ClientOptions,
    onSessionId?: (sessionId: string) => void,
    rpcId?: string
  ): Promise<string | null> => {
    // Ensure sessid is loaded before creating login message
    await this.loadPersistedSessionId();

    const message = this.createLoginMessage(options);
    if (rpcId) (message as { id: string }).id = rpcId;
    this.clientIsReady = createDeferredPromise<boolean>();

    this.connection.v2Timeline?.loginStarted();
    const resp = await this.connection.sendAndWait(message);
    if (!isLoginSuccessResponse(resp)) {
      log.error('Login failed. Please check your credentials and try again.');
      return null;
    }
    this.connection.v2Timeline?.loginSucceeded();

    // Store the sessid from login response for future use
    this.lastSessionId = resp.result.sessid;
    onSessionId?.(resp.result.sessid);
    log.debug('[LoginHandler] Stored sessid from login response:', this.lastSessionId);

    // Persist to AsyncStorage for future TelnyxRTC instances
    this.persistSessionId(this.lastSessionId);

    this.waitingForClientReady = true;
    try {
      await this.clientIsReady.promise;
    } finally {
      this.waitingForClientReady = false;
    }

    const gatewayRequest = createGetGatewayStateMessage();
    const timeline = this.connection.v2Timeline;
    timeline?.gatewayCheckStarted(gatewayRequest.id);
    let gatewayResponse: unknown;
    try {
      gatewayResponse = await this.connection.sendAndWait(gatewayRequest);
    } catch (error) {
      timeline?.gatewayCheckFailed(gatewayRequest.id, error instanceof Error ? error : { message: String(error) });
      throw error;
    }
    if (!isValidGatewayStateResponse(gatewayResponse)) {
      const rpcError = (gatewayResponse as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
      timeline?.gatewayCheckFailed(gatewayRequest.id, {
        name: 'GatewayStateError',
        message: String(rpcError?.message ?? 'Invalid gateway state response'),
        ...(rpcError?.code != null && { code: String(rpcError.code) }),
      });
      log.error('Invalid gateway state response');
      return null;
    }
    timeline?.gatewayCheckSucceeded(gatewayRequest.id, gatewayResponse.result.params);

    // JS gatewayState(raw, 'result'): the state came back as the result of our gateway poll.
    this.connection.observeV2?.({ kind: 'gateway', state: gatewayResponse.result.params.state,
      payload_extra: { source: 'result' }, timestamp: new Date().toISOString() });
    // JS clientReady(params) fires on REGED (the client can make and take calls), after the
    // REGED answer was mirrored, so KMP fills client_ready.extra {call_report_id, gateway_state,
    // server_result} from it. Right after it, the connect chain's step times (session_timings).
    this.connection.observeV2?.({ kind: 'clientReady', timestamp: new Date().toISOString() });
    this.connection.v2Timeline?.clientReady();

    // Capture call_report_id from REGED params for call report authentication
    const callReportId = gatewayResponse.result?.params?.call_report_id;
    if (callReportId) {
      updateCallReportId(callReportId);
      log.debug('[LoginHandler] Captured call_report_id from REGED:', callReportId);
    } else {
      log.warn('[LoginHandler] No call_report_id found in REGED params');
    }

    return gatewayResponse.result.sessid;
  };

  public cancelPendingLogin(reason = 'Connection closed') {
    if (this.waitingForClientReady) {
      this.clientIsReady.reject(new Error(reason));
    }
    this.waitingForClientReady = false;
    this.clientIsReady = null;
  }

  private createLoginMessage = (options: ClientOptions) => {
    const userVariables = createLoginUserVariables({
      pushDeviceToken: options.pushNotificationDeviceToken,
      pushNotificationProvider: Platform.OS,
      pushNotificationEnvironment: __DEV__ ? 'debug' : 'production',
      pushWhenActive: options.pushWhenActive,
    });

    // Use stored sessid from previous login response, or from options if provided
    const sessid = (options as any).sessid || this.lastSessionId;
    if (sessid) {
      log.debug('[LoginHandler] Using sessid for login:', sessid);
    } else {
      log.debug('[LoginHandler] No sessid available for this login');
    }

    if (options.login && options.password) {
      return createPasswordLoginMessage({
        login: options.login,
        password: options.password,
        attachCall: true, // Always include attach_call for reliable reconnection
        fromPush: this.isFromPush, // Pass the from push flag
        enableMissedCallNotifications: options.enableMissedCallNotifications ?? false,
        userVariables,
        sessid,
      }, this.sdkIdentity);
    }

    if (options.login_token) {
      return createTokenLoginMessage({
        login_token: options.login_token,
        attachCall: true, // Always include attach_call for reliable reconnection
        fromPush: this.isFromPush, // Pass the from push flag
        enableMissedCallNotifications: options.enableMissedCallNotifications ?? false,
        userVariables,
        sessid,
      }, this.sdkIdentity);
    }
    throw new Error(
      'Login credentials are required. Please provide either login and password or a login token.'
    );
  };

  private onSocketMessage = (msg: unknown) => {
    if (isClientReadyEvent(msg)) {
      this.clientIsReady?.resolve(true);
    }
  };

  private onSocketClose = () => {
    this.cancelPendingLogin('Connection closed');
  };

  private onSocketError = () => {
    this.cancelPendingLogin('Connection error');
  };
}
