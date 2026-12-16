const REDACTED_VALUE = '[REDACTED]';
// Gateway login credentials and ICE credentials that must never reach a
// debug log line. `usernamefragment` is the normalized form of the
// RTCIceCandidate `usernameFragment` field — the ICE username fragment the
// reporter copies out of a local candidate — so the structured-object path
// masks it the same way as the SDP/candidate string forms.
const SENSITIVE_FIELDS = new Set([
  'passwd',
  'login_token',
  'ice-pwd',
  'ice-ufrag',
  'usernamefragment',
]);
// SDP carries ICE credentials as `a=ice-pwd:<value>` / `a=ice-ufrag:<value>`;
// the value runs to end of line. Raw (non-JSON) frames may embed the same
// credentials under JSON keys.
const SDP_CREDENTIAL_RE = /(ice-(?:pwd|ufrag):)[^\r\n"]+/gi;
// The closing quote is optional so a frame truncated mid-value (JSON parsing
// fails, the raw text reaches a log line) still redacts through end of string.
// Inside the value, a backslash escape (`\"`, `\\`, ...) is consumed as a unit
// so a JSON-escaped quote inside a credential cannot terminate it early. The
// key match is case-insensitive: the structured-object path normalizes keys
// with toLowerCase(), so a raw frame carrying a differently-cased key (e.g.
// "PASSWD") gets the same protection.
const RAW_JSON_CREDENTIAL_RE =
  /("(?:passwd|login_token|ice-pwd|ice-ufrag|usernameFragment)"\s*:\s*")((?:\\.|[^"\\])*)("?)/gi;
// Bare (unquoted) values after a sensitive key: the structured-object path
// masks a sensitive key whatever the value type, but only when the frame
// parses. A frame whose value is truncated — or whose bare value is not a
// valid JSON token (`{"passwd":secret,"x":`) — never parses, so its raw
// text reaches the log line unchanged: the raw matcher must therefore
// redact bare values too. The value token starts at any character except
// a quote (quoted values belong to the quoted matcher above), an object or
// array open (container values belong to the dedicated nesting-aware pass
// below: a regex cannot count nesting, so the bare run must never
// truncate a container mid-structure), or a structural delimiter (`,`,
// `}`, `]` — a
// bare value cannot start there), and runs through the next structural
// delimiter (`,`, `}`, `]`) or end of string: a well-formed primitive
// (`123`, `true`) stops at the delimiter as before, while any other bare
// token (`secret`, `123abc`, `falseSecret`) is consumed in full, so no
// credential fragment survives the parse-failure log. The run never
// crosses a structural delimiter, so the rest of the frame stays intact.
// Runs after the quoted matcher so an already-redacted string value never
// re-matches.
const RAW_JSON_BARE_CREDENTIAL_RE =
  /("(?:passwd|login_token|ice-pwd|ice-ufrag|usernameFragment)"\s*:\s*)([^",{}\[\]][^,}\]]*)/gi;
// A raw frame may also carry a sensitive key written with legal JSON
// escapes (`pass\u0077d` decodes to `passwd`). When such a frame is
// malformed elsewhere — or its raw text reaches a log line before parsing —
// the plain matcher above never sees the decoded name, so escaped spellings
// need their own pass: match any quoted key/value pair, decode the key, and
// redact the value only when the decoded name is sensitive. The key text is
// kept verbatim (only the value is masked), like the plain matcher. The
// pass runs only when the string contains a backslash — no escape sequence
// can exist without one — and decodes only key tokens that themselves carry
// one, so every escape-free spelling stays on the plain matcher.
const RAW_JSON_ESCAPED_KEY_RE =
  /"((?:\\.|[^"\\])*)"(\s*:\s*")((?:\\.|[^"\\])*)("?)/gi;
// Bare values behind escaped keys: the escaped-key fallback above
// requires the value to open with a quote, so a malformed frame pairing
// a JSON-escaped sensitive key with a bare value
// (`{"pass\u0077d":secret,"x":`) slipped both passes — the plain bare
// matcher only knows literal key spellings. This pass decodes the key and
// the same token the plain bare matcher redacts: the value starts
// at any character except a quote, an object/array open (container values
// belong to the dedicated container pass below), or a structural
// delimiter, and runs through the next structural delimiter (`,`, `}`, `]`)
// or end of string, so a malformed bare token (`secret`, `123abc`,
// `falseSecret`) is consumed with the credential instead of surviving the
// parse-failure log. It never matches a quoted value, so it stays disjoint
// from the quoted escaped-key pass and from every plain matcher above.
const RAW_JSON_ESCAPED_KEY_BARE_RE =
  /"((?:\\.|[^"\\])*)"(\s*:\s*)([^",{}\[\]][^,}\]]*)/gi;
