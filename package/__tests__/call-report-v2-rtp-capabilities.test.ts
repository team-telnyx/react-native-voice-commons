import { v2RtpCapabilities } from '../lib/v2-rtp-capabilities';

const reader = (caps: Record<string, any>) => ({
  getCapabilities: (kind: 'audio' | 'video') => caps[kind],
});

test('maps sender/receiver capabilities per kind and direction like native #903', () => {
  const audio = {
    codecs: [
      {
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
        sdpFmtpLine: 'minptime=10;useinbandfec=1',
      },
      { mimeType: 'audio/PCMU', clockRate: 8000, channels: 1 },
      { mimeType: 42 },
    ],
    headerExtensions: [{ uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' }, {}],
  };
  const video = { codecs: [{ mimeType: 'video/VP8', clockRate: 90000 }], headerExtensions: [] };
  const result = v2RtpCapabilities(reader({ audio, video }), reader({ audio }));
  expect(result).toEqual({
    audio_send: {
      codecs: [
        {
          mime_type: 'audio/opus',
          clock_rate: 48000,
          channels: 2,
          sdp_fmtp_line: 'minptime=10;useinbandfec=1',
        },
        { mime_type: 'audio/PCMU', clock_rate: 8000, channels: 1 },
      ],
      header_extensions: ['urn:ietf:params:rtp-hdrext:sdes:mid'],
    },
    audio_receive: expect.objectContaining({
      header_extensions: ['urn:ietf:params:rtp-hdrext:sdes:mid'],
    }),
    video_send: { codecs: [{ mime_type: 'video/VP8', clock_rate: 90000 }], header_extensions: [] },
  });
});

test('a throwing or empty platform yields nothing', () => {
  const throwing = {
    getCapabilities: () => {
      throw new Error('closed');
    },
  };
  expect(v2RtpCapabilities(throwing, throwing)).toBeUndefined();
  expect(v2RtpCapabilities(reader({}), reader({}))).toBeUndefined();
});
