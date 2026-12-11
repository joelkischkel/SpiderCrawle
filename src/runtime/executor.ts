/**
 * Executor. Builds the HTTP request for an operation and sends it either from inside the
 * app's own tab (default: same origin, cookies, TLS fingerprint and request handling as the
 * front-end) or directly from Node with harvested headers and cookies.
 */
import type { SiteBrowser } from "../capture/browser.js";
import { UserError } from "../config.js";
import type { Operation, SiteProfile } from "../types.js";

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  finalUrl: string;
  truncated: boolean;
  ms: number;
}

const MAX_BODY = 8_000_000;
// ponytail: one fixed limit for every call; make it per-operation if a site has slow exports.
export const REQUEST_TIMEOUT_MS = 60_000;

export function formatODataLiteral(value: unknown, literal: string, version: "2" | "4" = "4"): string {
  const s = String(value);
  switch (literal) {
    case "Edm.String":
      return `'${s.replace(/'/g, "''")}'`;
    case "Edm.Guid":
      return version === "2" ? `guid'${s}'` : s;
    case "Edm.Guid4":
      return s;
    case "Edm.DateTime":
      return `datetime'${s}'`;
    case "Edm.DateTimeOffset":
      return version === "2" ? `datetimeoffset'${s}'` : s;
    case "Edm.Time":
      return `time'${s}'`;
    default:
      return s;
  }
}

export interface CallArgs {
  params?: Record<string, unknown>;
  body?: unknown;
  ifMatch?: string;
}

export function buildRequest(op: Operation, args: CallArgs): HttpRequest {
  const params = args.params ?? {};
  const known = new Set(op.params.map((p) => p.name));
  const unknown = Object.keys(params).filter((k) => !known.has(k));
  if (unknown.length) throw new UserError(`Unknown parameter(s) for ${op.opId}: ${unknown.join(", ")}. Valid: ${[...known].join(", ") || "(none)"}. Use api_request for calls outside the learned shape.`, "invalid_params");
  const version = op.odata?.version ?? "4";
  let path = op.path;
  for (const p of op.params.filter((x) => x.in === "path")) {
    const v = params[p.name];
    if (v === undefined || v === null || v === "") throw new UserError(`Missing path parameter "${p.name}" for ${op.opId}.`, "invalid_params");
    const formatted = p.odataLiteral ? formatODataLiteral(v, p.odataLiteral, version) : String(v);
    path = path.replace(`{${p.name}}`, encodeURIComponent(formatted).replace(/%27/g, "'"));
  }
  const url = new URL(op.server + path);
  for (const p of op.params.filter((x) => x.in === "query")) {
    const v = params[p.name];
    if (v === undefined || v === null) {
      if (p.required) throw new UserError(`Missing required query parameter "${p.name}" for ${op.opId}.`, "invalid_params");
      continue;
    }
    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(p.name, p.odataLiteral ? formatODataLiteral(item, p.odataLiteral, version) : typeof item === "object" ? JSON.stringify(item) : String(item));
  }
  const headers: Record<string, string> = { accept: "application/json, text/plain, */*" };
  let method = op.method.toUpperCase();
  let body: string | undefined;
  if (op.graphql) {
    const g = op.graphql;
    const payload: Record<string, unknown> = { operationName: g.operationName ?? undefined, variables: args.body ?? {} };
    if (g.query) payload.query = g.query;
    if (g.persistedHash) payload.extensions = { persistedQuery: { version: 1, sha256Hash: g.persistedHash } };
    if (g.transport === "GET") {
      for (const [k, v] of Object.entries(payload)) if (v !== undefined) url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
      method = "GET";
    } else {
      method = "POST";
      headers["content-type"] = "application/json";
      body = JSON.stringify(payload);
    }
  } else if (args.body !== undefined && args.body !== null) {
    const ct = op.requestBody?.contentType ?? "application/json";
    headers["content-type"] = ct;
    if (ct.includes("x-www-form-urlencoded") && typeof args.body === "object") {
      body = new URLSearchParams(Object.entries(args.body as Record<string, unknown>).map(([k, v]) => [k, String(v)])).toString();
    } else body = typeof args.body === "string" && !ct.includes("json") ? args.body : JSON.stringify(args.body);
  } else if (op.requestBody?.required) {
    throw new UserError(`${op.opId} needs a body. See describe_operation for its schema.`, "invalid_params");
  }
  if (op.odata) {
    headers.accept = "application/json";
    if (op.odata.tunnelMethod && method === "PATCH") {
      method = "POST";
      headers["x-http-method"] = op.odata.tunnelMethod;
    }
  }
  if (args.ifMatch) headers["if-match"] = args.ifMatch;
  return { method, url: url.toString(), headers, body };
}

