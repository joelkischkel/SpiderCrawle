/**
 * Redaction at rest. Secrets in captured traffic are replaced with placeholders that keep
 * the shape the learner needs (header names, auth scheme, JWT expiry, cookie names), never
 * the values. Real values exist only in the live browser session.
 */

export const REDACTED = "<redacted>";
export const JWT_RE = /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;

const SECRET_HEADER_EXACT = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "apikey",
]);
const SECRET_HEADER_PART = /token|secret|session|signature|auth|csrf|xsrf|api[-_]?key|password/i;
/** Header values that are protocol signals, not secrets (SAP's CSRF handshake). */
const SIGNAL_VALUES = /^(fetch|required|unsafe)$/i;

const SECRET_KEY =
  /^(password|passwd|pwd|pass|secret|client_secret|token|access_token|refresh_token|id_token|accesstoken|refreshtoken|idtoken|api_?key|authorization|session_?id|sessionid|otp|pin|cvv|cvc|card_?number|csrf_?token|xsrf_?token)$/i;
const SECRET_KEY_SUFFIX = /(password|secret|token)$/i;

export function isSecretHeader(name: string): boolean {
  const n = name.toLowerCase();
  return SECRET_HEADER_EXACT.has(n) || SECRET_HEADER_PART.test(n);
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key) || SECRET_KEY_SUFFIX.test(key);
}

export function isRedacted(v: unknown): boolean {
  return typeof v === "string" && v.startsWith("<redacted");
}

export function decodeJwt(token: string): Record<string, any> | null {
  try {
    const part = token.split(".")[1];
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function jwtPlaceholder(token: string): string {
  const exp = decodeJwt(token)?.exp;
  return typeof exp === "number" ? `<redacted:jwt exp=${exp}>` : "<redacted:jwt>";
}

export function redactString(s: string): string {
  return s.replace(JWT_RE, (m) => jwtPlaceholder(m));
}

export function redactHeaderValue(name: string, value: string): string {
  const n = name.toLowerCase();
  if (n === "cookie") {
    return value
      .split(/;\s*/)
      .filter(Boolean)
      .map((c) => `${c.split("=")[0]}=${REDACTED}`)
      .join("; ");
  }
  if (n === "set-cookie") {
    return value
      .split("\n")
      .map((line) => {
        const [first, ...attrs] = line.split(";");
        return [`${first.split("=")[0]}=${REDACTED}`, ...attrs.map((a) => a.trim())].join("; ");
      })
      .join("\n");
  }
  if (n === "authorization" || n === "proxy-authorization") {
    const m = value.match(/^(\S+)\s+(.+)$/);
    if (!m) return REDACTED;
    const cred = m[2];
    const jwt = cred.match(JWT_RE);
    return `${m[1]} ${jwt ? jwtPlaceholder(jwt[0]) : REDACTED}`;
  }
  if (isSecretHeader(n)) return SIGNAL_VALUES.test(value.trim()) ? value : REDACTED;
  return redactString(value);
}

export function redactHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = redactHeaderValue(k, v);
  return out;
}

export function redactValue(v: any, depth = 0): any {
  if (depth > 40) return v;
  if (typeof v === "string") return redactString(v);
  if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = isSecretKey(k) && x !== null && typeof x !== "object" && typeof x !== "boolean" ? REDACTED : redactValue(x, depth + 1);
    }
    return out;
  }
  return v;
}

export function redactBody(body: string | null, contentType = ""): string | null {
  if (body == null) return null;
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(redactValue(JSON.parse(body)));
    } catch {
      /* not JSON after all */
    }
  }
  if (contentType.includes("x-www-form-urlencoded") || (/^[\w.%-]+=[^&]*(&[\w.%-]+=[^&]*)*$/.test(trimmed) && trimmed.length < 100_000)) {
    const p = new URLSearchParams(body);
    for (const [k] of p) if (isSecretKey(k)) p.set(k, REDACTED);
    return redactString(p.toString());
  }
  return redactString(body);
}

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const [k] of u.searchParams) if (isSecretKey(k)) u.searchParams.set(k, REDACTED);
    return redactString(u.toString());
  } catch {
    return redactString(url);
  }
}
