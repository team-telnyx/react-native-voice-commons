import log from 'loglevel';

// Mock dependencies (same pattern as media-events.test.ts / peer-state-callbacks.test.ts)
jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn(() => jest.fn()),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

jest.mock('react-native-webrtc', () => ({
  RTCPeerConnection: jest.fn().mockImplementation(() => {
    const listeners = new Map();
    return {
      setRemoteDescription: jest.fn(() => Promise.resolve()),
      addEventListener: jest.fn((type: string, listener: () => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      }),
      removeEventListener: jest.fn(),
      // Exposed for tests that need to fire peer-connection events.
      __dispatch: (type: string) => {
        for (const listener of listeners.get(type) ?? []) {
          listener();
        }
      },
    };
  }),
  RTCSessionDescription: jest.fn(),
  MediaStream: jest.fn(),
  mediaDevices: { getUserMedia: jest.fn() },
}));

jest.mock('../lib/connection');
jest.mock('../lib/login-handler');
jest.mock('../lib/keep-alive-handler');

import { TelnyxRTC } from '../lib/client';
// `../lib/peer` is mapped to the manual mock in jest.config.js; the doubled
// path bypasses that mapping so the real Peer implementation is loaded.
import { Peer } from '../lib/./peer';

const ICE_SAMPLE = 'asbdclpr0sample000ice';
const ICE_UFRAG = '8hhietopsecretufrag';
const SDP = [
  'v=0',
  'o=- 1753331097 1753331099 IN IP4 185.246.41.194',
  `a=ice-ufrag:${ICE_UFRAG}`,
  `a=ice-pwd:${ICE_SAMPLE}`,
  'a=candidate:1 1 UDP 2130706431 185.246.41.194 16952 typ host',
].join('\r\n');

/**
 * VSDK-1323 (changes-requested): full messages are logged again in client.ts
 * (socket-message, attach, media, answer) and peer.ts (remote description) —
 * each of those sites must log a redacted copy so ICE credentials and login
 * secrets never reach a debug line after the connection boundary.
 */
