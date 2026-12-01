// Began as a copy of control_plane.canonical_json_is_safe (db/migrations/0004; its twin is canonical.ts). It is no longer an exact
// mirror: this one adds the photo-library names (`code_verifier`, `oauth_state`), that one guards stored documents and has
// `oauth_grant|host_path|ip_address|vmid`. No SQL function mirrors the free-text replacements below.
const sensitiveKey = /(?:token|password|passphrase|credential|secret|authorization|cookie|api[_-]?key|private[_-]?key|telegram[_-]?id|chat[_-]?id|code[_-]?verifier|oauth[_-]?state)/i;
// A bare `state` or `code` is NOT a sensitive key: as a substring match it would blank `lifecycle_state` and `safe_error_code`. The
// Google Photos OAuth values (#699 S3a) are named in full above (`code_verifier`, `oauth_state`); `refresh_token`, `access_token` and
// `client_secret` already match `token` and `secret`. The authorization `code` and the `state` as they arrive in Google's redirect are
// caught as TEXT, in the replace chain below. (`authorization` already matches an `authorization_code` key.)

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key,
      sensitiveKey.test(key) ? "[REDACTED]" : redact(child),
    ]));
  }
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
      .replace(/PVEAPIToken=\S+/gi, "PVEAPIToken=[REDACTED]")
      // A photo-library key quoted as a header inside a text value (#699): `x-api-key: <key>`, `"x-api-key":"<key>"`.
      // Field NAMES holding one (`apiKey`, `credential_ct`, `x-api-key`) are already caught by `sensitiveKey`.
      .replace(/(x-api-key["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, "$1[REDACTED]")
      // The OAuth values of the Google Photos connection (#699 S3a) quoted in text: `name=value` (a form body, a query string, a pasted
      // URL) and `"name": "value"` (JSON-ish text). The authorization `code` and the `state` are named here and NOT in `sensitiveKey`,
      // because as a key substring `code` and `state` would blank `safe_error_code` and `lifecycle_state`; in text they are matched
      // whole (`\b` is not a boundary inside `lifecycle_state=` or `zipcode=`; the JSON form needs the quote straight before the name).
      .replace(
        /(\b(?:code_verifier|refresh_token|access_token|client_secret|oauth_state|code|state)=["']?|["'](?:code_verifier|refresh_token|access_token|client_secret|oauth_state|code|state)["']\s*:\s*["']?)[^\s&"',;}]+/gi,
        "$1[REDACTED]")
      // Driver errors quote the connection string they failed on, userinfo included.
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[REDACTED]@");
  }
  return value;
}

export function structuredLog(level: "debug" | "info" | "warn" | "error", event: string, fields: Record<string, unknown>): string {
  const safe = redact(fields) as Record<string, unknown>;
  // level and event are the log reader's index into a line, so a caller field
  // of the same name must not be able to forge them.
  delete safe.level;
  delete safe.event;
  return JSON.stringify({ level, event, ...safe });
}
