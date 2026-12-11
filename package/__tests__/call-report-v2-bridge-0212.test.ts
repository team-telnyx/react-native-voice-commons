const mockExecute = jest.fn();
jest.mock(
  'react-native-nitro-modules',
  () => ({
    NitroModules: { createHybridObject: () => ({ execute: mockExecute }) },
  }),
  { virtual: true }
);

const options = {
  nativeClientKey: 'bridge-0212',
  sdkInstanceId: 'sdk-instance',
  loginType: 'sip_credentials' as const,
};
const commands = () => mockExecute.mock.calls.map(([text]) => JSON.parse(text));
async function settle() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'session-handle' : null)
  );
});

function load(os: 'android' | 'ios') {
  let module: typeof import('../lib/call-report-v2') | undefined;
  jest.isolateModules(() => {
    jest.doMock('react-native', () => ({
      ...jest.requireActual('../__mocks__/react-native.js'),
      Platform: { OS: os, Version: 34 },
    }));
    module = require('../lib/call-report-v2');
  });
  return module!;
}

const records = [
  { kind: 'gateway' as const, state: 'REGED', payload_extra: { source: 'result' } },
  {
    kind: 'callIdentifiers' as const,
    call_handle: 'c1',
    telnyx_leg_id: 'leg',
    telnyx_session_id: 'session',
  },
  {
    kind: 'peerStates' as const,
    call_handle: 'c1',
    signaling_state: 'stable',
    connection_state: 'connected',
  },
] as unknown as import('../lib/call-report-v2').V2Fact[];

test('Android forwards KMP 0.2.12 kinds, payload additions and nextLogin', async () => {
  const { CallReportV2Client } = load('android');
  const client = new CallReportV2Client(options);
  await client.submit(records);
  await client.nextLogin('resume-sessid', 'rpc-1');
  await settle();
  const submit = commands().find((c) => c.operation === 'submit');
  expect(submit.facts).toEqual(records);
  expect(commands().find((c) => c.operation === 'nextLogin')).toMatchObject({
    resumeSessionId: 'resume-sessid',
    rpcId: 'rpc-1',
  });
  await client.shutdown();
});

test('nextLogin omits absent values', async () => {
  const { CallReportV2Client } = load('android');
  const client = new CallReportV2Client(options);
  await client.nextLogin(null, 'rpc-2');
  const next = commands().find((c) => c.operation === 'nextLogin');
  expect(next.rpcId).toBe('rpc-2');
  expect('resumeSessionId' in next).toBe(false);
  await client.shutdown();
});

test('iOS (TelnyxSharedModule pod without 0.2.12 wiring) drops the new kinds and strips additions', async () => {
  const { CallReportV2Client } = load('ios');
  const client = new CallReportV2Client(options);
  await client.submit(records);
  await client.nextLogin('resume-sessid', 'rpc-1');
  await settle();
  const submit = commands().find((c) => c.operation === 'submit');
  expect(submit.facts).toEqual([{ kind: 'gateway', state: 'REGED' }]);
  expect(commands().some((c) => c.operation === 'nextLogin')).toBe(false);
  await client.shutdown();
});
