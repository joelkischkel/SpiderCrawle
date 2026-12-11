/**
 * Auth detection from redacted traffic: which headers, cookies and CSRF flow a host's calls
 * carry. Values were redacted at capture, so this works from names, schemes and placeholders.
 */
import { isSecretHeader } from "../capture/redact.js";
import type { AuthProfile, Exchange } from "../types.js";

/** Headers the browser sets itself; never part of an auth profile. */
const BROWSER_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "content-type",
  "accept-encoding",
  "accept-language",
  "user-agent",
  "referer",
  "origin",
  "cookie",
  "priority",
  "cache-control",
  "pragma",
  "dnt",
  "te",
  "upgrade-insecure-requests",
  "if-none-match",
  "if-modified-since",
  "if-match",
  "range",
]);

/** First path segment, e.g. /api for /api/v1/orders. */
export const apiBase = (path: string) => {
  const seg = path.split("/").find(Boolean);
  return seg ? `/${seg.replace(/\(.*$/, "")}` : "/";
};
export const profileIdFor = (host: string, path = "/") => `${host}${apiBase(path)}`.replace(/[^a-zA-Z0-9]+/g, "_").replace(/_+$/, "").toLowerCase();

/** The auth profile covering a URL: same host, same first path segment, else any on the host. */
export function profileFor<T extends { host: string; pathPrefix?: string }>(profiles: T[], url: string): T | undefined {
  const u = new URL(url);
  return profiles.find((a) => a.host === u.host && a.pathPrefix === apiBase(u.pathname)) ?? profiles.find((a) => a.host === u.host);
}

const CSRF_COOKIE = /^(xsrf-token|csrf-token|csrftoken|_csrf|csrf|x-csrf-token|__host-csrf|ct0)$/i;

export function detectAuth(exchanges: Exchange[]): AuthProfile[] {
  const byHost = new Map<string, Exchange[]>();
  for (const e of exchanges) {
    const k = `${e.host} ${apiBase(e.path)}`;
    if (!byHost.has(k)) byHost.set(k, []);
    byHost.get(k)!.push(e);
  }
  const profiles: AuthProfile[] = [];
  for (const [key, list] of byHost) {
    const [host, pathPrefix] = key.split(" ");
    const n = list.length;
    const headerCount = new Map<string, number>();
    const headerValues = new Map<string, Map<string, number>>();
    const cookies = new Set<string>();
    let bearer: AuthProfile["bearer"];
    let csrf: AuthProfile["csrf"];
    for (const e of list) {
      for (const [k, v] of Object.entries(e.reqHeaders)) {
        if (k.startsWith(":") || k.startsWith("sec-")) continue;
        headerCount.set(k, (headerCount.get(k) ?? 0) + 1);
        if (!headerValues.has(k)) headerValues.set(k, new Map());
        const m = headerValues.get(k)!;
        m.set(v, (m.get(v) ?? 0) + 1);
        if (k === "authorization" && !bearer) {
          const scheme = v.split(/\s+/)[0];
          bearer = { header: "authorization", scheme, jwt: v.includes("redacted:jwt") };
        }
        if (/csrf|xsrf/.test(k)) {
          if (/^fetch$/i.test(v)) {
            csrf = { header: k, source: "handshake", fetchUrl: e.url.replace(/<redacted>/g, "") };
          } else if (!csrf) csrf = { header: k, source: "wire" };
        }
      }
      for (const c of (e.reqHeaders["cookie"] ?? "").split(/;\s*/)) {
        const name = c.split("=")[0];
        if (name) cookies.add(name);
      }
      if (/^fetch$/i.test(e.reqHeaders["x-csrf-token"] ?? "") && !csrf) csrf = { header: "x-csrf-token", source: "handshake", fetchUrl: e.url };
    }
    if (csrf && csrf.source === "wire") {
      const cookieName = [...cookies].find((c) => CSRF_COOKIE.test(c));
      if (cookieName) csrf = { ...csrf, source: "cookie", cookieName };
    }
    const staticHeaders: Record<string, string> = {};
    const wireHeaders: string[] = [];
    for (const [k, count] of headerCount) {
      if (BROWSER_HEADERS.has(k) || k === "authorization" || (csrf && k === csrf.header)) continue;
      if (count / n < 0.8) continue;
      if (isSecretHeader(k)) {
        wireHeaders.push(k);
        continue;
      }
      const [value] = [...headerValues.get(k)!.entries()].sort((a, b) => b[1] - a[1])[0];
      if (k === "accept" && /^\*\/\*$|text\/html/.test(value)) continue;
      if (value.includes("<redacted")) wireHeaders.push(k);
      else staticHeaders[k] = value;
    }
    profiles.push({
      id: profileIdFor(host, pathPrefix),
      host,
      pathPrefix,
      ...(bearer ? { bearer } : {}),
      cookies: [...cookies].sort(),
      ...(csrf ? { csrf } : {}),
      staticHeaders,
      wireHeaders: wireHeaders.sort(),
    });
  }
  return profiles;
}