describe('message log redaction beyond the connection boundary', () => {
  let client: TelnyxRTC;
  let debugSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let consoleLogSpy: jest.SpyInstance;

  const loggedDebugText = () =>
    debugSpy.mock.calls
      .map((args) =>
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
      )
      .join('\n');

  const loggedWarnText = () =>
    warnSpy.mock.calls
      .map((args) =>
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
      )
      .join('\n');

  const loggedConsoleText = () =>
    consoleLogSpy.mock.calls
      .map((args) =>
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
      )
      .join('\n');

  beforeEach(() => {
    jest.clearAllMocks();
    // Spy AFTER constructing the client: the constructor calls log.setLevel,
    // which rebinds loglevel's methods and would detach a pre-existing spy.
    client = new TelnyxRTC({ logLevel: 'debug' });
    debugSpy = jest.spyOn(log, 'debug');
    warnSpy = jest.spyOn(log, 'warn');
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    debugSpy.mockRestore();
    warnSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  it('redacts ICE credentials in the socket-message debug log', () => {
    const message = { id: '1', method: 'telnyx_rtc.answer', result: { sdp: SDP } };

    (client as any).onSocketMessage(message);

    const text = loggedDebugText();
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    // The original message keeps its real SDP — only the log copy is redacted.
    expect((message as any).result.sdp).toBe(SDP);
  });

  it('redacts ICE credentials in the attach-message debug log', () => {
    const attach = {
      method: 'telnyx_rtc.attach',
      params: { callID: 'attach-call', sdp: SDP },
    };

    (client as any).handleCallAttach(attach as any);

    const text = loggedDebugText();
    expect(text).toContain('Attach message:');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((attach as any).params.sdp).toBe(SDP);
  });

  it('redacts ICE credentials in the media-message debug log', () => {
    const media = {
      method: 'telnyx_rtc.media',
      params: { callID: 'unmatched', sdp: SDP, target: 'remote' },
    };

    (client as any).handleMediaEvent(media as any);

    const text = loggedDebugText();
    expect(text).toContain('Media message:');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((media as any).params.sdp).toBe(SDP);
  });

  it('redacts ICE credentials in the answer-message debug log', () => {
    const answer = {
      method: 'telnyx_rtc.answer',
      params: { callID: 'unmatched', sdp: SDP },
    };

    (client as any).handleCallAnswer(answer as any);

    const text = loggedDebugText();
    expect(text).toContain('Answer message:');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((answer as any).params.sdp).toBe(SDP);
  });

  it('redacts the session SDP in the peer remote-description debug log', async () => {
    const peer = new Peer({ destinationNumber: '+1555****4567' } as any).createPeerConnection();
    const session = { type: 'answer', sdp: SDP };

    await peer.setRemoteDescriptionStrict(session as any);

    const matched = debugSpy.mock.calls.find((c) =>
      c.some((a) => typeof a === 'string' && a.includes('Setting remote description'))
    );
    expect(matched).toBeDefined();
    const rendered = JSON.stringify(matched);
    expect(rendered).toContain('[REDACTED]');
    expect(rendered).not.toContain(ICE_SAMPLE);
    expect(rendered).not.toContain(ICE_UFRAG);
    // Original session object is untouched.
    expect(session.sdp).toBe(SDP);
  });

  // Post-handoff re-review #3: a class instance (non-plain object) reaching
  // the remote-description site used to bypass the redactor entirely — its
  // enumerable fields (react-native-webrtc keeps _sdp/_type as own data
  // properties behind prototype getters) carried the ICE credentials through.
  it('redacts the session SDP when the remote description is a class instance', async () => {
    const peer = new Peer({ destinationNumber: '+1555****4567' } as any).createPeerConnection();

    class FakeSessionDescription {
      _sdp: string;
      _type: string;
      constructor(init: { type: string; sdp: string }) {
        this._sdp = init.sdp;
        this._type = init.type;
      }
      get sdp() {
        return this._sdp;
      }
      get type() {
        return this._type;
      }
      toJSON() {
        return { sdp: this._sdp, type: this._type };
      }
    }

    const session = new FakeSessionDescription({ type: 'answer', sdp: SDP });

    await peer.setRemoteDescriptionStrict(session as any);

    const matched = debugSpy.mock.calls.find((c) =>
      c.some((a) => typeof a === 'string' && a.includes('Setting remote description'))
    );
    expect(matched).toBeDefined();
    const rendered = JSON.stringify(matched);
    expect(rendered).toContain('[REDACTED]');
    expect(rendered).not.toContain(ICE_SAMPLE);
    expect(rendered).not.toContain(ICE_UFRAG);
    // Original session object is untouched.
    expect(session.sdp).toContain(ICE_SAMPLE);
  });

  // Post-handoff re-review (cycle 15): the serialize-once guarantee restored
  // for Connection.send must hold at the remote-description site too — a
  // stateful accessor on the session init is read exactly once, by
  // serialization, and both the redacted log copy and the applied
  // description derive from that single read. Redacting the original
  // directly evaluated the accessor before `new RTCSessionDescription`
  // read it again: a getter that succeeds once and then throws made
  // remote-description setup fail.
  it('reads a stateful session accessor exactly once and delivers the first-read value', async () => {
    const peer = new Peer({ destinationNumber: '+1555****4567' } as any).createPeerConnection();

    let reads = 0;
    const session: any = {};
    Object.defineProperty(session, 'sdp', {
      get() {
        reads += 1;
        if (reads === 1) {
          return 'first-read-sdp';
        }
        throw new Error(`getter exploded on read ${reads}`);
      },
      enumerable: true,
      configurable: true,
    });

    await expect(peer.setRemoteDescriptionStrict(session as any)).resolves.toBe(peer);

    // The accessor ran exactly once — inside JSON.stringify for the wire.
    expect(reads).toBe(1);
    // The description is built from the serialized snapshot, not by a second
    // accessor pass over the original.
    const { RTCSessionDescription } = require('react-native-webrtc');
    expect(RTCSessionDescription).toHaveBeenCalledWith({ sdp: 'first-read-sdp' });
    // The log copy renders the wire — the accessor's error text never leaks.
    expect(loggedDebugText()).not.toContain('getter exploded');
  });

  // Post-handoff re-review (cycle 15b): prototype-backed inits must survive
  // the materialized-snapshot path — JSON.stringify only covers own
  // enumerable properties, so an init that exposes type/sdp through
  // prototype getters serializes to {} and would have lost its SDP.
  // Materializing the members once (instead of treating the serialized
  // object as the init dictionary) reads each prototype getter exactly
  // once — the same read the constructor itself performs.
  it('materializes prototype-backed session members once and still delivers the SDP', async () => {
    const peer = new Peer({ destinationNumber: '+1555****4567' } as any).createPeerConnection();

    let sdpReads = 0;
    class ProtoSession {
      get type() {
        return 'answer';
      }
      get sdp() {
        sdpReads += 1;
        return `p-${sdpReads}`;
      }
    }

    const session: any = new ProtoSession();

    await expect(peer.setRemoteDescriptionStrict(session)).resolves.toBe(peer);

    // The prototype getter ran exactly once, at materialization time; the
    // applied description carries the value that single read produced.
    expect(sdpReads).toBe(1);
    const { RTCSessionDescription } = require('react-native-webrtc');
    expect(RTCSessionDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'p-1' });
  });

  // Post-handoff re-review of the PR branch: the RELEASE DEBUG console.log
  // copies in onSocketMessage and the raw invite log in handleCallInvite used
  // the original message — ICE credentials and login secrets reached production
  // logs regardless of the configured log level. Each must log redacted text.
  it('redacts ICE credentials in the RELEASE DEBUG invite console log', () => {
    const invite = {
      method: 'telnyx_rtc.invite',
      params: { callID: 'invite-console-1', sdp: SDP },
    };

    Promise.resolve((client as any).onSocketMessage(invite)).catch(() => {});

    const text = loggedConsoleText();
    expect(text).toContain('RELEASE DEBUG - Detected invite event');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((invite as any).params.sdp).toBe(SDP);
  });

  it('redacts ICE credentials in the RELEASE DEBUG attach console log', () => {
    const attach = {
      method: 'telnyx_rtc.attach',
      params: { callID: 'attach-console-1', sdp: SDP },
    };

    Promise.resolve((client as any).onSocketMessage(attach)).catch(() => {});

    const text = loggedConsoleText();
    expect(text).toContain('RELEASE DEBUG - Detected attach event');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((attach as any).params.sdp).toBe(SDP);
  });

  it('redacts ICE credentials in the RELEASE DEBUG media console log', () => {
    const media = {
      method: 'telnyx_rtc.media',
      params: { callID: 'media-console-1', sdp: SDP, target: 'remote' },
    };

    Promise.resolve((client as any).onSocketMessage(media)).catch(() => {});

    const text = loggedConsoleText();
    expect(text).toContain('RELEASE DEBUG - Detected media event');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((media as any).params.sdp).toBe(SDP);
  });

  it('redacts ICE credentials in the RELEASE DEBUG answer console log', () => {
    const answer = {
      method: 'telnyx_rtc.answer',
      params: { callID: 'answer-console-1', sdp: SDP },
    };

    Promise.resolve((client as any).onSocketMessage(answer)).catch(() => {});

    const text = loggedConsoleText();
    expect(text).toContain('RELEASE DEBUG - Detected answer event');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((answer as any).params.sdp).toBe(SDP);
  });

  it('redacts the raw invite in the handleCallInvite debug log', () => {
    const invite = {
      method: 'telnyx_rtc.invite',
      params: { callID: 'invite-debug-1', sdp: SDP },
    };

    Promise.resolve((client as any).onSocketMessage(invite)).catch(() => {});

    const text = loggedDebugText();
    expect(text).toContain('Invite message:');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    expect((invite as any).params.sdp).toBe(SDP);
  });

  // Post-handoff re-review #2 of the PR branch: an INVITE carrying SDP but a
  // missing/falsy params.callID fails isInviteEvent and reaches the warn-level
  // "isInviteEvent returned false" line, which logged the original message.
  // The warning stays enabled in production builds, so a malformed invite must
  // have its ICE credentials redacted too.
  it('redacts ICE credentials in the invalid-invite warn log', () => {
    const invite = {
      method: 'telnyx_rtc.invite',
      params: { sdp: SDP },
    };

    (client as any).onSocketMessage(invite);

    const text = loggedWarnText();
    expect(text).toContain('isInviteEvent returned false');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    // The original message keeps its real SDP — only the log copy is redacted.
    expect((invite as any).params.sdp).toBe(SDP);
  });

  // Codex P2 (2026-12-02, post-41e9116 review): a local trickle candidate
  // still reached the raw debug calls before the outbound message hits the
  // redacted connection log — once in Peer.onIceCandidate and again in
  // WebRTCReporter.onIceCandidate when debug reporting is active. Both
  // candidates carry the same `ufrag <value>` credential, so each site must
  // pass its log argument through the redactor.
  it('redacts the local ICE candidate in the peer debug log', () => {
    const peer = new Peer({ destinationNumber: '+1555****4567' } as any).createPeerConnection();
    const ev = {
      candidate: {
        candidate:
          'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host generation 0 ufrag 8hhietopsecretufrag network-id 3',
        sdpMid: '0',
        sdpMLineIndex: 0,
        usernameFragment: '8hhi',
      },
    };

    (peer as any).onIceCandidate(ev as any);

    const matched = debugSpy.mock.calls.find((c) =>
      c.some((a) => typeof a === 'string' && a.includes('[Peer] ICE candidate'))
    );
    expect(matched).toBeDefined();
    const rendered = JSON.stringify(matched);
    expect(rendered).toContain('[REDACTED]');
    expect(rendered).not.toContain(ICE_UFRAG);
    // The structured usernameFragment fragment is masked with the string form.
    expect(rendered).not.toContain('8hhi');
    // Non-credential candidate fields survive in the log copy.
    expect(rendered).toContain('candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host');
  });

  it('redacts the ICE candidate in the WebRTCReporter debug log', () => {
    const { WebRTCReporter } =
      require('../lib/webrtc-reporter.ts') as typeof import('../lib/webrtc-reporter');
    const connection = { send: jest.fn() };
    const reporter = new WebRTCReporter({
      connection,
      peerId: 'reporter-peer',
      connectionId: 'reporter-connection',
      peerConnection: {},
    } as any);
    // The debug line sits behind the debugReportStarted gate; enable it
    // directly so the test does not need the stats timer.
    (reporter as any).debugReportStarted = true;
    const candidate = {
      candidate:
        'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host generation 0 ufrag 8hhietopsecretufrag network-id 3',
      sdpMid: '0',
      sdpMLineIndex: 0,
      usernameFragment: '8hhi',
    };

    reporter.onIceCandidate(candidate as any);

    const matched = debugSpy.mock.calls.find((c) =>
      c.some((a) => typeof a === 'string' && a.includes('[WebRTCReporter] ICE candidate'))
    );
    expect(matched).toBeDefined();
    const rendered = JSON.stringify(matched);
    expect(rendered).toContain('[REDACTED]');
    expect(rendered).not.toContain(ICE_UFRAG);
    expect(rendered).not.toContain('8hhi');
    expect(rendered).toContain('candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host');
    // Behavior is unchanged: the debug report still carries the real candidate.
    expect(connection.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(connection.send.mock.calls[0][0])).toContain(ICE_UFRAG);
  });
});
