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

import { CallReportV2Client, v2Utf8Bytes } from '../lib/call-report-v2';
import { version } from '../package.json';
const options = {
  nativeClientKey: 'pre-js-slot',
  sdkInstanceId: 'sdk-instance',
  loginType: 'sip_credentials' as const,
  captureOnly: true,
};

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockImplementation(async (text) =>
    JSON.stringify(JSON.parse(text).operation === 'configure' ? 'opaque-generation-handle' : null)
  );
});

test('adopts the native slot with actual package identity and no JS transport', async () => {
  const client = new CallReportV2Client(options);
  await client.configureSip('user\u0000😀', 'password');
  const configure = JSON.parse(mockExecute.mock.calls[0][0]);
  expect(configure.configuration).toMatchObject({
    nativeClientKey: 'pre-js-slot',
    sdkVersion: version,
    flavor: 'react-native',
  });
  const credentials = JSON.parse(mockExecute.mock.calls[1][0]);
  expect(credentials.login).toBe('user\u0000😀');
  expect(credentials.sessionHandle).toBe('opaque-generation-handle');
  expect(mockExecute.mock.calls.map(([text]) => JSON.parse(text).operation)).not.toContain(
    'shutdown'
  );
});

test('rejects too many facts before crossing native boundary', async () => {
  const client = new CallReportV2Client(options);
  await client.capturedFrames();
  const before = mockExecute.mock.calls.length;
  await expect(
    client.submit(
      Array.from({ length: 101 }, () => ({ kind: 'sdkCreated' as const, durationMs: 1 }))
    )
  ).rejects.toThrow('100');
  expect(mockExecute).toHaveBeenCalledTimes(before);
});

test('counts UTF8 not UTF16 and bounds envelopes before native decode', async () => {
  expect(v2Utf8Bytes('A\u0000😀')).toBe(6);
  const client = new CallReportV2Client(options);
  await client.capturedFrames();
  const before = mockExecute.mock.calls.length;
  await expect(client.configureToken('😀'.repeat(70000))).rejects.toThrow('UTF-8');
  expect(mockExecute.mock.calls.slice(before).map(([text]) => JSON.parse(text).operation)).toEqual([
    'shutdown',
  ]);
});

test('bounds pending JS native operations before creating an unbounded promise queue', async () => {
  const client = new CallReportV2Client(options);
  await client.capturedFrames();
  const releases: Array<(value: string) => void> = [];
  mockExecute.mockImplementation(() => new Promise<string>((resolve) => releases.push(resolve)));
  const pending = Array.from({ length: 60 }, () => client.submit([]));
  await expect(client.submit([])).rejects.toThrow('ingress');
  await Promise.resolve();
  await Promise.resolve();
  // One head command crosses the concurrent native boundary; the bounded remainder
  // dispatches after it completes, preserving lease and authentication causality.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(releases).toHaveLength(1);
  mockExecute.mockResolvedValue('null');
  releases[0]('null');
  await Promise.all(pending);
});

test('native setup has a bounded deadline', async () => {
  jest.useFakeTimers();
  mockExecute.mockImplementation(() => new Promise(() => {}));
  const client = new CallReportV2Client(options);
  const frames = expect(client.capturedFrames()).rejects.toThrow('timed out');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  jest.advanceTimersByTime(3000);
  await frames;
  jest.useRealTimers();
});

test('shutdown bypasses a full ordinary control lane', async () => {
  const client = new CallReportV2Client(options);
  await client.capturedFrames();
  const releases: Array<(value: string) => void> = [];
  mockExecute.mockImplementation(() => new Promise<string>((done) => releases.push(done)));
  const pending = Array.from({ length: 64 }, () => client.resumeTelemetry());
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const shutdown = client.shutdown();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(releases).toHaveLength(2);
  mockExecute.mockResolvedValue('null');
  releases.forEach((done) => done('null'));
  await Promise.allSettled([...pending, shutdown]);
});

test('first call bootstraps native adoption but an actual repeated call rotates its lease', async () => {
  const client = new CallReportV2Client(options);
  await client.beginCall('same-id');
  await client.beginCall('same-id');
  expect(
    mockExecute.mock.calls
      .map(([text]) => JSON.parse(text))
      .filter((c) => c.operation === 'beginCall')
      .map((c) => c.replace)
  ).toEqual([false, true]);
});