/** fetch() from inside the app's tab, with the page's cookies and origin. */
export async function sendInPage(sb: SiteBrowser, req: HttpRequest, opts: { credentials: "include" | "omit"; timeoutMs?: number } = { credentials: "include" }): Promise<HttpResponse> {
  const page = await sb.appPage();
  sb.suppress++;
  const t0 = Date.now();
  try {
    const r = await page.evaluate(
      async ({ url, method, headers, body, credentials, max, timeout }) => {
        const res = await fetch(url, { method, headers, body, credentials, redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(timeout) });
        const h: Record<string, string> = {};
        res.headers.forEach((v, k) => (h[k] = v));
        const text = await res.text();
        return { status: res.status, headers: h, text: text.slice(0, max), truncated: text.length > max, finalUrl: res.url };
      },
      { ...req, credentials: opts.credentials, max: MAX_BODY, timeout: opts.timeoutMs ?? REQUEST_TIMEOUT_MS },
    );
    return { ...r, ms: Date.now() - t0 };
  } catch (e) {
    if (/TimeoutError|timed out/i.test((e as Error).message)) throw new UserError(`No answer from ${new URL(req.url).host} within ${(opts.timeoutMs ?? REQUEST_TIMEOUT_MS) / 1000}s.`, "timeout");
    throw new UserError(`In-page request failed: ${(e as Error).message.split("\n")[0]}. If the API is on another origin without CORS for the app, set executionMode to "direct".`, "network_error");
  } finally {
    sb.suppress--;
  }
}

let cachedUa: string | null = null;

/** Direct HTTP from Node with the profile's cookies and harvested headers. Same-host redirects only. */
export async function sendDirect(sb: SiteBrowser, profile: SiteProfile, req: HttpRequest, opts: { credentials: "include" | "omit"; timeoutMs?: number } = { credentials: "include" }): Promise<HttpResponse> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs); // one budget for all redirect hops and the body
  try {
    return await directHops(sb, profile, req, opts, signal);
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new UserError(`No answer from ${new URL(req.url).host} within ${timeoutMs / 1000}s.`, "timeout");
    throw e;
  }
}

async function directHops(sb: SiteBrowser, profile: SiteProfile, req: HttpRequest, opts: { credentials: "include" | "omit" }, signal: AbortSignal): Promise<HttpResponse> {
  if (!cachedUa) cachedUa = await (await sb.appPage()).evaluate(() => navigator.userAgent).catch(() => null);
  const t0 = Date.now();
  let url = req.url;
  let method = req.method;
  let body = req.body;
  for (let hop = 0; hop < 5; hop++) {
    const headers: Record<string, string> = { ...req.headers, ...(cachedUa ? { "user-agent": cachedUa } : {}) };
    if (opts.credentials === "include") {
      const cookies = await sb.ctx.cookies(url);
      if (cookies.length) headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
    headers.origin ??= new URL(profile.startUrl).origin;
    headers.referer ??= profile.startUrl;
    const res = await fetch(url, { method, headers, body, redirect: "manual", signal });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      const next = new URL(loc, url);
      if (next.host !== new URL(url).host) {
        const h: Record<string, string> = {};
        res.headers.forEach((v, k) => (h[k] = v));
        return { status: res.status, headers: h, text: "", finalUrl: next.toString(), truncated: false, ms: Date.now() - t0 };
      }
      url = next.toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    const h: Record<string, string> = {};
    res.headers.forEach((v, k) => (h[k] = v));
    const text = await res.text();
    return { status: res.status, headers: h, text: text.slice(0, MAX_BODY), truncated: text.length > MAX_BODY, finalUrl: url, ms: Date.now() - t0 };
  }
  throw new UserError("Too many redirects.", "network_error");
}
