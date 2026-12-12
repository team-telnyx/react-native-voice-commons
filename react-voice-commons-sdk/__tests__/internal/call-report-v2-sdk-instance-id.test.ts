import '@react-native-async-storage/async-storage';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));

const INSTANCE_KEY = '@telnyx_v2_sdk_instance_id';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Each call returns a freshly minted loader: the id is memoized per JS
// runtime, so tests need a new module registry to observe a new runtime.
const freshRuntime = async (): Promise<() => Promise<string>> => {
  jest.resetModules();
  const { loadOrCreateSdkInstanceId } = await import('../../src/internal/call-report-v2');
  return loadOrCreateSdkInstanceId;
};

const asyncStorage = async (): Promise<Record<string, jest.Mock>> =>
  (await import('@react-native-async-storage/async-storage')).default as any;

describe('Call Report V2 sdk instance id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('mints the same id twice within one runtime', async () => {
    const load = await freshRuntime();
    const first = await load();
    const second = await load();
    expect(first).toBe(second);
    expect(first).toMatch(UUID_V4_RE);
  });

  it('never writes to AsyncStorage and removes the legacy per-install key once', async () => {
    const load = await freshRuntime();
    const storage = await asyncStorage();

    const id = await load();
    await load();

    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).toHaveBeenCalledTimes(1);
    expect(storage.removeItem).toHaveBeenCalledWith(INSTANCE_KEY);
    expect(id).toMatch(UUID_V4_RE);
  });

  it('ignores a failing AsyncStorage and still reports a fresh id', async () => {
    const load = await freshRuntime();
    const storage = await asyncStorage();
    storage.removeItem.mockRejectedValueOnce(new Error('storage locked'));

    const id = await load();
    expect(id).toMatch(UUID_V4_RE);
  });

  it('mints a different id in a fresh module registry', async () => {
    const load = await freshRuntime();
    const first = await load();

    const loadAgain = await freshRuntime();
    const fresh = await asyncStorage();
    const second = await loadAgain();

    expect(second).not.toBe(first);
    expect(second).toMatch(UUID_V4_RE);
    expect(fresh.setItem).not.toHaveBeenCalled();
    expect(fresh.removeItem).toHaveBeenCalledWith(INSTANCE_KEY);
  });
});
