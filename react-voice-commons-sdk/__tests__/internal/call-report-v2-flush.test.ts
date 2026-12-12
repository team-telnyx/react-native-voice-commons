import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import {
  CALL_REPORT_V2_FLUSH_LINGER_MS,
  CALL_REPORT_V2_FLUSH_TIMEOUT_MS,
  CallReportV2Telemetry,
} from '../../src/internal/call-report-v2';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const settleMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const advance = async (ms: number): Promise<void> => {
  await jest.advanceTimersByTimeAsync(ms);
  await settleMicrotasks();
};

describe('Call Report V2 flush (t057)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('is prompt when Call Report V2 is disabled (no reporting owner)', async () => {
    const telemetry = new CallReportV2Telemetry();

    await expect(telemetry.awaitCallReportV2Flush()).resolves.toBe(true);
  });

  it('drains the pending reports then lingers before returning true', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: 'inst-1',
    });
    const owner = lastOwner();

    let drained = false;
    owner.awaitNativeHandoff.mockImplementation(async () => {
      drained = true;
    });

    const flush = telemetry.awaitCallReportV2Flush();

    // The drain resolves immediately; the flush must not return before the linger.
    await settleMicrotasks();
    expect(drained).toBe(true);
    let flushed = false;
    void flush.then(() => {
      flushed = true;
    });
    await settleMicrotasks();
    expect(flushed).toBe(false);

    await advance(CALL_REPORT_V2_FLUSH_LINGER_MS - 1);
    expect(flushed).toBe(false);

    await advance(1);
    expect(flushed).toBe(true);
    await expect(flush).resolves.toBe(true);
    expect(owner.awaitNativeHandoff).toHaveBeenCalled();
  });

  it('is bounded by the cap when the drain never completes', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: 'inst-1',
    });
    const owner = lastOwner();
    owner.awaitNativeHandoff.mockImplementation(() => new Promise<void>(() => {}));

    const flush = telemetry.awaitCallReportV2Flush();
    let flushed = false;
    void flush.then(() => {
      flushed = true;
    });

    // Drain budget = 4000 - 2000 linger.
    await advance(CALL_REPORT_V2_FLUSH_TIMEOUT_MS - CALL_REPORT_V2_FLUSH_LINGER_MS - 1);
    expect(flushed).toBe(false);

    await advance(1);
    expect(flushed).toBe(false);

    await advance(CALL_REPORT_V2_FLUSH_LINGER_MS);
    await expect(flush).resolves.toBe(false);
  });

  it('keeps lingering after a failed drain so partially handed frames still forward', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: 'inst-1',
    });
    const owner = lastOwner();
    owner.awaitNativeHandoff.mockRejectedValue(new Error('bridge gone'));

    const flush = telemetry.awaitCallReportV2Flush();
    let flushed = false;
    void flush.then((result: boolean) => {
      expect(result).toBe(false);
      flushed = true;
    });

    await settleMicrotasks();
    expect(flushed).toBe(false);

    await advance(CALL_REPORT_V2_FLUSH_LINGER_MS);
    expect(flushed).toBe(true);
  });

  it('clamps a timeout beyond the cap to the cap', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: 'inst-1',
    });
    const owner = lastOwner();
    owner.awaitNativeHandoff.mockImplementation(() => new Promise<void>(() => {}));

    const flush = telemetry.awaitCallReportV2Flush({ timeoutMs: 999_999 });
    await settleMicrotasks();

    await advance(CALL_REPORT_V2_FLUSH_TIMEOUT_MS - CALL_REPORT_V2_FLUSH_LINGER_MS);
    await advance(CALL_REPORT_V2_FLUSH_LINGER_MS);

    await expect(flush).resolves.toBe(false);
  });
});
