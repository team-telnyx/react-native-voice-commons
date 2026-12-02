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

const ICE_PWD = 'asbdclpr0topsecreticepwd';
const ICE_UFRAG = '8hhietopsecretufrag';
const SDP = [
  'v=0',
  'o=- 1753331097 1753331099 IN IP4 185.246.41.194',
  `a=ice-ufrag:${ICE_UFRAG}`,
  `a=ice-pwd:${ICE_PWD}`,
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

  const loggedDebugText = () =>
    debugSpy.mock.calls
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
  });

  afterEach(() => {
    debugSpy.mockRestore();
  });

  it('redacts ICE credentials in the socket-message debug log', () => {
    const message = { id: '1', method: 'telnyx_rtc.answer', result: { sdp: SDP } };

    (client as any).onSocketMessage(message);

    const text = loggedDebugText();
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(ICE_PWD);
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
    expect(text).not.toContain(ICE_PWD);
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
    expect(text).not.toContain(ICE_PWD);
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
    expect(text).not.toContain(ICE_PWD);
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
    expect(rendered).not.toContain(ICE_PWD);
    expect(rendered).not.toContain(ICE_UFRAG);
    // Original session object is untouched.
    expect(session.sdp).toBe(SDP);
  });
});
