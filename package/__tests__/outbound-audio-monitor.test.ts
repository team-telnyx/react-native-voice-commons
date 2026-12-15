import { Call } from '../lib/call';
import type { Connection } from '../lib/connection';
import {
  AudioPacketCounts,
  OutboundAudioMonitor,
  readAudioPacketCounts,
} from '../lib/outbound-audio-monitor';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const INTERVAL = 1000;

async function tick(count = 1) {
  for (let i = 0; i < count; i += 1) {
    await jest.advanceTimersByTimeAsync(INTERVAL);
  }
}

function createMonitor(samples: Array<AudioPacketCounts | null>, muted = () => false) {
  let index = 0;
  const readPacketCounts = jest.fn(async () => samples[Math.min(index++, samples.length - 1)]);
  const onStall = jest.fn();
  const onGiveUp = jest.fn();
  const monitor = new OutboundAudioMonitor({
    readPacketCounts,
    isMuted: muted,
    onStall,
    onGiveUp,
    intervalMs: INTERVAL,
  });
  return { monitor, readPacketCounts, onStall, onGiveUp };
}

describe('OutboundAudioMonitor', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('reports a stall after one second of inbound audio with nothing sent', async () => {
    const { monitor, onStall } = createMonitor([
      { sent: 0, received: 0 },
      { sent: 0, received: 50 },
    ]);
    monitor.start();

    await tick();
    expect(onStall).not.toHaveBeenCalled();

    await tick();
    expect(onStall).toHaveBeenCalledWith({ attempt: 1, packetsSent: 0, packetsReceived: 50 });
    monitor.stop();
  });

  it('leaves a healthy call alone', async () => {
    const { monitor, onStall } = createMonitor([
      { sent: 0, received: 0 },
      { sent: 50, received: 50 },
      { sent: 100, received: 100 },
    ]);
    monitor.start();
    await tick(3);
    expect(onStall).not.toHaveBeenCalled();
    monitor.stop();
  });

  it('ignores calls where the remote side is not sending either', async () => {
    const { monitor, onStall } = createMonitor([
      { sent: 0, received: 0 },
      { sent: 0, received: 2 },
      { sent: 0, received: 4 },
    ]);
    monitor.start();
    await tick(3);
    expect(onStall).not.toHaveBeenCalled();
    monitor.stop();
  });

  it('ignores muted calls', async () => {
    const { monitor, onStall } = createMonitor(
      [
        { sent: 0, received: 0 },
        { sent: 0, received: 50 },
        { sent: 0, received: 100 },
      ],
      () => true
    );
    monitor.start();
    await tick(3);
    expect(onStall).not.toHaveBeenCalled();
    monitor.stop();
  });

  it('measures again after each report and gives up after the limit', async () => {
    const stalled = Array.from({ length: 30 }, (_, i) => ({ sent: 0, received: i * 50 }));
    const { monitor, onStall, onGiveUp } = createMonitor(stalled);
    monitor.start();

    await tick(2);
    expect(onStall).toHaveBeenCalledTimes(1);
    await tick(2);
    expect(onStall).toHaveBeenCalledTimes(2);

    await tick(20);
    expect(onStall).toHaveBeenCalledTimes(3);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it('stops polling when stopped', async () => {
    const { monitor, readPacketCounts } = createMonitor([{ sent: 0, received: 0 }]);
    monitor.start();
    await tick();
    monitor.stop();
    const calls = readPacketCounts.mock.calls.length;
    await tick(5);
    expect(readPacketCounts).toHaveBeenCalledTimes(calls);
  });

  it('discards a read still pending across a stop and restart', async () => {
    let resolveOldRead!: (counts: AudioPacketCounts) => void;
    const readPacketCounts = jest
      .fn<Promise<AudioPacketCounts | null>, []>()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveOldRead = resolve)))
      .mockResolvedValueOnce({ sent: 100, received: 200 })
      .mockResolvedValue({ sent: 150, received: 250 });
    const onStall = jest.fn();
    const monitor = new OutboundAudioMonitor({
      readPacketCounts,
      isMuted: () => false,
      onStall,
      intervalMs: INTERVAL,
    });

    monitor.start();
    await tick();
    monitor.stop();
    monitor.start();
    resolveOldRead({ sent: 100, received: 100 });

    await tick();
    expect(readPacketCounts).toHaveBeenCalledTimes(2);
    expect(onStall).not.toHaveBeenCalled();

    await tick();
    expect(readPacketCounts).toHaveBeenCalledTimes(3);
    expect(onStall).not.toHaveBeenCalled();
    monitor.stop();
  });

  it('keeps one polling loop when restarted from a stall report', async () => {
    const { monitor, readPacketCounts, onStall } = createMonitor([
      { sent: 0, received: 0 },
      { sent: 0, received: 50 },
      { sent: 50, received: 100 },
    ]);
    onStall.mockImplementationOnce(() => {
      monitor.stop();
      monitor.start();
    });
    monitor.start();
    await tick(2);
    expect(onStall).toHaveBeenCalledTimes(1);

    await tick();
    expect(readPacketCounts).toHaveBeenCalledTimes(3);
    monitor.stop();
  });
});

