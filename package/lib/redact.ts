const REDACTED_VALUE = '[REDACTED]';
// Gateway login credentials and ICE credentials that must never reach a
// debug log line.
const SENSITIVE_FIELDS = new Set(['passwd', 'login_token', 'ice-pwd', 'ice-ufrag']);
// SDP carries ICE credentials as `a=ice-pwd:<value>` / `a=ice-ufrag:<value>`;
// the value runs to end of line. Raw (non-JSON) frames may embed the same
// credentials under JSON keys.
const SDP_CREDENTIAL_RE = /(ice-(?:pwd|ufrag):)[^\r\n"]+/gi;
// The closing quote is optional so a frame truncated mid-value (JSON parsing
// fails, the raw text reaches a log line) still redacts through end of string.
// Inside the value, a backslash escape (`\"`, `\\`, ...) is consumed as a unit
// so a JSON-escaped quote inside a credential cannot terminate it early.
const RAW_JSON_CREDENTIAL_RE =
  /("(?:passwd|login_token|ice-pwd|ice-ufrag)"\s*:\s*")((?:\\.|[^"\\])*)("?)/g;

/**
 * Returns a redacted copy of `value` suitable for logging: sensitive keys are
 * masked and ICE credentials are scrubbed out of any string. The original
 * object is never mutated, so callers keep using it as before — the redacted
 * copy exists only for the log line.
 */
export const redactSensitiveFields = (value: unknown): unknown => {
  const seen = new WeakMap<object, Record<string, unknown>>();

  const walk = (current: unknown): unknown => {
    if (typeof current === 'string') {
      return current
        .replace(SDP_CREDENTIAL_RE, `$1${REDACTED_VALUE}`)
        .replace(RAW_JSON_CREDENTIAL_RE, `$1${REDACTED_VALUE}$3`);
    }
    if (Array.isArray(current)) {
      return current.map(walk);
    }
    if (current !== null && typeof current === 'object') {
      const proto = Object.getPrototypeOf(current);
      const isPlainObjectOrArray = proto === Object.prototype || proto === null;
      if (!isPlainObjectOrArray) {
        return current;
      }
      const cached = seen.get(current);
      if (cached) {
        return cached;
      }
      const source = current as Record<string, unknown>;
      const redacted: Record<string, unknown> = {};
      seen.set(source, redacted);
      for (const key of Object.keys(source)) {
        redacted[key] = SENSITIVE_FIELDS.has(key.toLowerCase())
          ? REDACTED_VALUE
          : walk(source[key]);
      }
      return redacted;
    }
    return current;
  };

  return walk(value);
};
