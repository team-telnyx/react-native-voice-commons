import AsyncStorage from '@react-native-async-storage/async-storage';
import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { TelnyxVoipClient } from '../src/telnyx-voip-client';
import { createCredentialConfig, createTokenConfig } from '../src/models/config';
import { VoicePnBridge } from '../src/internal/voice-pn-bridge';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

const LOGIN_KEYS = ['@telnyx_username', '@telnyx_password', '@credential_token', '@push_token'];

describe.each([
  [
    'credential',
    () =>
      createCredentialConfig('sip-user', 'sip-password', {
        pushNotificationDeviceToken: 'push-token',
        pushWhenActive: true,
      }),
    'connectWithCredential',
    'login',
    { login: 'sip-user', password: 'sip-password' },
  ],
  [
    'token',
    () =>
      createTokenConfig('stored-token', {
        pushNotificationDeviceToken: 'push-token',
        pushWhenActive: true,
      }),
    'connectWithToken',
    'loginWithToken',
    { login_token: 'stored-token' },
  ],
])('stored login for %s auth', (_kind, makeConfig, connectMethod, loginMethod, expectedLogin) => {
  let store: Record<string, string>;
  const TelnyxRTCMock = TelnyxSDK.TelnyxRTC as unknown as jest.Mock;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(VoicePnBridge, 'getVoipToken').mockResolvedValue(null);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    store = {};
    (AsyncStorage.setItem as jest.Mock).mockImplementation(async (key: string, value: string) => {
      store[key] = value;
    });
    (AsyncStorage.removeItem as jest.Mock).mockImplementation(async (key: string) => {
      delete store[key];
    });
    (AsyncStorage.getItem as jest.Mock).mockImplementation(
      async (key: string) => store[key] ?? null
    );

    const client = new TelnyxVoipClient();
    jest.spyOn((client as any)._sessionManager, connectMethod).mockResolvedValue(undefined);
    await (client as any)[loginMethod](makeConfig());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const coldPush = () =>
    (new TelnyxVoipClient() as any)._sessionManager.handlePushNotification({
      metadata: { call_id: 'call-id' },
    });

  it('survives repeated cold-start pushes', async () => {
    const saved = { ...store };

    for (let i = 1; i <= 3; i++) {
      await coldPush();
      expect(TelnyxRTCMock).toHaveBeenCalledTimes(i);
      expect(TelnyxRTCMock.mock.calls[i - 1][0]).toEqual(expect.objectContaining(expectedLogin));
      expect(store).toEqual(saved);
    }
  });

  it('is deleted by clearStoredCredentials so nothing can reconnect', async () => {
    const client = new TelnyxVoipClient();
    const connect = jest
      .spyOn((client as any)._sessionManager, connectMethod)
      .mockResolvedValue(undefined);

    await client.logout();
    await client.clearStoredCredentials();

    LOGIN_KEYS.forEach((key) => expect(store[key]).toBeUndefined());
    expect(store['@push_when_active']).toBe('true');
    await expect(client.loginFromStoredConfig()).resolves.toBe(false);
    expect(connect).not.toHaveBeenCalled();
    await coldPush();
    expect(TelnyxRTCMock).not.toHaveBeenCalled();
  });
});
