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
      return current
        .replace(SDP_CREDENTIAL_RE, `$1${REDACTED_VALUE}`)
        .replace(RAW_JSON_CREDENTIAL_RE, `$1${REDACTED_VALUE}$3`)
        .replace(CANDIDATE_UFRAG_RE, `ufrag ${REDACTED_VALUE}`);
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
