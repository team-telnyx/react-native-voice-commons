import * as reactNative from 'react-native';
import {
  CALL_REPORT_V2_FGS_FLUSH_MAX_MS,
  CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
  CallReportV2Telemetry,
} from '../../src/internal/call-report-v2';
import type { CallServiceFlushDeps } from '../../src/internal/call-service-flush';
import { CallServiceFlushController } from '../../src/internal/call-service-flush';

const settleMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const advance = async (ms: number): Promise<void> => {
  await jest.advanceTimersByTimeAsync(ms);
  await settleMicrotasks();
};

const makeDeps = (): jest.Mocked<CallServiceFlushDeps> => ({
  deferCallServiceStopForFlush: jest.fn().mockResolvedValue(true),
  signalCallServiceFlushDone: jest.fn().mockResolvedValue(true),
  endCall: jest.fn().mockResolvedValue(true),
  settle: jest.fn((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  flush: jest.fn().mockResolvedValue(true),
});

describe('Deferred call service stop for the Call Report V2 flush (t057)', () => {
  let deps: jest.Mocked<CallServiceFlushDeps>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    reactNative.Platform.OS = 'android';
    deps = makeDeps();
  });

  afterEach(() => {
    reactNative.Platform.OS = 'ios';
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('is Android-only', async () => {
    reactNative.Platform.OS = 'ios';
    const controller = new CallServiceFlushController(deps);

    await expect(controller.endCall('call-1', undefined)).resolves.toBe(false);
    expect(deps.deferCallServiceStopForFlush).not.toHaveBeenCalled();
    expect(deps.endCall).not.toHaveBeenCalled();
  });

  it('keeps the legacy immediate stop when no foreground service runs', async () => {
    deps.deferCallServiceStopForFlush.mockResolvedValue(false);
    const controller = new CallServiceFlushController(deps);

    await expect(controller.endCall('call-1', undefined)).resolves.toBe(false);
    expect(deps.deferCallServiceStopForFlush).toHaveBeenCalledWith('call-1');
    expect(deps.endCall).toHaveBeenCalledWith('call-1');
    expect(deps.flush).not.toHaveBeenCalled();
    expect(deps.signalCallServiceFlushDone).not.toHaveBeenCalled();
  });

  it('defers the stop and waits for the flush before signalling', async () => {
    let releaseFlush: (value: boolean) => void = () => {};
    deps.flush.mockImplementation(
      () => new Promise<boolean>((resolve) => (releaseFlush = resolve))
    );
    const controller = new CallServiceFlushController(deps);

    await expect(controller.endCall('call-1', undefined)).resolves.toBe(true);
    expect(deps.deferCallServiceStopForFlush).toHaveBeenCalledWith('call-1');

    // Settle runs first; the flush must not start before the settle window.
    await settleMicrotasks();
    expect(deps.flush).not.toHaveBeenCalled();
    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS - 1);
    expect(deps.flush).not.toHaveBeenCalled();

    await advance(1);
    expect(deps.flush).toHaveBeenCalledWith(
      CALL_REPORT_V2_FGS_FLUSH_MAX_MS - CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
      undefined
    );
    expect(deps.signalCallServiceFlushDone).not.toHaveBeenCalled();

    releaseFlush(true);
    await settleMicrotasks();
    expect(deps.signalCallServiceFlushDone).toHaveBeenCalledTimes(1);
    expect(deps.endCall).not.toHaveBeenCalled();
  });

  it('stops at the cap when the flush exhausts its budget', async () => {
    const flushBudget = CALL_REPORT_V2_FGS_FLUSH_MAX_MS - CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS;
    deps.flush.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), flushBudget);
        })
    );
    const controller = new CallServiceFlushController(deps);

    await controller.endCall('call-1', undefined);
    await settleMicrotasks();

    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS + flushBudget - 1);
    expect(deps.signalCallServiceFlushDone).not.toHaveBeenCalled();

    await advance(1);
    expect(deps.signalCallServiceFlushDone).toHaveBeenCalledTimes(1);
    expect(controller.isWaitingForFlush).toBe(false);
  });

  it('a new call during the wait keeps the service', async () => {
    let releaseFlush: (value: boolean) => void = () => {};
    deps.flush.mockImplementation(
      () => new Promise<boolean>((resolve) => (releaseFlush = resolve))
    );
    const controller = new CallServiceFlushController(deps);

    await controller.endCall('call-1', undefined);
    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS);
    expect(deps.flush).toHaveBeenCalledTimes(1);

    // A new call became active: the service must stay up.
    controller.keepServiceForNewCall();
    expect(controller.isWaitingForFlush).toBe(false);

    releaseFlush(true);
    await settleMicrotasks();

    expect(deps.signalCallServiceFlushDone).not.toHaveBeenCalled();
    expect(deps.endCall).not.toHaveBeenCalled();
  });

  it('a superseded wait does not block a fresh stop for a later call', async () => {
    let releaseFlush: (value: boolean) => void = () => {};
    deps.flush.mockImplementation(
      () => new Promise<boolean>((resolve) => (releaseFlush = resolve))
    );
    const controller = new CallServiceFlushController(deps);

    await controller.endCall('call-1', undefined);
    controller.keepServiceForNewCall();

    await controller.endCall('call-2', undefined);
    expect(controller.isWaitingForFlush).toBe(true);
    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS);
    expect(deps.flush).toHaveBeenCalledTimes(1);

    releaseFlush(true);
    await settleMicrotasks();
    expect(deps.signalCallServiceFlushDone).toHaveBeenCalledTimes(1);
  });

  it('coalesces repeated stop requests into one wait and one signal', async () => {
    let releaseFlush: (value: boolean) => void = () => {};
    deps.flush.mockImplementation(
      () => new Promise<boolean>((resolve) => (releaseFlush = resolve))
    );
    const controller = new CallServiceFlushController(deps);

    await controller.endCall('call-1', undefined);
    await controller.endCall('call-2', undefined);

    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS);
    expect(deps.flush).toHaveBeenCalledTimes(1);

    releaseFlush(true);
    await settleMicrotasks();
    expect(deps.signalCallServiceFlushDone).toHaveBeenCalledTimes(1);
  });

  it('flushes promptly when reporting is disabled (no telemetry owner)', async () => {
    const telemetry = new CallReportV2Telemetry(); // no owner: reporting disabled
    const controller = new CallServiceFlushController(deps);

    await controller.endCall('call-1', telemetry);
    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS);
    await settleMicrotasks();

    expect(deps.flush).toHaveBeenCalledWith(
      CALL_REPORT_V2_FGS_FLUSH_MAX_MS - CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
      telemetry
    );
    expect(deps.signalCallServiceFlushDone).toHaveBeenCalledTimes(1);
  });

  it('forwards the telemetry owner to the flush', async () => {
    const telemetry = new CallReportV2Telemetry();
    await telemetry.session({
      signalingHost: 'wss://rtc.telnyx.com',
      loginType: 'token',
      sdkInstanceId: 'inst-1',
    });
    const controller = new CallServiceFlushController(deps);

    await controller.endCall('call-1', telemetry);
    await advance(CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS);
    await settleMicrotasks();

    expect(deps.flush).toHaveBeenCalledWith(
      CALL_REPORT_V2_FGS_FLUSH_MAX_MS - CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
      telemetry
    );
    expect(deps.signalCallServiceFlushDone).toHaveBeenCalledTimes(1);
  });
});
