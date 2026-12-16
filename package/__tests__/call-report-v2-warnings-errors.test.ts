import { Call, V2_SDK_ERROR_CODES } from '../lib/call';
import { QualityWarningMonitor } from '../lib/quality-warning-monitor';
import type { StatsInterval } from '../lib/call-report-models';
import type { V2Fact } from '../lib/call-report-v2';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

function interval(overrides: Partial<StatsInterval> = {}): StatsInterval {
  return {
    intervalStartUtc: '2026-12-02T10:00:00.000Z',
    intervalEndUtc: '2026-12-02T10:00:05.000Z',
    audio: {
      outbound: {
        packetsSent: 250,
        bytesSent: 40000,
        audioLevelAvg: 0.2,
        bitrateAvg: null,
      },
      inbound: {
        packetsReceived: 250,
        bytesReceived: 40000,
        packetsLost: 0,
        packetsDiscarded: 0,
        jitterBufferDelay: null,
        jitterBufferEmittedCount: null,
        totalSamplesReceived: null,
        concealedSamples: null,
        concealmentEvents: null,
        audioLevelAvg: 0.2,
        jitterAvg: 5,
        bitrateAvg: null,
      },
    },
    connection: {
      roundTripTimeAvg: 0.05,
      packetsSent: 250,
      packetsReceived: 250,
      bytesSent: 40000,
      bytesReceived: 40000,
    },
    ...overrides,
  };
}

describe('QualityWarningMonitor', () => {
  test('high RTT warns once with the measured metric after 3 breaches', () => {
    const warnings: any[] = [];
    const monitor = new QualityWarningMonitor('call-1', (w) => warnings.push(w));
    for (let i = 1; i <= 5; i++) {
      monitor.checkStats(
        interval({
          connection: {
            roundTripTimeAvg: 0.6,
            packetsSent: 250,
            packetsReceived: 250,
            bytesSent: i * 40000,
            bytesReceived: i * 40000,
          },
        })
      );
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: 31001,
      name: 'HIGH_RTT',
      metric: 'rtt_s',
      value: 0.6,
      threshold: 0.4,
    });
  });

  test('warnings throttle per code and recover after the window', () => {
    const warnings: any[] = [];
    const monitor = new QualityWarningMonitor('call-1', (w) => warnings.push(w));
    let tick = 0;
    const high = () =>
      interval({
        connection: {
          roundTripTimeAvg: 0.6,
          packetsSent: 250,
          packetsReceived: 250,
          bytesSent: ++tick * 40000,
          bytesReceived: tick * 40000,
        },
      });
    const normal = () =>
      interval({
        connection: {
          roundTripTimeAvg: 0.05,
          packetsSent: 250,
          packetsReceived: 250,
          bytesSent: ++tick * 40000,
          bytesReceived: tick * 40000,
        },
      });
    monitor.checkStats(high());
    monitor.checkStats(high());
    monitor.checkStats(high());
    monitor.checkStats(high());
    monitor.checkStats(high());
    monitor.checkStats(normal());
    monitor.checkStats(normal());
    monitor.checkStats(normal());
    monitor.checkStats(high());
    monitor.checkStats(high());
    monitor.checkStats(high());
    monitor.checkStats(high());
    expect(warnings.filter((w) => w.code === 31001)).toHaveLength(2);
  });

  test('low MOS derives from per-interval packet deltas', () => {
    const warnings: any[] = [];
    const monitor = new QualityWarningMonitor('call-1', (w) => warnings.push(w));
    let lost = 0;
    for (let i = 0; i < 4; i++) {
      lost += 120;
      monitor.checkStats(
        interval({
          audio: {
            outbound: { packetsSent: 250, bytesSent: 40000, audioLevelAvg: 0.2, bitrateAvg: null },
            inbound: {
              packetsReceived: 250,
              bytesReceived: 40000,
              packetsLost: lost,
              packetsDiscarded: 0,
              jitterBufferDelay: null,
              jitterBufferEmittedCount: null,
              totalSamplesReceived: null,
              concealedSamples: null,
              concealmentEvents: null,
              audioLevelAvg: 0.2,
              jitterAvg: 40,
              bitrateAvg: null,
            },
          },
          connection: {
            roundTripTimeAvg: 0.3,
            packetsSent: 250,
            packetsReceived: 250,
            bytesSent: 40000,
            bytesReceived: 40000,
          },
        })
      );
    }
    const mos = warnings.find((w) => w.code === 31004);
    expect(mos).toBeDefined();
    expect(mos.metric).toBe('mos');
    expect(mos.threshold).toBe(3.5);
  });

  test('ICE and peer connection states map to their registry warnings', () => {
    const warnings: any[] = [];
    const monitor = new QualityWarningMonitor('call-1', (w) => warnings.push(w));
    monitor.onIceConnectionStateChanged('disconnected');
    monitor.onPeerConnectionStateChanged('failed');
    expect(warnings.map((w) => w.code)).toEqual([33001, 33004]);
  });
});

describe('call-scope V2 warnings and coded errors', () => {
  function buildCall() {
    const facts: V2Fact[] = [];
    const owner = {
      beginCall: jest.fn().mockResolvedValue('opaque-call'),
      submit: jest.fn(async (batch) => {
        facts.push(...batch);
      }),
      reportCallWarning: jest.fn(async (input) => facts.push({ kind: 'callWarning', ...input })),
      reportError: jest.fn(async (input) => facts.push({ kind: 'error', ...input })),
    };
    const connection: any = {
      addListener: jest.fn(),
      send: jest.fn(),
      sendAndWait: jest.fn(),
      isConnected: true,
      callReportV2: owner,
    };
    const call = new Call({
      connection,
      options: { destinationNumber: 'local-test' },
      sessionId: 'server-session',
      direction: 'outbound',
      callId: 'call-1',
      callReportConfig: {
        enableCallReports: false,
        callReportInterval: 5,
        callReportLogLevel: 'debug',
        callReportMaxLogEntries: 1,
      },
    });
    return { call, owner, facts };
  }

  test('peer connection failure reaches the callWarning fact family', async () => {
    const { call, facts } = buildCall();
    (call as any).peer = {};
    (call as any).wireIceRecovery();
    const peer = (call as any).peer;
    expect(peer.onPeerConnectionStateChange).toBeInstanceOf(Function);
    peer.onPeerConnectionStateChange('failed');
    for (let i = 0; i < 40; i++) await Promise.resolve();
    const warning = facts.find((f) => f.kind === 'callWarning');
    expect(warning).toMatchObject({ code: 33004, name: 'PEER_CONNECTION_FAILED' });
  });

  test('ICE restart failures report the coded error fact', async () => {
    const { call, facts } = buildCall();
    (call as any).peer = {
      restartIce: jest.fn().mockRejectedValue(new Error('restart failed')),
    };
    const monitor = (call as any).signalingHealthMonitor;
    await monitor.deps.restartIce().catch(() => undefined);
    for (let i = 0; i < 40; i++) await Promise.resolve();
    const error = facts.find((f) => f.kind === 'error');
    expect(error).toMatchObject({
      code: V2_SDK_ERROR_CODES.ICE_RESTART_FAILED,
      name: 'ICE_RESTART_FAILED',
      isFatal: false,
    });
  });
});
