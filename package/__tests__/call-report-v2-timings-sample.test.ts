import { Call } from '../lib/call';
import { V2TimingMarks } from '../lib/v2-host-events';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

function buildCall(getStats: jest.Mock) {
  const hostEvents: Array<{ event: string; payload: Record<string, any> }> = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    submit: jest.fn(async () => undefined),
    reportIceCandidate: jest.fn(),
    reportMediaSnapshot: jest.fn(),
    reportMediaPermission: jest.fn(async (input: Record<string, any>) => {
      hostEvents.push({ event: 'media_permission', payload: input });
    }),
    reportError: jest.fn(async (input: Record<string, any>) => {
      hostEvents.push({ event: 'error', payload: input });
    }),
    reportHostEvent: jest.fn(async (event: string, payload: Record<string, any>) => {
      hostEvents.push({ event, payload });
    }),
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
  } as any);
  const peer: any = {
    getPeerConnection: () => ({ getStats }),
    close: jest.fn(),
    v2Marks: new V2TimingMarks(),
  };
  (call as any).peer = peer;
  (call as any).wireIceRecovery();
  return { call, peer, hostEvents };
}

async function flush() {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

const connectedStats = (iceState: string, packets: number) =>
  new Map<string, unknown>([
    ['in-1', { id: 'in-1', type: 'inbound-rtp', kind: 'audio', packetsReceived: packets }],
    ['out-1', { id: 'out-1', type: 'outbound-rtp', kind: 'audio', packetsSent: packets }],
    [
      'tr-1',
      {
        id: 'tr-1',
        type: 'transport',
        selectedCandidatePairId: 'pair-1',
        dtlsState: 'connected',
        iceState,
      },
    ],
    ['pair-1', { id: 'pair-1', type: 'candidate-pair', state: 'in-progress', nominated: false }],
  ]);

describe('call_timings from the DTLS-connected stats sample (native #903)', () => {
  test('the sample that sees DTLS connected dates ICE connected and the first packets', async () => {
    const { call, peer, hostEvents } = buildCall(
      jest.fn().mockResolvedValue(connectedStats('connected', 3))
    );
    call.markV2Timing('call-active');
    peer.onPeerConnectionStateChange('connected');
    await flush();
    const timings = hostEvents.filter((e) => e.event === 'call_timings');
    expect(timings).toHaveLength(1);
    expect(timings[0].payload['complete']).toBe(true);
    expect(typeof timings[0].payload['ice_connected_ms']).toBe('number');
    expect(typeof timings[0].payload['first_packet_received_ms']).toBe('number');
    expect(typeof timings[0].payload['extra']['first_packet_sent_ms']).toBe('number');
  });

  test('an earlier iceconnectionstatechange mark wins over the stats observation', async () => {
    const { call, peer, hostEvents } = buildCall(
      jest.fn().mockResolvedValue(connectedStats('connected', 0))
    );
    (call as any).v2StartedAt = 0;
    peer.v2Marks.marks['ice-connected'] = 5;
    call.markV2Timing('call-active');
    peer.onPeerConnectionStateChange('connected');
    await flush();
    const timings = hostEvents.find((e) => e.event === 'call_timings')!;
    expect(timings.payload['ice_connected_ms']).toBe(5);
    expect(timings.payload['first_packet_received_ms']).toBeUndefined();
    expect(timings.payload['extra']?.['first_packet_sent_ms']).toBeUndefined();
  });

  test('no ICE mark is invented when the stats do not show ICE connected', async () => {
    const { call, peer, hostEvents } = buildCall(
      jest.fn().mockResolvedValue(connectedStats('checking', 0))
    );
    call.markV2Timing('call-active');
    peer.onPeerConnectionStateChange('connected');
    await flush();
    const timings = hostEvents.find((e) => e.event === 'call_timings')!;
    expect(timings.payload['ice_connected_ms']).toBeUndefined();
  });

  test('a failed stats sample still sends the timings', async () => {
    const { call, peer, hostEvents } = buildCall(jest.fn().mockRejectedValue(new Error('gone')));
    call.markV2Timing('call-active');
    peer.onPeerConnectionStateChange('connected');
    await flush();
    expect(hostEvents.filter((e) => e.event === 'call_timings')).toHaveLength(1);
  });
});

describe('answer gate microphone denial (JS answer() getUserMedia denied)', () => {
  test('records the call media_permission denial and the fatal 42001 error', async () => {
    const { call, hostEvents } = buildCall(jest.fn().mockResolvedValue(new Map()));
    call.observeV2MicrophoneDenied();
    await flush();
    const permission = hostEvents.find((e) => e.event === 'media_permission')!;
    expect(permission.payload).toEqual(
      expect.objectContaining({
        kind: 'microphone',
        granted: false,
        error: expect.objectContaining({ name: 'NotAllowedError', code: '42001' }),
      })
    );
    const error = hostEvents.find((e) => e.event === 'error')!;
    expect(error.payload).toEqual(expect.objectContaining({ code: '42001' }));
    expect(hostEvents.findIndex((e) => e.event === 'media_permission')).toBeLessThan(
      hostEvents.findIndex((e) => e.event === 'error')
    );
  });
});
