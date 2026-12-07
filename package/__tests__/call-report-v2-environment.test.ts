const mockExecute = jest.fn();
jest.mock(
  'react-native-nitro-modules',
  () => ({
    NitroModules: {
      createHybridObject: () => ({ execute: mockExecute }),
    },
  }),
  { virtual: true }
);

import { CallReportV2Client, v2EnvironmentForSignalingHost } from '../lib/call-report-v2';

const options = {
  nativeClientKey: 'environment-tests',
  sdkInstanceId: 'sdk-instance',
  loginType: 'sip_credentials' as const,
};

/** The configure op reaches native one microtask hop after construction. */
async function configuredEnvironment(): Promise<string | undefined> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const configure = mockExecute.mock.calls
    .map(([text]) => JSON.parse(text))
    .find((c) => c.operation === 'configure');
  return configure?.configuration.environment;
}

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

describe('v2EnvironmentForSignalingHost', () => {
  test('derives development from the DEV signaling host', () => {
    expect(v2EnvironmentForSignalingHost('wss://rtcdev.telnyx.com/rtc?v=3')).toBe('development');
    expect(v2EnvironmentForSignalingHost('rtcdev.telnyx.com')).toBe('development');
  });

  test('derives production from every other host', () => {
    expect(v2EnvironmentForSignalingHost('wss://rtc.telnyx.com')).toBe('production');
    expect(v2EnvironmentForSignalingHost('rtc.example.com')).toBe('production');
    expect(v2EnvironmentForSignalingHost(null)).toBe('production');
    expect(v2EnvironmentForSignalingHost(undefined)).toBe('production');
  });

  test('matches the DEV hostname exactly, not as a substring', () => {
    expect(v2EnvironmentForSignalingHost('wss://RTCDEV.telnyx.com:443')).toBe('development');
    expect(v2EnvironmentForSignalingHost('wss://rtcdev.telnyx.com.evil.example')).toBe(
      'production'
    );
    expect(v2EnvironmentForSignalingHost('wss://evil.example/?h=rtcdev.telnyx.com')).toBe(
      'production'
    );
    expect(v2EnvironmentForSignalingHost('wss://notrtcdev.telnyx.com')).toBe('production');
    expect(v2EnvironmentForSignalingHost('wss://rtcdev.telnyx.com@evil.example')).toBe(
      'production'
    );
  });
});

describe('CallReportV2Client environment resolution', () => {
  test('derives the environment from the signaling host at construction', async () => {
    new CallReportV2Client({ ...options, signalingHost: 'wss://rtcdev.telnyx.com' });
    expect(await configuredEnvironment()).toBe('development');
  });

  test('a production host keeps the production default', async () => {
    new CallReportV2Client({ ...options, signalingHost: 'wss://rtc.telnyx.com' });
    expect(await configuredEnvironment()).toBe('production');
  });

  test('an explicit non-default environment wins over the host', async () => {
    new CallReportV2Client({
      ...options,
      environment: 'development',
      signalingHost: 'wss://rtc.telnyx.com',
    });
    expect(await configuredEnvironment()).toBe('development');
  });

  test('an explicit production value still derives from the host, like Flutter', async () => {
    new CallReportV2Client({
      ...options,
      environment: 'production',
      signalingHost: 'wss://rtcdev.telnyx.com',
    });
    expect(await configuredEnvironment()).toBe('development');
  });

  test('the wire configuration never carries the signaling host', async () => {
    new CallReportV2Client({ ...options, signalingHost: 'wss://rtcdev.telnyx.com' });
    await configuredEnvironment();
    const configure = mockExecute.mock.calls
      .map(([text]) => JSON.parse(text))
      .find((c) => c.operation === 'configure');
    expect(configure.configuration).not.toHaveProperty('signalingHost');
  });
});