describe('readAudioPacketCounts', () => {
  const pc = (reports: any[]) => ({
    getStats: async () => new Map(reports.map((report, i) => [String(i), report])),
  });

  it('sums audio RTP packets', async () => {
    expect(
      await readAudioPacketCounts(
        pc([
          { type: 'outbound-rtp', kind: 'audio', packetsSent: 12 },
          { type: 'inbound-rtp', kind: 'audio', packetsReceived: 30 },
          { type: 'inbound-rtp', kind: 'video', packetsReceived: 99 },
        ])
      )
    ).toEqual({ sent: 12, received: 30 });
  });

  it('treats a missing outbound-rtp report as nothing sent', async () => {
    expect(
      await readAudioPacketCounts(pc([{ type: 'inbound-rtp', kind: 'audio', packetsReceived: 30 }]))
    ).toEqual({ sent: 0, received: 30 });
  });

  it('returns null without stats or inbound audio', async () => {
    expect(await readAudioPacketCounts(null)).toBeNull();
    expect(await readAudioPacketCounts(pc([]))).toBeNull();
  });
});

describe('Call outbound audio monitoring', () => {
  let packets: { sent: number; received: number };
  let trackEnabled: boolean;

  function buildCall() {
    const connection: any = {
      addListener: jest.fn(),
      send: jest.fn(),
      sendAndWait: jest.fn(),
      isConnected: true,
      inboundIdleMs: 0,
      confirmedOutboundIdleMs: 0,
    };
    const peerConnection = {
      getStats: jest.fn(
        async () =>
          new Map<string, any>([
            ['out', { type: 'outbound-rtp', kind: 'audio', packetsSent: packets.sent }],
            ['in', { type: 'inbound-rtp', kind: 'audio', packetsReceived: packets.received }],
          ])
      ),
    };
    const call = new Call({
      connection: connection as Connection,
      options: {
        destinationNumber: '+155****4567',
        localStream: { getAudioTracks: () => [{ enabled: trackEnabled }] } as any,
      },
      sessionId: 'session-id',
      direction: 'inbound',
      telnyxSessionId: 'telnyx-session-id',
      telnyxLegId: 'telnyx-leg-id',
      callId: 'stall-call-id',
      callState: 'connecting',
    });
    (call as any).peer = { getPeerConnection: () => peerConnection, close: jest.fn() };
    (call as any).startCallReportCollector = jest.fn();
    return call;
  }

  const stallFor = async (seconds: number) => {
    for (let i = 0; i < seconds; i += 1) {
      packets.received += 50;
      await tick();
    }
  };

  beforeEach(() => {
    jest.useFakeTimers();
    packets = { sent: 0, received: 0 };
    trackEnabled = true;
  });

  afterEach(() => jest.useRealTimers());

  it('emits telnyx.call.outboundAudioStalled while active', async () => {
    const call = buildCall();
    const listener = jest.fn();
    call.on('telnyx.call.outboundAudioStalled', listener);

    (call as any).setState('active');
    await stallFor(2);

    expect(listener).toHaveBeenCalledWith(call, {
      attempt: 1,
      packetsSent: 0,
      packetsReceived: 100,
    });
    (call as any).setState('ended');
  });

  it('stops watching when the call leaves active, and restarts on resume', async () => {
    const call = buildCall();
    const listener = jest.fn();
    call.on('telnyx.call.outboundAudioStalled', listener);

    (call as any).setState('active');
    (call as any).setState('held');
    await stallFor(4);
    expect(listener).not.toHaveBeenCalled();

    (call as any).setState('active');
    await stallFor(2);
    expect(listener).toHaveBeenCalledTimes(1);
    (call as any).setState('ended');
  });

  it('does not report while the microphone is muted', async () => {
    trackEnabled = false;
    const call = buildCall();
    const listener = jest.fn();
    call.on('telnyx.call.outboundAudioStalled', listener);

    (call as any).setState('active');
    await stallFor(4);

    expect(listener).not.toHaveBeenCalled();
    (call as any).setState('ended');
  });
});
