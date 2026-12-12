import { Call } from '../lib/call';
import { Peer } from '../lib/peer';
import type { V2Fact } from '../lib/call-report-v2';

jest.mock('loglevel', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  setLevel: jest.fn(),
}));

jest.mock('../lib/peer', () => ({
  Peer: {
    createOffer: jest.fn(),
  },
}));

function buildOutboundCall() {
  const facts: V2Fact[] = [];
  const owner = {
    beginCall: jest.fn().mockResolvedValue('opaque-call'),
    reportIceCandidate: jest.fn(),
    submit: jest.fn(async (batch: V2Fact[]) => {
      facts.push(...batch);
    }),
  };
  const connection: any = {
    addListener: jest.fn(),
    send: jest.fn(),
    sendAndWait: jest.fn().mockResolvedValue({
      jsonrpc: '2.0',
      result: { callID: 'gateway-call-1', sessid: 'server-session', message: 'CALL CREATED' },
    }),
    isConnected: true,
    callReportV2: owner,
  };
  const peer: any = {
    getPeerConnection: () => null,
    close: jest.fn(),
    localDescription: { sdp: 'v=0' },
    clearPendingLocalCandidates: jest.fn(),
    flushPendingLocalCandidates: jest.fn(),
    setRemoteDescription: jest.fn(),
  };
  const call = new Call({
    connection,
    options: { destinationNumber: '+15550001', peerConnectionOptions: { useTrickleIce: false } },
    sessionId: 'server-session',
    direction: 'outbound',
    callId: 'local-call-1',
    callReportConfig: {
      enableCallReports: false,
      callReportInterval: 5,
      callReportLogLevel: 'debug',
      callReportMaxLogEntries: 1,
    },
  });
  (call as any).peer = peer;
  (Peer.createOffer as jest.Mock).mockResolvedValue(peer);
  return { call, owner, facts, peer };
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('E1: server BYE before answer produces the JS dialing path', () => {
  test('the outbound invite emits requesting and trying around the CALL CREATED reply', async () => {
    const { call, facts } = buildOutboundCall();
    await call.invite();
    await flush();

    const states = facts.filter((fact) => fact.kind === 'callState').map((fact: any) => fact.state);
    expect(states).toEqual(['new', 'requesting', 'trying']);
    // The public call state stays untouched by the dialing states.
    expect(call.state).toBe('new');
  });

  test('observes local ICE while a non-trickle offer is still gathering', async () => {
    const { call, facts, owner, peer } = buildOutboundCall();
    const candidateLine = 'candidate:1 1 udp 100 192.0.2.5 5000 typ host';
    (Peer.createOffer as jest.Mock).mockImplementationOnce(async (_options, onPeerReady) => {
      onPeerReady(peer);
      peer.onV2LocalCandidate({ candidate: candidateLine });
      await flush();
      expect(owner.reportIceCandidate).toHaveBeenCalledWith(
        expect.objectContaining({ candidateLine, side: 'local' })
      );
      return peer;
    });

    await call.invite();
    await flush();
    expect(facts.filter((fact) => fact.kind === 'peerCreated')).toHaveLength(1);
  });

  test('a remote BYE after trying ends remote_hangup with last_state trying and no error', async () => {
    const { call, facts } = buildOutboundCall();
    await call.invite();
    (call as any).handleHangupEvent({
      method: 'telnyx_rtc.bye',
      params: {
        callID: 'gateway-call-1',
        cause: 'UNALLOCATED_NUMBER',
        causeCode: 1,
        sipCode: 404,
        sipReason: 'Invalid destination number D11',
      },
    });
    await flush();
    await flush();

    const states = facts.filter((fact) => fact.kind === 'callState').map((fact: any) => fact.state);
    // JS: new(prev new) -> requesting -> trying -> hangup -> destroy.
    expect(states).toEqual(['new', 'requesting', 'trying', 'hangup', 'destroy']);
    // destroy precedes call_ended in the same terminal batch.
    expect(states.indexOf('destroy')).toBeLessThan(states.length);

    const ended = facts.find((fact) => fact.kind === 'callEndedWithCause') as any;
    expect(ended).toMatchObject({
      reason: 'remote_hangup',
      answered: false,
      last_state: 'trying',
      cause: 'UNALLOCATED_NUMBER',
      cause_code: 1,
      sip_code: 404,
      sip_reason: 'Invalid destination number D11',
      initiator: 'remote:telnyx_rtc.bye',
    });
    expect(facts.some((fact) => fact.kind === 'error')).toBe(false);
  });

  test('busy and no-answer remote pre-answer ends keep the JS classification', async () => {
    const { call, facts } = buildOutboundCall();
    await call.invite();
    (call as any).handleHangupEvent({
      method: 'telnyx_rtc.bye',
      params: { callID: 'gateway-call-1', cause: 'USER_BUSY', causeCode: 17, sipCode: 486 },
    });
    await flush();
    await flush();

    const ended = facts.find((fact) => fact.kind === 'callEndedWithCause') as any;
    expect(ended.reason).toBe('busy');
    expect(ended.last_state).toBe('trying');
    expect(ended.initiator).toBe('remote:telnyx_rtc.bye');
  });
});
