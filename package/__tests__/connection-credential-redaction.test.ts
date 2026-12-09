let mockSocket: {
  onOpen: jest.Mock;
  onError: jest.Mock;
  onClose: jest.Mock;
  onMessage: jest.Mock;
  connect: jest.Mock;
  send: jest.Mock;
  close: jest.Mock;
  removeOnOpenListener: jest.Mock;
  removeOnErrorListener: jest.Mock;
  removeOnCloseListener: jest.Mock;
  removeOnMessageListener: jest.Mock;
};

let openCallbacks: Array<() => void>;
let messageCallbacks: Array<(message: string) => void>;

jest.mock('../lib/signaling-socket', () => ({
  createSignalingSocket: jest.fn(() => mockSocket),
}));

import log from 'loglevel';

const REDACTED = '[REDACTED]';
const REDACTION_TARGET = 'sample-redaction-target-0001!';
const LOGIN_TOKEN = 'login-token-abc123def456';
const ICE_SAMPLE = 'asbdclpr0sample000ice';
const ICE_UFRAG = '8hhietopsecretufrag';
const NUMERIC_SAMPLE = '987654321';
const BARE_SAMPLE = 'secret';
const SDP = [
  'v=0',
  'o=- 1753331097 1753331099 IN IP4 185.246.41.194',
  `a=ice-ufrag:${ICE_UFRAG}`,
  `a=ice-pwd:${ICE_SAMPLE}`,
  'a=candidate:1 1 UDP 2130706431 185.246.41.194 16952 typ host',
].join('\r\n');