test('successful terminal retires only the matching active handle', async () => {
  let birth = 0;
  mockExecute.mockImplementation(async (text) => {
    const c = JSON.parse(text);
    return JSON.stringify(
      c.operation === 'configure'
        ? 'session'
        : c.operation === 'beginCall'
          ? `call-${++birth}`
          : null
    );
  });
  const client = new CallReportV2Client(options);
  const old = await client.beginCall('same-id'),
    current = await client.beginCall('same-id');
  await client.submit([
    {
      kind: 'callEnded',
      callHandle: old,
      reason: 'unknown',
      lastState: 'active',
      answered: true,
      durationMs: 1,
    },
  ]);
  expect((client as any).callBirths.size).toBe(1);
  await client.submit([
    {
      kind: 'callEnded',
      callHandle: current,
      reason: 'unknown',
      lastState: 'active',
      answered: true,
      durationMs: 1,
    },
  ]);
  expect((client as any).callBirths.size).toBe(0);
});

test('credential changes finish before context and resume reach concurrent native dispatchers', async () => {
  const client = new CallReportV2Client(options);
  await client.capturedFrames();
  let authenticate!: (result: string) => void;
  mockExecute.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        authenticate = done;
      })
  );
  const auth = client.configureToken('replacement');
  const context = client.updateSignalingContext(2, 'new-voice', 'new-session', 'token');
  const resume = client.resumeTelemetry();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const operations = () => mockExecute.mock.calls.map(([text]) => JSON.parse(text).operation);
  expect(operations()).toEqual(['configure', 'capturedFrames', 'token']);
  authenticate('null');
  await Promise.all([auth, context, resume]);
  expect(operations()).toEqual(['configure', 'capturedFrames', 'token', 'context', 'resume']);
});

test('late native configure completion is reclaimed after the JS setup deadline', async () => {
  jest.useFakeTimers();
  let finishConfigure!: (text: string) => void;
  mockExecute.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        finishConfigure = done;
      })
  );
  const client = new CallReportV2Client(options);
  const failed = expect(client.capturedFrames()).rejects.toThrow('timed out');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  jest.advanceTimersByTime(3000);
  await failed;
  finishConfigure(JSON.stringify('late-session'));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(JSON.parse(mockExecute.mock.calls.at(-1)![0])).toEqual({
    operation: 'shutdown',
    sessionHandle: 'late-session',
  });
  jest.useRealTimers();
});

test('failed authentication fences queued observations before old credentials can be reused', async () => {
  const client = new CallReportV2Client(options);
  await client.capturedFrames();
  mockExecute.mockImplementationOnce(async () => {
    throw new Error('rejected credentials');
  });
  const auth = client.configureToken('replacement');
  const queued = client.submit([{ kind: 'sdkCreated', durationMs: 1 }]);
  const outcome = await Promise.allSettled([auth, queued]);
  expect(outcome.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  const operations = mockExecute.mock.calls.map(([text]) => JSON.parse(text).operation);
  expect(operations).toEqual(['configure', 'capturedFrames', 'token', 'shutdown']);
});

describe('awaitNativeHandoff', () => {
  test('resolves once every issued operation has settled in the native bridge', async () => {
    let release!: (value: string) => void;
    mockExecute.mockImplementation(async (text) =>
      JSON.parse(text).operation === 'configure'
        ? JSON.stringify('opaque-generation-handle')
        : new Promise<string>((resolve) => {
            release = resolve;
          })
    );
    const client = new CallReportV2Client(options);
    const submitted = client.submit([{ kind: 'sdkCreated', durationMs: 1 }]);

    let handed = false;
    const handoff = client.awaitNativeHandoff().then(() => {
      handed = true;
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(handed).toBe(false);

    release(JSON.stringify(null));
    await submitted;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await handoff;
    expect(handed).toBe(true);
  });

  test('never rejects when a queued operation fails', async () => {
    mockExecute.mockImplementation(async (text) => {
      if (JSON.parse(text).operation === 'configure')
        return JSON.stringify('opaque-generation-handle');
      throw new Error('native rejected');
    });
    const client = new CallReportV2Client(options);
    const queued = client.submit([{ kind: 'sdkCreated', durationMs: 1 }]);
    await expect(queued).rejects.toThrow('native rejected');
    await expect(client.awaitNativeHandoff()).resolves.toBeUndefined();
  });
});
