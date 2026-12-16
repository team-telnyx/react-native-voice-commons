import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { CallReportV2Telemetry } from '../../src/internal/call-report-v2';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const SESSION = {
  signalingHost: 'wss://rtc.telnyx.com',
  loginType: 'token' as const,
  sdkInstanceId: 'sdk-instance',
};

const DENIAL = {
  kind: 'microphone',
  granted: false,
  error: { name: 'NotAllowedError', message: 'Microphone permission denied', code: '42001' },
};

describe('B3: the Android microphone gate reports its denial as media_permission', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('a denial before the session exists is reported once the owner is created', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.noteMicrophoneDenied();

    await telemetry.session(SESSION);
    const owner = lastOwner();
    expect(owner.reportMediaPermission).toHaveBeenCalledTimes(1);
    expect(owner.reportMediaPermission).toHaveBeenCalledWith(expect.objectContaining(DENIAL));

    // Reported once: a later session for the same owner does not repeat it.
    await telemetry.session(SESSION);
    expect(owner.reportMediaPermission).toHaveBeenCalledTimes(1);
  });

  it('a denial with a live owner is reported immediately', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session(SESSION);
    const owner = lastOwner();

    await telemetry.noteMicrophoneDenied();
    expect(owner.reportMediaPermission).toHaveBeenCalledWith(expect.objectContaining(DENIAL));
  });

  it('a rejected report never throws into the call flow', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session(SESSION);
    lastOwner().reportMediaPermission.mockRejectedValueOnce(new Error('bridge down'));

    await expect(telemetry.noteMicrophoneDenied()).resolves.toBeUndefined();
  });
});
