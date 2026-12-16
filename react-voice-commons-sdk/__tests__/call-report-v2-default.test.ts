import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { CallReportV2Telemetry } from '../src/internal/call-report-v2';
import { TelnyxVoipClient } from '../src/telnyx-voip-client';

const configOf = (environment?: 'production' | 'development') =>
  ({
    token: 'token-value',
    ...(environment ? { environment } : {}),
  }) as any;

const sdkInstanceIdOf = async (): Promise<string> => {
  const { loadOrCreateSdkInstanceId } = await import('../src/internal/call-report-v2');
  return loadOrCreateSdkInstanceId();
};

describe('Call Report V2 default-on', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('enables V2 telemetry by default', () => {
    const client = new TelnyxVoipClient();
    expect((client as any)._options.enableCallReportsV2).toBe(true);
  });

  it('resolves a reporting owner by default', async () => {
    const client = new TelnyxVoipClient();
    const facade = await (client as any)._ensureCallReportV2(configOf());
    expect(facade).toBeTruthy();
    const constructorMock = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    expect(constructorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        nativeClientKey: 'commons:token',
        loginType: 'token',
        signalingHost: expect.stringContaining('rtc.telnyx.com'),
      })
    );
    const call = constructorMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(call).not.toHaveProperty('environment');
  });

  it('derives development only from an explicit non-default environment', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(configOf('development'));
    const constructorMock = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    expect(constructorMock.mock.calls.at(-1)![0]).toMatchObject({
      environment: 'development',
      signalingHost: 'wss://rtcdev.telnyx.com',
    });
  });

  it('keeps the owner when only the host differs', async () => {
    const constructorMock = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: await sdkInstanceIdOf(),
    });
    const again = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com?x=1',
      loginType: 'token',
      sdkInstanceId: await sdkInstanceIdOf(),
    });
    expect(again).toBe(telemetry.current());
    expect(constructorMock).toHaveBeenCalledTimes(1);
  });

  it('never constructs a facade when the app opted out', async () => {
    const client = new TelnyxVoipClient({ enableCallReportsV2: false });
    const constructorMock = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    expect(constructorMock).not.toHaveBeenCalled();
    const facade = await (client as any)._ensureCallReportV2(configOf());
    expect(facade).toBeNull();
    expect(constructorMock).not.toHaveBeenCalled();
  });

  it('falls back silently when the native bridge is unavailable', async () => {
    const constructorMock = TelnyxSDK.CallReportV2Client as unknown as jest.Mock;
    constructorMock.mockImplementationOnce(() => {
      throw new Error('Nitro module unavailable');
    });
    const client = new TelnyxVoipClient();
    const facade = await (client as any)._ensureCallReportV2(configOf());
    expect(facade).toBeNull();
  });

  it('keys the session tuple so a login-type change adopts a new owner', async () => {
    const telemetry = new CallReportV2Telemetry();
    const id = await sdkInstanceIdOf();
    const tokenOwner = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: id,
    });
    const credentialOwner = await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'sip_credentials',
      sdkInstanceId: id,
    });
    expect(credentialOwner).not.toBe(tokenOwner);
    expect(tokenOwner).toBeTruthy();
  });
});