describe('Connection credential redaction', () => {
  const { Connection, redactSensitiveFields } =
    require('../lib/connection.ts') as typeof import('../lib/connection');
  let connection: InstanceType<typeof Connection>;
  let debugSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    openCallbacks = [];
    messageCallbacks = [];
    mockSocket = {
      onOpen: jest.fn((callback: () => void) => {
        openCallbacks.push(callback);
      }),
      onError: jest.fn(),
      onClose: jest.fn(),
      onMessage: jest.fn((callback: (message: string) => void) => {
        messageCallbacks.push(callback);
      }),
      connect: jest.fn(() => Promise.resolve()),
      send: jest.fn(),
      close: jest.fn(),
      removeOnOpenListener: jest.fn(),
      removeOnErrorListener: jest.fn(),
      removeOnCloseListener: jest.fn(),
      removeOnMessageListener: jest.fn(),
    };
    connection = new Connection();
    debugSpy = jest.spyOn(log, 'debug');
    errorSpy = jest.spyOn(log, 'error');
    debugSpy.mockClear();
    errorSpy.mockClear();
  });

  const openSocket = () => {
    openCallbacks.forEach((callback) => callback());
  };

  const receive = (message: unknown) => {
    const payload = JSON.stringify(message);
    messageCallbacks.forEach((callback) => callback(payload));
  };

  const loggedText = () =>
    [...debugSpy.mock.calls, ...errorSpy.mock.calls]
      .map((callArgs) =>
        callArgs
          .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg ?? null)))
          .join(' ')
      )
      .join('\n');

  it('redacts the password from the outbound login payload debug log', () => {
    openSocket();

    connection.send({
      method: 'login',
      params: { login: 'user@example.com', passwd: REDACTION_TARGET },
    });

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
    // Behavior is unchanged: the gateway still receives the real payload.
    expect(mockSocket.send).toHaveBeenCalledWith(
      JSON.stringify({
        method: 'login',
        params: { login: 'user@example.com', passwd: REDACTION_TARGET },
      })
    );
  });

  it('redacts the token from the outbound token-login payload debug log', () => {
    openSocket();

    connection.send({ method: 'login', params: { login_token: LOGIN_TOKEN } });

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(LOGIN_TOKEN);
  });

  it('redacts ICE credentials from the inbound SDP debug log', () => {
    openSocket();
    const sdp = [
      'v=0',
      'o=- 1753331097 1753331099 IN IP4 185.246.41.194',
      `a=ice-ufrag:${ICE_UFRAG}`,
      `a=ice-pwd:${ICE_SAMPLE}`,
      'a=candidate:1 1 UDP 2130706431 185.246.41.194 16952 typ host',
    ].join('\r\n');
    const socketMessage = jest.fn();
    connection.addListener('telnyx.socket.message', socketMessage);

    receive({ id: 'resp-1', result: { sdp } });

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(ICE_SAMPLE);
    expect(text).not.toContain(ICE_UFRAG);
    // Downstream consumers still receive the real, unredacted message.
    expect(socketMessage).toHaveBeenCalledTimes(1);
    expect(socketMessage.mock.calls[0][0].result.sdp).toBe(sdp);
  });

  // Codex P2 4775069424: trickle ICE candidates carry the username fragment
  // as a space-delimited `ufrag <value>` attribute rather than
  // `a=ice-ufrag:<value>` (the trickle-candidate tests use this format), so
  // the string scrubber must mask the attribute too — otherwise a candidate
  // event reaches the debug logs with a live ICE username fragment.
  it('redacts the ufrag attribute from trickle candidate strings', () => {
    const hostCandidate =
      'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host generation 0 ufrag 8hhietopsecretufrag network-id 3';
    const srflxCandidate =
      'candidate:2 1 UDP 1686052607 203.0.113.1 54000 typ srflx raddr 10.0.0.1 rport 54000 generation 0 ufrag xyz';

    const redacted = redactSensitiveFields({
      method: 'telnyx_rtc.candidate',
      params: { candidate: hostCandidate, sdpMid: '0', sdpMLineIndex: 0 },
      otherCandidates: [srflxCandidate],
    }) as { params: { candidate: string }; otherCandidates: string[] };

    expect(redacted.params.candidate).toContain(`ufrag ${REDACTED}`);
    expect(redacted.params.candidate).not.toContain('8hhietopsecretufrag');
    // The non-credential candidate fields survive.
    expect(redacted.params.candidate).toContain(
      'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host generation 0'
    );
    expect(redacted.otherCandidates[0]).toContain(`ufrag ${REDACTED}`);
    expect(redacted.otherCandidates[0]).not.toContain('xyz');
  });

  it('leaves the SDP ice-ufrag form untouched by the candidate rule', () => {
    const mixed = `a=ice-ufrag:${ICE_UFRAG}\r\na=candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host ufrag xyz`;
    const redacted = redactSensitiveFields(mixed) as string;

    // The SDP form is redacted by the SDP rule, preserving its shape.
    expect(redacted).toContain(`a=ice-ufrag:${REDACTED}`);
    // The candidate attribute on the candidate line is masked by the new rule.
    expect(redacted).toContain(`ufrag ${REDACTED}`);
    expect(redacted).not.toContain(ICE_UFRAG);
    expect(redacted).not.toContain('xyz');
  });

  it('redacts the ufrag attribute from an inbound trickle candidate event', () => {
    openSocket();

    receive({
      id: 'evt-1',
      method: 'telnyx_rtc.candidate',
      params: {
        callID: 'candidate-call-1',
        candidate:
          'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host generation 0 ufrag 8hhietopsecretufrag',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });

    const text = loggedText();
    expect(text).toContain(`ufrag ${REDACTED}`);
    expect(text).not.toContain('8hhietopsecretufrag');
  });

  // Codex P2 (2026-12-02, post-41e9116 review): the reporter copies the ICE
  // username fragment out of a local candidate into `data.usernameFragment`
  // and sends that object through Connection.send. The candidate string is
  // scrubbed by the candidate rule, but a bare `usernameFragment` field is a
  // structured key, so the structured redaction must mask it like its sibling
  // ICE-credential keys.
  it('redacts the usernameFragment structured field', () => {
    const redacted = redactSensitiveFields({
      candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host ufrag xyz',
      usernameFragment: ICE_UFRAG,
    }) as { candidate: string; usernameFragment: string };

    expect(redacted.usernameFragment).toBe(REDACTED);
    expect(JSON.stringify(redacted)).not.toContain(ICE_UFRAG);
    // The candidate string attribute is masked by the string scrubber.
    expect(redacted.candidate).toContain(`ufrag ${REDACTED}`);
  });

  it('redacts the usernameFragment from the outbound gateway debug log', () => {
    openSocket();

    connection.send({
      method: 'telnyx_debug',
      params: {
        debugStatsId: 'report-1',
        data: {
          candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host ufrag xyz',
          usernameFragment: ICE_UFRAG,
        },
      },
    });

    const text = loggedText();
    expect(text).toContain('Sending message to gateway');
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(ICE_UFRAG);
    expect(text).not.toContain('xyz');
    // Behavior is unchanged: the gateway still receives the real payload.
    expect(mockSocket.send).toHaveBeenCalledWith(
      JSON.stringify({
        method: 'telnyx_debug',
        params: {
          debugStatsId: 'report-1',
          data: {
            candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host ufrag xyz',
            usernameFragment: ICE_UFRAG,
          },
        },
      })
    );
  });

  it('redacts credential keys regardless of case in raw frames', () => {
    // The structured-object path normalizes keys with toLowerCase(), so the
    // raw fallback must match case-insensitively too: a truncated frame whose
    // credential key uses different casing (e.g. "PASSWD") would otherwise
    // reach the parse-failure log line unredacted.
    const truncatedUppercase = `{"params":{"PASSWD":"${REDACTION_TARGET}`; // frame cut mid-value
    const closedMixedCase = `{"params":{"Ice-Pwd":"${ICE_SAMPLE}","id":"x"}`; // well-formed value

    const redactedTruncated = redactSensitiveFields(truncatedUppercase);
    const redactedClosed = redactSensitiveFields(closedMixedCase);

    expect(redactedTruncated).not.toContain(REDACTION_TARGET);
    expect(redactedTruncated).toContain(`"PASSWD":"${REDACTED}`);
    // The key text is preserved verbatim; only the value is masked.
    expect(redactedClosed).not.toContain(ICE_SAMPLE);
    expect(redactedClosed).toContain(`"Ice-Pwd":"${REDACTED}"`);
    // The non-credential remainder survives in the closed case.
    expect(redactedClosed).toContain('"id":"x"');

    // End-to-end: the differently-cased truncated frame reaches the
    // parse-failure log line through safeParseMessage and must arrive
    // redacted, exactly like the lowercase-key frames above.
    openSocket();
    messageCallbacks.forEach((callback) => callback(truncatedUppercase));
    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
  });

  it('redacts credentials from a raw message that fails to parse', () => {
    openSocket();
    // A frame truncated before the closing quotes is not valid JSON: JSON.parse
    // fails and the raw string itself reaches the error log. The redaction must
    // scrub the unterminated credential value (regex closes at end of string).
    const rawFrame = `{"method":"login","params":{"passwd":"${REDACTION_TARGET}`;

    messageCallbacks.forEach((callback) => callback(rawFrame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
  });

  it('does not pass the raw parser error to the parse-failure log', () => {
    // The SyntaxError's own message can embed a slice of the original input
    // (V8 formats it as `Unexpected token 'u', "..." is not valid JSON`), so
    // passing the error object itself would leak the credential tail even
    // though the frame argument is redacted. Only safe error metadata (the
    // error name) may reach the logger.
    openSocket();
    const malformed = `{"passwd":"${REDACTION_TARGET}","x":undefined}`;

    messageCallbacks.forEach((callback) => callback(malformed));

    const errorCall = errorSpy.mock.calls.find(
      ([firstArg]) => firstArg === 'Failed to parse message:'
    );
    expect(errorCall).toBeDefined();
    const call = errorCall!;
    // The frame argument is the redacted string, not the raw frame.
    expect(call[1]).toContain(REDACTED);
    expect(call[1]).not.toContain(REDACTION_TARGET);
    // V8's parser error embeds a slice of the original input ending inside
    // the credential value — the tail must not survive in the logged error.
    expect(String(call[2])).not.toContain(REDACTION_TARGET.slice(-5));
    expect(String(call[2])).not.toContain(REDACTION_TARGET);
    expect(call[2]).toBe('SyntaxError');
  });

  it('redacts unterminated credential values that appear before other content', () => {
    const rawString = `{"params":{"passwd":"${REDACTION_TARGET}`; // truncated frame
    const closedString = `{"params":{"passwd":"${REDACTION_TARGET}","id":"x"}`; // well-formed value

    const redactedRaw = redactSensitiveFields(rawString);
    const redactedClosed = redactSensitiveFields(closedString);

    expect(redactedRaw).not.toContain(REDACTION_TARGET);
    expect(redactedRaw).toContain(`"passwd":"${REDACTED}`);
    expect(redactedClosed).not.toContain(REDACTION_TARGET);
    expect(redactedClosed).toContain(`"passwd":"${REDACTED}"`);
    // The non-credential remainder survives in the closed case.
    expect(redactedClosed).toContain('"id":"x"');
  });

  it('redacts numeric credential literals from a raw message that fails to parse', () => {
    // A numeric SIP password is a legal runtime value despite the TypeScript
    // annotation: the structured-object path masks a sensitive key whatever
    // the value type, but only when the frame parses. A frame truncated
    // mid-value never parses, so its raw text reaches the error log and the
    // raw matcher must redact the bare number too — through the next
    // delimiter or end of string.
    const truncated = `{"params":{"passwd":${NUMERIC_SAMPLE},"x":`; // cut mid-object
    const closed = `{"params":{"passwd":${NUMERIC_SAMPLE},"x":null}`; // numeric value, closed frame

    const redactedTruncated = redactSensitiveFields(truncated);
    const redactedClosed = redactSensitiveFields(closed);

    expect(redactedTruncated).not.toContain(NUMERIC_SAMPLE);
    expect(redactedTruncated).toContain(`"passwd":${REDACTED}`);
    expect(redactedClosed).not.toContain(NUMERIC_SAMPLE);
    expect(redactedClosed).toContain(`"passwd":${REDACTED}`);
    // The non-credential remainder survives in the closed case.
    expect(redactedClosed).toContain('"x":null');
  });

  it('redacts numeric and boolean credential literals end-to-end', () => {
    openSocket();
    // End-to-end: the truncated numeric frame reaches the parse-failure log
    // line; a closed boolean literal masks the same way through the raw
    // matcher (the structured path already masks any value type by key).
    const rawFrame = `{"method":"login","params":{"passwd":${NUMERIC_SAMPLE},"x":`;
    messageCallbacks.forEach((callback) => callback(rawFrame));
    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(NUMERIC_SAMPLE);
    expect(redactSensitiveFields('{"passwd":true,"id":1}')).toBe(`{"passwd":${REDACTED},"id":1}`);
  });

  it('redacts credential values that contain JSON-escaped quotes', () => {
    // A credential value may legally contain a JSON-escaped quote (\" in the
    // raw frame). The old value pattern ([^"]*) terminated the match at that
    // quote and leaked the suffix after it; the value group must consume the
    // escape sequence as a unit.
    const truncated = '{"params":{"passwd":"abc\\"def'; // frame cut mid-value
    const closed = '{"params":{"passwd":"abc\\"def","id":"x"}'; // closed value
    const escapedBackslashClosed = '{"passwd":"a\\\\"}'; // value ends with `\\`, then closes

    const redactedTruncated = redactSensitiveFields(truncated);
    const redactedClosed = redactSensitiveFields(closed);
    const redactedEscapedBackslash = redactSensitiveFields(escapedBackslashClosed);

    expect(redactedTruncated).not.toContain('def');
    expect(redactedTruncated).toContain(`"passwd":"${REDACTED}`);
    expect(redactedClosed).not.toContain('def');
    expect(redactedClosed).not.toContain('abc');
    expect(redactedClosed).toContain(`"passwd":"${REDACTED}"`);
    // The rest of the frame survives.
    expect(redactedClosed).toContain('"id":"x"');
    expect(redactedEscapedBackslash).not.toContain('a\\');
    expect(redactedEscapedBackslash).toBe(`{"passwd":"${REDACTED}"}`);
  });

  it('redacts credentials whose key is JSON-escaped in raw frames', () => {
    // A raw frame may carry a sensitive key written with legal JSON escapes
    // (`pass\u0077d` decodes to `passwd`). When the rest of the frame is
    // malformed, JSON.parse fails and the raw text reaches the parse-failure
    // log line; the plain matcher only knows literal names, so the escaped
    // spelling must be decoded before the raw-frame fallback redacts.
    const truncated = `{"params":{"pass\\u0077d":"${REDACTION_TARGET}`; // frame cut mid-value
    const closed = `{"params":{"pass\\u0077d":"${REDACTION_TARGET}","id":"x"}`; // closed value
    const uppercaseEscaped = `{"params":{"PASS\\u0057D":"${ICE_SAMPLE}","id":"x"}`; // decodes to PASSWD
    const benignEscapedKey = `{"params":{"a":"${REDACTION_TARGET}","x\\u0079":"plain","id":"y"}`; // escapes a NON-sensitive key
    const invalidEscape = `{"params":{"pass\\x77d":"${REDACTION_TARGET}","id":"x"}`; // \x is not a JSON escape

    const redactedTruncated = redactSensitiveFields(truncated);
    const redactedClosed = redactSensitiveFields(closed);
    const redactedUppercase = redactSensitiveFields(uppercaseEscaped);
    const redactedBenign = redactSensitiveFields(benignEscapedKey);
    const redactedInvalid = redactSensitiveFields(invalidEscape);

    // Truncated: the value still redacts through end of string...
    expect(redactedTruncated).not.toContain(REDACTION_TARGET);
    expect(redactedTruncated).toContain(`"pass\\u0077d":"${REDACTED}`);
    // ...and closed frames mask only the credential value, key text verbatim.
    expect(redactedClosed).not.toContain(REDACTION_TARGET);
    expect(redactedClosed).toContain(`"pass\\u0077d":"${REDACTED}"`);
    expect(redactedClosed).toContain('"id":"x"');
    // Case-insensitive like the plain matcher: the decoded name PASSWD is
    // the same sensitive field.
    expect(redactedUppercase).not.toContain(ICE_SAMPLE);
    expect(redactedUppercase).toContain(`"PASS\\u0057D":"${REDACTED}"`);
    // A decoded NON-sensitive key keeps its value; only sensitive names
    // redact.
    expect(redactedBenign).toContain('"x\\u0079":"plain"');
    expect(redactedBenign).toContain(`"a":"${REDACTION_TARGET}"`);
    expect(redactedBenign).toContain('"id":"y"');
    // An invalid escape decodes to nothing: the text passes through
    // unmodified (fail-closed, never corrupted).
    expect(redactedInvalid).toBe(invalidEscape);
  });

  it('redacts escaped credential keys from the parse-failure log', () => {
    openSocket();
    // The frame is truncated (malformed) so JSON.parse fails and the raw
    // text — carrying the escaped credential key — reaches the error log
    // through safeParseMessage, exactly like the literal-key frames above.
    const rawFrame = `{"method":"login","params":{"pass\\u0077d":"${REDACTION_TARGET}`;

    messageCallbacks.forEach((callback) => callback(rawFrame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
  });

  it('redacts primitives behind escaped credential keys in raw frames', () => {
    // The escaped-key fallback required the value to open with a quote and
    // the plain primitive matcher only knows literal key spellings, so a
    // malformed frame pairing a JSON-escaped sensitive key with a primitive
    // value (`{"pass\u0077d":987654321,"x":`) leaked the numeric credential
    // to the parse-failure log. The escaped-key primitive pass decodes the
    // key and redacts the same well-formed primitive run as the plain
    // matcher.
    const truncated = `{"params":{"pass\\u0077d":${NUMERIC_SAMPLE},"x":`; // cut mid-object
    const closed = `{"params":{"pass\\u0077d":${NUMERIC_SAMPLE},"x":null}`; // closed frame
    const keyword = `{"login_tok\\u0065n":false,"id":1}`; // decodes to login_token
    const uppercase = `{"PASS\\u0057D":${NUMERIC_SAMPLE},"id":2}`; // decodes to PASSWD
    const benign = `{"pass\\u0077or\\u0064":${NUMERIC_SAMPLE},"id":3}`; // decodes to password (NOT sensitive)
    const invalidEscape = `{"pass\\x77d":${NUMERIC_SAMPLE},"id":4}`; // \x is not a JSON escape

    const redactedTruncated = redactSensitiveFields(truncated);
    const redactedClosed = redactSensitiveFields(closed);
    const redactedKeyword = redactSensitiveFields(keyword);
    const redactedUppercase = redactSensitiveFields(uppercase);
    const redactedBenign = redactSensitiveFields(benign);
    const redactedInvalid = redactSensitiveFields(invalidEscape);

    // Truncated: the primitive redacts, the remainder of the frame survives.
    expect(redactedTruncated).toBe(`{"params":{"pass\\u0077d":${REDACTED},"x":`);
    // Closed: same masking, non-credential remainder intact.
    expect(redactedClosed).toBe(`{"params":{"pass\\u0077d":${REDACTED},"x":null}`);
    // Keyword literals mask the same way.
    expect(redactedKeyword).toBe(`{"login_tok\\u0065n":${REDACTED},"id":1}`);
    // Case-insensitive like the plain matchers: PASSWD is the same sensitive
    // name.
    expect(redactedUppercase).toBe(`{"PASS\\u0057D":${REDACTED},"id":2}`);
    // A decoded NON-sensitive name keeps its primitive value untouched.
    expect(redactedBenign).toBe(benign);
    // An invalid escape decodes to nothing: pass through unmodified
    // (fail-closed, never corrupted).
    expect(redactedInvalid).toBe(invalidEscape);
  });

  it('redacts object- and array-valued credentials in raw frames', () => {
    // The structured-object path masks a sensitive key whatever the value
    // type, but the raw bare fallback deliberately excluded object/array
    // openers so a truncated container never broke its own structure — so a
    // malformed frame pairing a sensitive key with a container
    // (`{"passwd":{"value":"hunter2"` or `{"login_token":["secret"`) left
    // the enclosed credential text in the parse-failure and received-message
    // logs. The container pass consumes the whole container value — through
    // the matching close delimiter, or end of string when it never closes.
    const objectTruncated = `{"passwd":{"value":"${REDACTION_TARGET}`; // frame cut mid-container
    const arrayTruncated = `{"login_token":["${LOGIN_TOKEN}"`; // frame cut mid-container
    const objectClosed = `{"passwd":{"value":"${REDACTION_TARGET}"},"id":"x"}`; // container closes, rest intact
    const arrayClosed = `{"login_token":["${LOGIN_TOKEN}"],"id":"x"}`;

    const redactedObjectTruncated = redactSensitiveFields(objectTruncated);
    const redactedArrayTruncated = redactSensitiveFields(arrayTruncated);
    const redactedObjectClosed = redactSensitiveFields(objectClosed);
    const redactedArrayClosed = redactSensitiveFields(arrayClosed);

    expect(redactedObjectTruncated).not.toContain(REDACTION_TARGET);
    expect(redactedObjectTruncated).toBe(`{"passwd":${REDACTED}`);
    expect(redactedArrayTruncated).not.toContain(LOGIN_TOKEN);
    expect(redactedArrayTruncated).toBe(`{"login_token":${REDACTED}`);
    expect(redactedObjectClosed).not.toContain(REDACTION_TARGET);
    expect(redactedObjectClosed).toBe(`{"passwd":${REDACTED},"id":"x"}`);
    expect(redactedArrayClosed).not.toContain(LOGIN_TOKEN);
    expect(redactedArrayClosed).toBe(`{"login_token":${REDACTED},"id":"x"}`);
  });

  it('redacts nested container credentials while preserving the remainder', () => {
    // A container may nest further containers (and strings with escapes)
    // before it closes: the scan follows nesting depth, so only the whole
    // container behind the sensitive key is consumed and the
    // non-credential remainder of the frame survives.
    const nested = `{"passwd":{"inner":{"deep":"${REDACTION_TARGET}"}},"id":"x"}`;
    const mixedArray = `{"passwd":["a",{"inner":"${REDACTION_TARGET}"}],"id":"x"}`;
    const neighbor = `{"id":"x","passwd":{"a":1},"z":2}`;

    expect(redactSensitiveFields(nested)).toBe(`{"passwd":${REDACTED},"id":"x"}`);
    expect(redactSensitiveFields(mixedArray)).toBe(`{"passwd":${REDACTED},"id":"x"}`);
    expect(redactSensitiveFields(neighbor)).toBe(`{"id":"x","passwd":${REDACTED},"z":2}`);
  });

  it('redacts container-valued credentials whose key is JSON-escaped', () => {
    // The container pass covers escaped key spellings too: the key token is
    // decoded like the escaped-key pass above, so `pass\u0077d` + an
    // object value redacts the same way the literal spelling does.
    const truncated = `{"params":{"pass\\u0077d":{"value":"${REDACTION_TARGET}`;
    const closed = `{"pass\\u0077d":{"value":"${REDACTION_TARGET}"},"id":"x"}`;

    const redactedTruncated = redactSensitiveFields(truncated);
    const redactedClosed = redactSensitiveFields(closed);

    expect(redactedTruncated).not.toContain(REDACTION_TARGET);
    expect(redactedTruncated).toBe(`{"params":{"pass\\u0077d":${REDACTED}`);
    expect(redactedClosed).not.toContain(REDACTION_TARGET);
    expect(redactedClosed).toBe(`{"pass\\u0077d":${REDACTED},"id":"x"}`);
  });

  it('leaves containers behind non-sensitive keys untouched', () => {
    // Only keys decoding to a sensitive name consume their container;
    // anything else keeps its raw text (fail-closed, never corrupted).
    const frame = `{"msg":{"value":"${REDACTION_TARGET}"}}`;
    expect(redactSensitiveFields(frame)).toBe(frame);
  });

  it('redacts container-valued credentials from the parse-failure log', () => {
    openSocket();
    // The frame is truncated (malformed) so JSON.parse fails and the raw
    // text — carrying the object-valued credential — reaches the error log
    // through safeParseMessage, exactly like the primitive-valued frames.
    const rawFrame = `{"method":"login","params":{"passwd":{"value":"${REDACTION_TARGET}`;

    messageCallbacks.forEach((callback) => callback(rawFrame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
  });

  it('consumes malformed primitive credentials in full through the next delimiter', () => {
    // A primitive credential with a non-JSON suffix used to stop redaction
    // at the well-formed primitive prefix: a frame like
    // `{"pass\\u0077d":123abc,"x":` masked only `123`, leaving `abc` in the
    // parse-failure log, and keyword prefixes behaved the same
    // (`falseSecret` left `Secret`). The primitive pass now consumes the
    // full token through the next structural delimiter or end of string,
    // for both literal and JSON-escaped sensitive keys.
    const escapedSuffix = `{"params":{"pass\\u0077d":123abc,"x":`;
    const keywordSuffix = `{"params":{"passwd":falseSecret,"x":`;
    const plainNumericSuffix = `{"params":{"passwd":123abc}}`;
    const truncatedKeyword = `{"params":{"passwd":tru`; // cut mid-keyword
    const wellFormedNeighbor = `{"params":{"passwd":123,"id":"keep-me"}}`;

    const redactedEscaped = redactSensitiveFields(escapedSuffix);
    const redactedKeyword = redactSensitiveFields(keywordSuffix);
    const redactedPlain = redactSensitiveFields(plainNumericSuffix);
    const redactedTruncatedKeyword = redactSensitiveFields(truncatedKeyword);
    const redactedWellFormed = redactSensitiveFields(wellFormedNeighbor);

    // Escaped key + malformed numeric credential: the whole token goes.
    expect(redactedEscaped).toBe(`{"params":{"pass\\u0077d":${REDACTED},"x":`);
    // Keyword prefix (`falseSecret`) no longer leaves its suffix.
    expect(redactedKeyword).toBe(`{"params":{"passwd":${REDACTED},"x":`);
    // Literal key with a malformed numeric suffix redacts in full.
    expect(redactedPlain).toBe(`{"params":{"passwd":${REDACTED}}}`);
    // A keyword cut mid-spelling is consumed too (fail-safe over-redaction).
    expect(redactedTruncatedKeyword).toBe(`{"params":{"passwd":${REDACTED}`);
    // Well-formed primitives still stop at the structural delimiter.
    expect(redactedWellFormed).toBe(`{"params":{"passwd":${REDACTED},"id":"keep-me"}}`);
  });

  it('keeps malformed primitive credential suffixes out of the parse-failure log', () => {
    openSocket();
    // The frame is malformed (123abc is not a JSON value) so JSON.parse
    // fails and the raw text — escaped sensitive key + malformed primitive
    // credential — reaches the error log through safeParseMessage. The
    // suffix used to survive redaction next to the masked prefix.
    const rawFrame = `{"method":"login","params":{"pass\\u0077d":123abc,"x":`;

    messageCallbacks.forEach((callback) => callback(rawFrame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain('123abc');
    expect(text).not.toContain('abc');
  });

  it('redacts escaped-key primitive credentials from the parse-failure log', () => {
    openSocket();
    // Truncated frame: JSON.parse fails, so the raw text — escaped sensitive
    // key + bare numeric credential — reaches the error log through
    // safeParseMessage, exactly like the literal-key primitive frames.
    const rawFrame = `{"method":"login","params":{"pass\\u0077d":${NUMERIC_SAMPLE},"x":`;

    messageCallbacks.forEach((callback) => callback(rawFrame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(NUMERIC_SAMPLE);
  });

  it('redacts bare credentials that do not begin like a primitive', () => {
    // A bare credential value whose first character is outside the primitive
    // set (`secret` does not begin with a digit, `-`, or the t/f/n that
    // start true/false/null) used to slip the bare-value pass: the malformed
    // frame never parses, so the raw text — carrying the credential —
    // reached the parse-failure log. The pass now consumes any non-quoted,
    // non-structural value through the next structural delimiter or end of
    // string, for both literal and JSON-escaped sensitive keys.
    const truncated = `{"params":{"passwd":${BARE_SAMPLE},"x":`;
    const closed = `{"params":{"passwd":${BARE_SAMPLE},"id":"keep-me"}}`;
    const escapedKey = `{"params":{"pass\\u0077d":${BARE_SAMPLE},"x":`;
    const quotedValue = `{"params":{"passwd":"${REDACTION_TARGET}","id":"x"}}`;
    const objectValue = `{"params":{"passwd":{"a":1,"x":`;
    const arrayValue = `{"params":{"passwd":[1,2],"id":2}}`;

    const redactedTruncated = redactSensitiveFields(truncated);
    const redactedClosed = redactSensitiveFields(closed);
    const redactedEscaped = redactSensitiveFields(escapedKey);
    const redactedQuoted = redactSensitiveFields(quotedValue);
    const redactedObject = redactSensitiveFields(objectValue);
    const redactedArray = redactSensitiveFields(arrayValue);

    // Bare tokens are consumed in full; the frame remainder survives.
    expect(redactedTruncated).toBe(`{"params":{"passwd":${REDACTED},"x":`);
    expect(redactedClosed).toBe(`{"params":{"passwd":${REDACTED},"id":"keep-me"}}`);
    // The escaped-key sibling masks the same way.
    expect(redactedEscaped).toBe(`{"params":{"pass\\u0077d":${REDACTED},"x":`);
    // Quoted values stay on the quoted pass (already redacted there).
    expect(redactedQuoted).toBe(`{"params":{"passwd":"${REDACTED}","id":"x"}}`);
    // Object and array values behind a sensitive key are consumed in full
    // by the container pass: the structured path masks them whatever the
    // value type, so the raw fallback must fail closed the same way (the
    // closed array consumes only through its matching close delimiter and
    // the frame remainder survives).
    expect(redactedObject).toBe(`{\"params\":{\"passwd\":${REDACTED}`);
    expect(redactedArray).toBe(`{\"params\":{\"passwd\":${REDACTED},\"id\":2}}`);
  });

  it('keeps bare non-primitive credentials out of the parse-failure log', () => {
    openSocket();
    // The frame is malformed (`secret` is not a JSON token) so JSON.parse
    // fails and the raw text — bare sensitive key + non-primitive bare
    // credential — reaches the error log through safeParseMessage.
    const rawFrame = `{"method":"login","params":{"passwd":${BARE_SAMPLE},"x":`;

    messageCallbacks.forEach((callback) => callback(rawFrame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(BARE_SAMPLE);
  });

  it('does not mutate the original outbound payload when redacting', () => {
    openSocket();
    const payload = {
      method: 'login',
      params: { login: 'user@example.com', passwd: REDACTION_TARGET },
    };

    connection.send(payload);

    expect(payload.params.passwd).toBe(REDACTION_TARGET);
    const loggedArg = debugSpy.mock.calls
      .flat()
      .find((arg) => typeof arg === 'object' && arg !== null) as Record<string, any>;
    expect(loggedArg.params.passwd).toBe(REDACTED);
  });

  // Post-handoff re-review #3: the redactor used to bypass non-plain objects.
  // A JSON-serializable class instance reaching Connection.send kept its
  // enumerable fields (params.passwd, login_token) in the log copy.
  it('redacts credentials when a JSON-serializable class instance is sent', () => {
    openSocket();

    class OutboundPayload {
      method: string;
      params: Record<string, unknown>;
      constructor(method: string, params: Record<string, unknown>) {
        this.method = method;
        this.params = params;
      }
    }

    connection.send(new OutboundPayload('login', { passwd: REDACTION_TARGET }));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
    // Behavior is unchanged: the gateway still receives the real payload.
    expect(mockSocket.send).toHaveBeenCalledWith(
      JSON.stringify({ method: 'login', params: { passwd: REDACTION_TARGET } })
    );
  });

  // Same non-plain-object gap for the RTCSessionDescription shape: an
  // instance holds the SDP in enumerable own fields (react-native-webrtc keeps
  // _sdp/_type own data properties behind prototype getters), so the walk must
  // reach those fields and scrub the SDP text.
  it('walks enumerable fields of non-plain objects like RTCSessionDescription instances', () => {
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
    const redacted = redactSensitiveFields(session) as Record<string, unknown>;
    const rendered = JSON.stringify(redacted);
    expect(rendered).not.toContain(ICE_SAMPLE);
    expect(rendered).not.toContain(ICE_UFRAG);
    // Original instance untouched.
    expect(session.sdp).toContain(ICE_SAMPLE);
  });

  // Post-handoff re-review (cycle 6): an own enumerable toJSON hook — e.g. an
  // arrow-function class field — is copied through the walk unchanged because
  // functions fall through, so JSON.stringify on the redacted copy re-execs
  // the hook and emits the original secret.
  it('strips a toJSON serialization hook from the redacted copy', () => {
    class OutboundPayload {
      method: string;
      params: Record<string, unknown>;
      // Class fields are own enumerable properties; this hook closes over the
      // original instance, so the JSON transport would re-expose params.passwd.
      toJSON = () => ({ method: this.method, params: this.params });
      constructor(method: string, params: Record<string, unknown>) {
        this.method = method;
        this.params = params;
      }
    }

    const payload = new OutboundPayload('login', { passwd: REDACTION_TARGET });
    const redacted = redactSensitiveFields(payload) as Record<string, unknown>;

    // The hook is omitted from the copy: the remaining enumerable fields are
    // already redacted, so stringify emits only safe data.
    expect(redacted.toJSON).toBeUndefined();
    const rendered = JSON.stringify(redacted);
    expect(rendered).not.toContain(REDACTION_TARGET);
    expect(rendered).toContain(REDACTED);
    // The original instance keeps its hook and still serializes verbatim.
    expect(JSON.stringify(payload)).toContain(REDACTION_TARGET);
    expect(payload.toJSON()).toEqual({ method: 'login', params: { passwd: REDACTION_TARGET } });
  });

  // Fail-closed companion case: a hook that is the only enumerable own field
  // leaves nothing serializable on the copy at all.
  it('omits a toJSON hook that is the only enumerable field, leaving no secret', () => {
    class HookOnlyPayload {
      toJSON = () => ({ passwd: REDACTION_TARGET });
    }

    const payload = new HookOnlyPayload();
    const redacted = redactSensitiveFields(payload);

    expect(JSON.stringify(redacted)).toBe('{}');
    // The original hook still serializes the real secret — untouched.
    expect(JSON.stringify(payload)).toContain(REDACTION_TARGET);
  });

  // Post-handoff re-review (cycle 7): a class whose credential lives in a
  // non-enumerable (or private) field and whose toJSON hook is a prototype
  // method has NO enumerable own fields at all, so the walk previously
  // returned the original instance and JSON.stringify ran the inherited
  // hook, emitting the unredacted secret.
  it('replaces a zero-field instance with an inherited toJSON hook by a safe empty copy', () => {
    class PrivateFieldPayload {
      // Prototype method: an own property of the prototype — invisible to
      // Object.keys(instance) but resolved and run by JSON.stringify.
      toJSON() {
        return { passwd: (this as { secret?: string }).secret ?? null };
      }
    }

    const payload = new PrivateFieldPayload() as {
      secret?: string;
      toJSON: () => { passwd: string | null };
    };
    // The credential is stored non-enumerably: Object.keys is empty and the
    // walk never sees it, but the inherited hook serializes it.
    Object.defineProperty(payload, 'secret', {
      value: REDACTION_TARGET,
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const redacted = redactSensitiveFields(payload);

    // The instance is never returned as-is: stringify of the redacted copy
    // cannot reach the hook, so nothing secret is emitted.
    expect(JSON.stringify(redacted)).toBe('{}');
    // The original hook still serializes the real secret — untouched.
    expect(JSON.stringify(payload)).toContain(REDACTION_TARGET);
  });

  it('does not run an inherited hook when a zero-field instance is nested in a redacted copy', () => {
    class NestedHookPayload {
      toJSON() {
        return { passwd: (this as { secret?: string }).secret ?? null };
      }
    }

    const payload = new NestedHookPayload() as {
      secret?: string;
      toJSON: () => { passwd: string | null };
    };
    Object.defineProperty(payload, 'secret', {
      value: REDACTION_TARGET,
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const redacted = redactSensitiveFields({ payload }) as { payload: unknown };

    // The copy holds the empty stand-in, not the original instance, so
    // JSON.stringify on the copy never executes the hook.
    expect(JSON.stringify(redacted)).toBe('{"payload":{}}');
    expect(JSON.stringify(redacted)).not.toContain(REDACTION_TARGET);
    // The original nested instance still serializes the secret — untouched.
    expect(JSON.stringify({ payload })).toContain(REDACTION_TARGET);
  });

  it('keeps rendering a Date (prototype toJSON, no enumerable fields) as its ISO string', () => {
    const ts = new Date('2026-12-02T18:00:00.000Z');
    const redacted = redactSensitiveFields({ ts }) as { ts: Date };

    expect(JSON.stringify(redacted)).toBe('{"ts":"2026-12-02T18:00:00.000Z"}');
  });

  // Post-handoff re-review (cycle 8): a Date instance can SHADOW the built-in
  // hook with an own non-enumerable toJSON — the prototype-only exemption
  // previously returned the original instance, so a logger stringifying the
  // redacted value ran the shadowing hook and exposed its secret.
  it('replaces a Date carrying an own shadowing toJSON hook by a safe empty copy', () => {
    const hookedDate = new Date('2026-12-02T18:00:00.000Z') as unknown as {
      toJSON: () => { passwd: string };
    };
    Object.defineProperty(hookedDate, 'toJSON', {
      value: () => ({ passwd: REDACTION_TARGET }),
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const redacted = redactSensitiveFields(hookedDate);

    expect(JSON.stringify(redacted)).toBe('{}');
    expect(JSON.stringify(redacted)).not.toContain(REDACTION_TARGET);
    // The original still runs its own hook — untouched.
    expect(JSON.stringify(hookedDate)).toContain(REDACTION_TARGET);
    // The same holds when the instance is nested inside a payload.
    const nested = redactSensitiveFields({ ts: hookedDate }) as { ts: unknown };
    expect(JSON.stringify(nested)).toBe('{"ts":{}}');
    expect(JSON.stringify(nested)).not.toContain(REDACTION_TARGET);
  });

  it('fails closed on an own accessor hook without running the getter', () => {
    // An accessor hook resolves through the getter: JSON.stringify runs the
    // getter, and when the result is callable it is invoked as the hook — the
    // redactor cannot verify identity without running the getter, so this
    // shape fails closed.
    const hookSpy = jest.fn(() => ({ passwd: REDACTION_TARGET }));
    const getterSpy = jest.fn(() => hookSpy);
    const hookedDate = new Date('2026-12-02T18:00:00.000Z');
    Object.defineProperty(hookedDate, 'toJSON', {
      get: getterSpy,
      enumerable: false,
      configurable: true,
    });

    const redacted = redactSensitiveFields(hookedDate);

    // The redactor must not resolve the hook — that would run the getter —
    // so an accessor hook cannot be verified as the built-in and fails closed.
    expect(getterSpy).not.toHaveBeenCalled();
    expect(hookSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(redacted)).toBe('{}');
    // At stringify time the getter resolves the callable hook, which still
    // emits the secret from the original — untouched.
    expect(JSON.stringify(hookedDate)).toContain(REDACTION_TARGET);
  });

  it('keeps rendering a Date subclass without its own hook as its ISO string', () => {
    class Timestamp extends Date {}
    const ts = new Timestamp('2026-12-02T18:00:00.000Z');
    const redacted = redactSensitiveFields({ ts }) as { ts: unknown };

    expect(JSON.stringify(redacted)).toBe('{"ts":"2026-12-02T18:00:00.000Z"}');
  });

  it('keeps rendering a subclass whose prototype re-exports the built-in Date hook', () => {
    class Timestamp extends Date {}
    // The hook that actually resolves is this re-exported reference — the
    // built-in function itself — so the stateless ISO rendering stays exempt.
    Object.defineProperty(Timestamp.prototype, 'toJSON', {
      value: Date.prototype.toJSON,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const ts = new Timestamp('2026-12-02T18:00:00.000Z');
    const redacted = redactSensitiveFields({ ts }) as { ts: unknown };

    expect(JSON.stringify(redacted)).toBe('{"ts":"2026-12-02T18:00:00.000Z"}');
  });

  // Post-handoff re-review (cycle 9): the built-in hook emits
  // this.toISOString(), so a zero-field Date whose toISOString is shadowed by
  // an own non-enumerable method still serialized whatever the shadow
  // returned from the exempt rendering. The exemption now also verifies that
  // the resolved toISOString is the built-in.
  it('replaces a Date whose toISOString is shadowed by a non-enumerable own method with a safe empty copy', () => {
    const shadowedDate = new Date('2026-12-02T18:00:00.000Z') as unknown as {
      toISOString: () => { passwd: string };
    };
    Object.defineProperty(shadowedDate, 'toISOString', {
      value: () => ({ passwd: REDACTION_TARGET }),
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const redacted = redactSensitiveFields(shadowedDate);

    expect(JSON.stringify(redacted)).toBe('{}');
    expect(JSON.stringify(redacted)).not.toContain(REDACTION_TARGET);
    // The original still runs the built-in hook over the shadowed method —
    // untouched.
    expect(JSON.stringify(shadowedDate)).toContain(REDACTION_TARGET);
    // The same holds when the instance is nested inside a payload.
    const nested = redactSensitiveFields({ ts: shadowedDate }) as { ts: unknown };
    expect(JSON.stringify(nested)).toBe('{"ts":{}}');
    expect(JSON.stringify(nested)).not.toContain(REDACTION_TARGET);
  });

  it('fails closed for a Date subclass whose prototype shadows toISOString', () => {
    class ShadowedTimestamp extends Date {}
    const proto = ShadowedTimestamp.prototype as unknown as {
      toISOString: () => { passwd: string };
    };
    Object.defineProperty(proto, 'toISOString', {
      value: () => ({ passwd: REDACTION_TARGET }),
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const ts = new ShadowedTimestamp('2026-12-02T18:00:00.000Z');

    const redacted = redactSensitiveFields({ ts });

    expect(JSON.stringify(redacted)).toBe('{"ts":{}}');
    expect(JSON.stringify(redacted)).not.toContain(REDACTION_TARGET);
    // The subclass still serializes through the shadowed method — untouched.
    expect(JSON.stringify(ts)).toContain(REDACTION_TARGET);
  });

  it('fails closed when the built-in hook value resolves on a chain lacking the built-in toISOString', () => {
    class NonDatePayload {}
    const payload = new NonDatePayload();
    Object.defineProperty(payload, 'toJSON', {
      value: Date.prototype.toJSON,
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const redacted = redactSensitiveFields(payload);

    // Not a Date: Date.prototype is not on the chain, so the resolved
    // toISOString cannot be the built-in — the instance fails closed instead
    // of being returned as-is.
    expect(JSON.stringify(redacted)).toBe('{}');
  });

  it('still returns hookless zero-field non-plain objects (Promise) unchanged', () => {
    const promise = Promise.resolve('value');

    expect(redactSensitiveFields(promise)).toBe(promise);
  });

  // Post-handoff re-review: the array branch built its copy with
  // Array.prototype.map, which constructs the result through
  // Symbol.species — on an array subclass the redacted "copy" was another
  // instance of that subclass, and JSON.stringify then resolved and ran the
  // subclass's inherited toJSON hook, emitting closed-over/private state the
  // walk never sees. The walk now materializes a plain array and registers
  // it in `seen` before walking elements.
  it('strips serialization hooks from array subclasses by materializing a plain copy', () => {
    const closedOverTarget = 'closed-over-hook-sample';
    class CredentialArray extends Array {}
    Object.defineProperty(CredentialArray.prototype, 'toJSON', {
      value: function toJSON() {
        return { passwd: closedOverTarget };
      },
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const carrier = new CredentialArray();
    carrier.push('public-element');

    const redacted = redactSensitiveFields(carrier) as unknown[];

    // The copy is a plain array — the subclass identity (and with it the
    // inherited hook) is gone, so stringifying it runs no hook.
    expect(Object.getPrototypeOf(redacted)).toBe(Array.prototype);
    expect(JSON.stringify(redacted)).toBe('["public-element"]');
    expect(JSON.stringify(redacted)).not.toContain(closedOverTarget);
    // The same holds when the instance is nested inside a payload.
    const nested = redactSensitiveFields({ payload: carrier }) as {
      payload: unknown;
    };
    expect(JSON.stringify(nested)).toBe('{"payload":["public-element"]}');
    expect(JSON.stringify(nested)).not.toContain(closedOverTarget);
    // The original still runs its own hook — untouched.
    expect(JSON.stringify(carrier)).toContain(closedOverTarget);
  });

  it('handles a self-referential array without hanging', () => {
    const cyclic: unknown[] = ['public'];
    cyclic.push(cyclic as unknown);

    const redacted = redactSensitiveFields(cyclic) as unknown[];

    expect(redacted[0]).toBe('public');
    // The self-reference resolves to the redacted copy, not a re-walk.
    expect(redacted[1]).toBe(redacted);
  });

  it('redacts an array-subclass payload sent through Connection.send without running its hook', () => {
    openSocket();

    const closedOverToken = 'closed-over-hook-token';
    class TokenArray extends Array {}
    Object.defineProperty(TokenArray.prototype, 'toJSON', {
      value: function toJSON() {
        return { login_token: closedOverToken };
      },
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const payload = new TokenArray();
    payload.push('public-payload-element');
    const payloadArray: unknown = payload;

    connection.send(payload);

    // The redacted copy now derives from the serialized wire: the subclass
    // hook runs exactly once — inside JSON.stringify, exactly as for
    // delivery — and its output is what the gateway receives. The copy is
    // parsed from that wire, so the closed-over token never reaches the log
    // (its login_token key is masked) and the hook is never run by the
    // redactor itself.
    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(closedOverToken);
    // The original payload still serializes through its own hook — the
    // gateway receives it untouched.
    expect(mockSocket.send).toHaveBeenCalledWith(JSON.stringify(payload));
  });

  it('redacts usernameFragment in raw frames that fail to parse', () => {
    // The structured-object path masks usernamefragment (SENSITIVE_FIELDS),
    // so the raw fallback must recognize the key too: a frame truncated
    // before the closing quotes reaches the parse-failure log as raw text.
    const truncated = `{"params":{"usernameFragment":"${ICE_UFRAG}`;
    const redacted = redactSensitiveFields(truncated);

    expect(redacted).not.toContain(ICE_UFRAG);
    expect(redacted).toContain(`"usernameFragment":"${REDACTED}`);

    // End-to-end: the truncated frame reaches the parse-failure log line
    // through safeParseMessage and must arrive redacted.
    openSocket();
    messageCallbacks.forEach((callback) => callback(truncated));
    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(ICE_UFRAG);
  });

  it('delivers a payload whose log redaction used to throw instead of dropping it', () => {
    openSocket();

    // JSON.stringify succeeds through the toJSON hook — which never reads
    // the getter — but the redaction walk used to touch the throwing
    // enumerable getter on the original before serialization.
    let reads = 0;
    const payload: any = {};
    Object.defineProperty(payload, 'params', {
      get() {
        reads += 1;
        throw new Error('getter exploded');
      },
      enumerable: true,
      configurable: true,
    });
    payload.toJSON = () => ({ ok: true });

    connection.send(payload);

    // Delivery still happens: the original payload serializes through its
    // own hook and reaches the socket.
    expect(mockSocket.send).toHaveBeenCalledWith(JSON.stringify(payload));
    // The throwing getter is never evaluated at all: serialization resolves
    // the hook, and the redacted copy derives from the serialized wire, so
    // nothing walks the original's accessors.
    expect(reads).toBe(0);
    // ...and the getter's error text never reaches the log.
    expect(loggedText()).not.toContain('getter exploded');
  });

  it('evaluates an outbound stateful getter exactly once — serialization, not the log pass', () => {
    openSocket();

    // The getter succeeds on its first read and throws on a second one.
    // Redacting the original directly would evaluate it before serialization:
    // the second read (inside JSON.stringify) then throws and drops an
    // otherwise-successful send.
    let reads = 0;
    const payload: any = {};
    Object.defineProperty(payload, 'passwd', {
      get() {
        reads += 1;
        if (reads === 1) {
          return REDACTION_TARGET;
        }
        throw new Error(`getter exploded on read ${reads}`);
      },
      enumerable: true,
      configurable: true,
    });

    connection.send(payload);

    // The getter ran exactly once — inside JSON.stringify for the wire.
    expect(reads).toBe(1);
    // The first-read value is what the gateway receives...
    expect(mockSocket.send).toHaveBeenCalledWith(JSON.stringify({ passwd: REDACTION_TARGET }));
    // ...and the log copy is redacted — never the plaintext credential.
    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
    expect(text).not.toContain('getter exploded');
  });

  it('transmits the first getter read — an incrementing getter is not re-evaluated by the log pass', () => {
    openSocket();

    // A getter returning incrementing values: the transmitted payload must
    // stay the value serialization saw, not a later read from the log pass.
    let reads = 0;
    const payload: any = {};
    Object.defineProperty(payload, 'counter', {
      get() {
        reads += 1;
        return `seq-${reads}`;
      },
      enumerable: true,
      configurable: true,
    });

    connection.send(payload);

    expect(reads).toBe(1);
    expect(mockSocket.send).toHaveBeenCalledWith('{"counter":"seq-1"}');
  });

  it('delivers a payload whose non-sensitive getter throws on the second read', () => {
    openSocket();

    // The finding's first scenario: a getter that succeeds only on its first
    // read. Redacting the original directly evaluated it once, and
    // JSON.stringify then read it again — the second read threw and dropped
    // an otherwise-successful send. The log copy now derives from the
    // serialized wire, so the getter runs exactly once and delivery is not
    // affected.
    let reads = 0;
    const payload: any = {};
    Object.defineProperty(payload, 'state', {
      get() {
        reads += 1;
        if (reads === 1) {
          return 'first-read-ok';
        }
        throw new Error(`getter exploded on read ${reads}`);
      },
      enumerable: true,
      configurable: true,
    });

    connection.send(payload);

    expect(reads).toBe(1);
    expect(mockSocket.send).toHaveBeenCalledWith('{"state":"first-read-ok"}');
    expect(loggedText()).not.toContain('getter exploded');
  });

  it('bounds redaction depth instead of overflowing the stack', () => {
    // A frame nested deeper than the call stack permits parses fine (JSON.parse
    // is iterative) but would blow the recursive walk with a RangeError; past
    // the bound the redactor fails closed to the marker, so nothing deep can
    // leak and the traversal cannot overflow. The redacted copy is shallow
    // (truncated at the bound), so stringifying it is safe; the deep original
    // is never serialized here.
    const deep: any = {};
    let node = deep;
    for (let i = 0; i < 20000; i += 1) {
      node.next = {};
      node = node.next;
    }
    node.passwd = REDACTION_TARGET;

    const redacted = redactSensitiveFields(deep) as any;

    expect(JSON.stringify(redacted)).toContain(REDACTED);
    expect(JSON.stringify(redacted)).not.toContain(REDACTION_TARGET);
  });

  it('processes a deeply nested inbound frame without dropping it', () => {
    openSocket();

    // Built directly as a wire-format string so the test never has to
    // JSON.stringify the deep original (which would itself overflow before
    // delivery) — matching how the gateway delivers an already-serialized
    // frame.
    const depth = 20000;
    const frame = `${'{"next":'.repeat(depth)}"passwd":"${REDACTION_TARGET}"}`;

    // The frame parses; the redacted copy must not throw a RangeError before
    // the socket callback finishes processing the message.
    messageCallbacks.forEach((callback) => callback(frame));

    const text = loggedText();
    expect(text).toContain(REDACTED);
    expect(text).not.toContain(REDACTION_TARGET);
  });

  it('redacts nested sensitive keys and scrubs SDP text via the helper directly', () => {
    const redacted = redactSensitiveFields({
      id: '1',
      params: {
        passwd: REDACTION_TARGET,
        nested: [{ login_token: LOGIN_TOKEN }],
        sdp: `a=ice-pwd:${ICE_SAMPLE}\r\na=ice-ufrag:${ICE_UFRAG}`,
        plain: 'harmless',
      },
    }) as {
      id: string;
      params: {
        passwd: string;
        nested: Array<{ login_token: string }>;
        sdp: string;
        plain: string;
      };
    };

    expect(redacted.id).toBe('1');
    expect(redacted.params.passwd).toBe(REDACTED);
    expect(redacted.params.nested[0].login_token).toBe(REDACTED);
    expect(redacted.params.sdp).not.toContain(ICE_SAMPLE);
    expect(redacted.params.sdp).not.toContain(ICE_UFRAG);
    expect(redacted.params.sdp).toContain('a=ice-pwd:' + REDACTED);
    expect(redacted.params.plain).toBe('harmless');
  });

  it('handles cyclic references without hanging', () => {
    const cyclic: any = { params: {} };
    cyclic.params.parent = cyclic;
    cyclic.params.passwd = REDACTION_TARGET;

    const redacted = redactSensitiveFields(cyclic) as any;

    expect(redacted.params.passwd).toBe(REDACTED);
    expect(redacted.params.parent).toBe(redacted);
    expect(cyclic.params.passwd).toBe(REDACTION_TARGET);
  });

  it('leaves messages without credentials untouched by the helper directly', () => {
    const message = { id: '1', method: 'keepalive', params: { heartbeat: true } };

    expect(redactSensitiveFields(message)).toEqual(message);
  });
});