// A key token decodes to a sensitive name only if it is at most six source
// characters per decoded character (backslash-u escapes); the longest sensitive name is
// `usernamefragment` (16 chars), so a token longer than 6 * 16 can never
// decode to one (decoding never lengthens a token). The cap also bounds the
// JSON.parse cost on adversarial "key" tokens in logged text.
const MAX_DECODE_KEY_TOKEN_LENGTH = 128;

// Decodes one raw-frame key token. Returns null when the token carries no
// escape (the plain matcher already covers every literal name
// case-insensitively), exceeds the length cap, or is not a valid JSON
// string — an invalid escape never hides a decodable name, so the matched
// text is left untouched (fail-closed, no throw). JSON.parse is safe here:
// it decodes a short token and never runs user code.
const decodeJsonKeyToken = (token: string): string | null => {
  if (token.length > MAX_DECODE_KEY_TOKEN_LENGTH) {
    return null;
  }
  if (!token.includes('\\')) {
    return null;
  }
  try {
    return JSON.parse(`"${token}"`) as string;
  } catch {
    return null;
  }
};

// Replacer for the escaped-key pass: redact the value only when the decoded
// key is a sensitive name; otherwise hand the matched text back unchanged.
const replaceEscapedCredentialPair = (
  match: string,
  keyToken: string,
  keyWithSeparator: string,
  value: string,
  closingQuote: string
): string => {
  const decoded = decodeJsonKeyToken(keyToken);
  if (decoded === null || !SENSITIVE_FIELDS.has(decoded.toLowerCase())) {
    return match;
  }
  return `"${keyToken}"${keyWithSeparator}${REDACTED_VALUE}${closingQuote}`;
};
// Replacer for the escaped-key bare pass: decode the key and redact
// the bare value only when the decoded name is sensitive; otherwise hand
// the matched text back unchanged (fail-closed, never corrupted).
const replaceEscapedCredentialBare = (
  match: string,
  keyToken: string,
  keyWithSeparator: string
): string => {
  const decoded = decodeJsonKeyToken(keyToken);
  if (decoded === null || !SENSITIVE_FIELDS.has(decoded.toLowerCase())) {
    return match;
  }
  return `"${keyToken}"${keyWithSeparator}${REDACTED_VALUE}`;
};
// Container values behind a sensitive key: the structured-object path masks
// a sensitive key whatever the value type, so a malformed frame pairing a
// sensitive key with an object or array (`{"passwd":{"value":"hunter2"` or
// `{"login_token":["secret"`) must not leave the enclosed credential text
// in the raw fallback either. A regex cannot count nesting, so this pass
// runs as a scan: it locates quoted keys whose value opens a container and
// replaces the whole container value — through the matching close
// delimiter, or end of string when it never closes — with the redaction
// marker. Both literal and JSON-escaped key spellings are covered: the key
// token is decoded when it carries an escape, mirroring the escaped-key
// pass above.
const findContainerEnd = (text: string, start: number): number => {
  const stack: string[] = [text[start] === '{' ? '}' : ']'];
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') {
      stack.push('}');
      i += 1;
      continue;
    }
    if (ch === '[') {
      stack.push(']');
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (stack.length > 0 && ch === stack[stack.length - 1]) {
        stack.pop();
        if (stack.length === 0) {
          return i + 1;
        }
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return text.length;
};

// Consumes container-valued credentials: every quoted sensitive key whose
// value opens a container has the whole container replaced with the
// redaction marker. Key tokens are matched case-insensitively (the
// structured-object path normalizes with toLowerCase()); a token carrying
// an escape is decoded first, and an invalid escape decodes to nothing —
// the container is left intact (fail-closed, never corrupted). Matches
// inside an already-consumed container are skipped: their region is gone.
const scrubRawContainerCredentials = (text: string): string => {
  const containerKeyRe = /"((?:\\.|[^"\\])*)"\s*:\s*(?=[{[])/g;
  let result = '';
  let last = 0;
  let match = containerKeyRe.exec(text);
  while (match !== null) {
    const decoded = match[1].includes('\\')
      ? decodeJsonKeyToken(match[1])
      : match[1];
    if (
      match.index >= last &&
      decoded !== null &&
      SENSITIVE_FIELDS.has(decoded.toLowerCase())
    ) {
      const containerEnd = findContainerEnd(
        text,
        match.index + match[0].length
      );
      result += text.slice(last, match.index) + match[0] + REDACTED_VALUE;
      last = containerEnd;
    }
    match = containerKeyRe.exec(text);
  }
  return last === 0 ? text : result + text.slice(last);
};
// Trickle ICE candidates carry the same username fragment as a space-delimited
// `ufrag <value>` attribute inside the candidate string (the SDP path renders
// it as `a=ice-ufrag:`), so the scrubber masks the value wherever a
// `ufrag <value>` pair appears; the value ends at whitespace or a closing
// quote. The word boundary keeps `ice-ufrag:` (already redacted above) and
// longer tokens like `myufragvalue` from matching.
const CANDIDATE_UFRAG_RE = /\bufrag[ \t]+([^\s"]+)/gi;

// Locates the prototype level whose own `toJSON` property is the hook that
// JSON.stringify would resolve on `obj`: own properties at each level shadow
// deeper prototypes, so the first link carrying one wins; null when no link
// carries one. Property presence is checked, never read — no getter runs
// here.
const findSerializationHookOwner = (obj: object): object | null => {
  let cursor: object | null = obj;
  while (cursor !== null) {
    if (Object.prototype.hasOwnProperty.call(cursor, 'toJSON')) {
      return cursor;
    }
    cursor = Object.getPrototypeOf(cursor);
  }
  return null;
};

// Locates the prototype level whose own `toISOString` property would resolve
// on `obj`, mirroring findSerializationHookOwner: own properties at each
// level shadow deeper prototypes, so the first link carrying one wins; null
// when no link carries one. Property presence is checked, never read — no
// getter runs here.
const findToISOStringOwner = (obj: object): object | null => {
  let cursor: object | null = obj;
  while (cursor !== null) {
    if (Object.prototype.hasOwnProperty.call(cursor, 'toISOString')) {
      return cursor;
    }
    cursor = Object.getPrototypeOf(cursor);
  }
  return null;
};

// Bounding the traversal depth keeps deeply nested frames from overflowing
// the JS call stack: JSON.parse is iterative, so an inbound frame nested
// deeper than the stack permits parses fine, but the recursive walk would
// throw RangeError and — at call sites not isolated like the outbound send —
// abort socket-message processing. Past the bound the redactor fails closed
// to the marker instead of recursing: the deep subtree is never copied into
// the redacted log value, so nothing beyond the bound can leak, and the
// original payload still reaches its consumers untouched.
const MAX_REDACTION_DEPTH = 100;

/**
 * Returns a redacted copy of `value` suitable for logging: sensitive keys are
 * masked and ICE credentials are scrubbed out of any string. The original
 * object is never mutated, so callers keep using it as before — the redacted
 * copy exists only for the log line.
 */
export const redactSensitiveFields = (value: unknown): unknown => {
  const seen = new WeakMap<object, unknown>();

  const walk = (current: unknown, depth: number): unknown => {
    if (typeof current === 'string') {
      let scrubbed = current
        .replace(SDP_CREDENTIAL_RE, `$1${REDACTED_VALUE}`)
        .replace(RAW_JSON_CREDENTIAL_RE, `$1${REDACTED_VALUE}$3`)
        .replace(RAW_JSON_BARE_CREDENTIAL_RE, `$1${REDACTED_VALUE}`);
      // Container values behind sensitive keys are consumed by the
      // nesting-aware scan below: a regex cannot count nesting, so the
      // pass runs after the regex matchers rather than inside them.
      scrubbed = scrubRawContainerCredentials(scrubbed);
      // Escape sequences can only exist where a backslash exists; strings
      // without one are fully covered by the plain matchers above.
      if (current.includes('\\')) {
        scrubbed = scrubbed.replace(RAW_JSON_ESCAPED_KEY_RE, replaceEscapedCredentialPair);
        scrubbed = scrubbed.replace(
          RAW_JSON_ESCAPED_KEY_BARE_RE,
          replaceEscapedCredentialBare
        );
      }
      return scrubbed.replace(CANDIDATE_UFRAG_RE, `ufrag ${REDACTED_VALUE}`);
    }
    if (depth > MAX_REDACTION_DEPTH) {
      return REDACTED_VALUE;
    }
    if (Array.isArray(current)) {
      // Array.prototype.map builds its result through Symbol.species, so on
      // an Array subclass the "redacted copy" is another instance of that
      // subclass — and JSON.stringify would then resolve and run the
      // subclass's inherited toJSON hook, which can emit plaintext
      // credentials from private or closed-over state the walk never sees.
      // Materialize a plain array (its prototype chain carries no hook to
      // run) and register it in seen BEFORE walking the elements so a
      // self-referential array resolves to its copy instead of recursing
      // forever.
      const cachedArray = seen.get(current);
      if (cachedArray) {
        return cachedArray;
      }
      const redactedArray: unknown[] = new Array(current.length);
      seen.set(current, redactedArray);
      for (let i = 0; i < current.length; i += 1) {
        if (Object.prototype.hasOwnProperty.call(current, i)) {
          redactedArray[i] = walk(current[i], depth + 1);
        }
      }
      return redactedArray;
    }
    if (current !== null && typeof current === 'object') {
      const cached = seen.get(current);
      if (cached) {
        return cached;
      }
      const source = current as Record<string, unknown>;
      const proto = Object.getPrototypeOf(current);
      const isPlainObjectOrArray = proto === Object.prototype || proto === null;
      if (!isPlainObjectOrArray && Object.keys(source).length === 0) {
        // Non-plain object with no enumerable own properties (RegExp,
        // Promise, Map, Set, ...): none of its data is enumerable, so the
        // original is safe to log as-is. The exception is a serialization
        // hook: JSON.stringify resolves toJSON through the prototype chain
        // and runs it on the ORIGINAL instance, and the hook can emit
        // private (#field) or non-enumerable state the walk never sees.
        // Such instances redact to a safe empty copy instead (fail-closed,
        // no hook execution) — unless the hook that actually resolves is the
        // built-in Date.prototype.toJSON AND the toISOString method that the
        // hook invokes also resolves to the built-in. An own hook on the
        // instance (even non-enumerable: Object.keys never sees it) or on an
        // intermediate prototype shadows the built-in, so only a resolution
        // landing on Date.prototype itself — or a hook value that is exactly
        // the built-in function — keeps the stateless ISO-string rendering.
        // The built-in hook emits this.toISOString(), so a non-enumerable
        // own/intermediate toISOString shadow must fail closed the same way:
        // the exempt rendering would otherwise stringify whatever the shadow
        // returns, which can carry credentials. Accessor hooks (and an
        // accessor toISOString) are never resolved here (that would run the
        // getter), so they fail closed to the empty copy.
        const hookOwner = findSerializationHookOwner(current);
        if (hookOwner !== null) {
          const hook = Object.getOwnPropertyDescriptor(hookOwner, 'toJSON');
          if (!hook || hook.value !== Date.prototype.toJSON) {
            return {};
          }
          const isoOwner = findToISOStringOwner(current);
          const iso =
            isoOwner === null
              ? undefined
              : Object.getOwnPropertyDescriptor(isoOwner, 'toISOString');
          if (!iso || iso.value !== Date.prototype.toISOString) {
            return {};
          }
        }
        return current;
      }
      // JSON-serializable non-plain objects (class instances such as an
      // RTCSessionDescription, whose SDP can carry ICE credentials, or a
      // gateway payload wrapper holding `params.passwd`) are walked exactly
      // like plain objects: only enumerable own properties are copied, so
      // prototype getters and private state are never surfaced.
      const redacted: Record<string, unknown> = {};
      seen.set(source, redacted);
      for (const key of Object.keys(source)) {
        if (key === 'toJSON') {
          // JSON.stringify invokes an object's toJSON hook while serializing
          // it. A copied hook (e.g. an own arrow-function class field) closes
          // over the ORIGINAL object, so stringifying the redacted copy would
          // re-run the hook and emit the unredacted secret. Omit the hook: the
          // copy's remaining enumerable fields are already redacted.
          continue;
        }
        redacted[key] = SENSITIVE_FIELDS.has(key.toLowerCase())
          ? REDACTED_VALUE
          : walk(source[key], depth + 1);
      }
      return redacted;
    }
    return current;
  };

  return walk(value, 0);
};

// V2 parity gap #7 (Android 27927f52): the login frame carries the push token under
// `params.userVariables.push_device_token`, and the shared runtime sanitizer only knows
// credential-like keys. Keys compare case-insensitively with `-`/`_` ignored, so
// `push_device_token`, `pushDeviceToken` and `PUSH-DEVICE-TOKEN` all match.
const PUSH_DEVICE_TOKEN_KEY = 'pushdevicetoken';
const canonicalKey = (key: string): string => key.replace(/[-_]/g, '').toLowerCase();
// Fallback for frames that do not parse (or nest past the bound): quoted non-empty values.
const RAW_PUSH_DEVICE_TOKEN_RE = /("push[-_]*device[-_]*token"\s*:\s*")(?:\\.|[^"\\])+("?)/gi;

/**
 * Returns the telemetry copy of a raw signaling frame with every non-empty push device
 * token value, at any depth, replaced by `[REDACTED]`; empty strings and `null` pass
 * through. Frames without a token come back unchanged (same string). Only the telemetry
 * copy is redacted: never pass the result to the socket. Never throws.
 */
export const redactPushDeviceToken = (text: string): string => {
  if (!canonicalKey(text).includes(PUSH_DEVICE_TOKEN_KEY)) return text;
  let changed = false;
  let tooDeep = false;
  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (depth > MAX_REDACTION_DEPTH) {
      tooDeep = true;
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const empty = item === null || item === '';
      if (canonicalKey(key) === PUSH_DEVICE_TOKEN_KEY && !empty) {
        copy[key] = REDACTED_VALUE;
        changed = true;
      } else {
        copy[key] = walk(item, depth + 1);
      }
    }
    return copy;
  };
  const rawFallback = () => text.replace(RAW_PUSH_DEVICE_TOKEN_RE, `$1${REDACTED_VALUE}$2`);
  try {
    const redacted = walk(JSON.parse(text), 0);
    if (tooDeep) return rawFallback();
    return changed ? JSON.stringify(redacted) : text;
  } catch {
    return rawFallback();
  }
};
