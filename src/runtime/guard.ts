import fs from "node:fs";
import { isSecretHeader, isSecretKey, JWT_RE } from "../capture/redact.js";
import { hostAllowed, sitePaths, UserError } from "../config.js";
import { findItemsArray } from "../learn/schema.js";
import type { Operation, SiteProfile } from "../types.js";

// ---------------------------------------------------------------- policy

export function checkOperation(profile: SiteProfile, op: Operation) {
  if (!op.enabled) throw new UserError(`${op.opId} is disabled. Enable it after review with spec_set_enabled.`, "disabled");
  if (!op.crud.readOnly && !profile.writesEnabled)
    throw new UserError(`${op.opId} writes, and writes are off for ${profile.name}. Turn them on with site_configure(writesEnabled: true) once the spec is reviewed.`, "writes_disabled");
}

export function checkHost(profile: SiteProfile, url: string, learnedHosts: Set<string>) {
  const host = new URL(url).host;
  if (!learnedHosts.has(host) && !hostAllowed(host, profile.apiHosts)) throw new UserError(`Host ${host} is not a learned or allowlisted host for ${profile.name}.`, "host_not_allowed");
}

// ---------------------------------------------------------------- rate limit

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; last: number }>();

  async take(host: string, cfg: { perSecond: number; burst: number }) {
    for (;;) {
      const now = Date.now();
      const b = this.buckets.get(host) ?? { tokens: cfg.burst, last: now };
      b.tokens = Math.min(cfg.burst, b.tokens + ((now - b.last) / 1000) * cfg.perSecond);
      b.last = now;
      this.buckets.set(host, b);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return;
      }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - b.tokens) / cfg.perSecond) * 1000)));
    }
  }
}

// ---------------------------------------------------------------- audit

export function audit(site: string, entry: Record<string, unknown>) {
  try {
    fs.appendFileSync(sitePaths(site).audit, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    /* audit must never break a call */
  }
}

/** URL for logs: path plus query parameter names, no values. */
export function auditUrl(url: string): string {
  const u = new URL(url);
  const keys = [...new Set([...u.searchParams.keys()])];
  return `${u.host}${u.pathname}${keys.length ? `?${keys.map((k) => `${k}=…`).join("&")}` : ""}`;
}

// ---------------------------------------------------------------- result hygiene

export function scrub(v: any, depth = 0): any {
  if (depth > 50) return v;
  if (typeof v === "string") return v.replace(JWT_RE, "[redacted:jwt]");
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) out[k] = isSecretKey(k) && typeof x === "string" ? "[redacted]" : scrub(x, depth + 1);
    return out;
  }
  return v;
}

const KEEP_HEADERS = new Set(["content-type", "location", "etag", "retry-after", "x-total-count", "link", "content-range", "odata-version", "dataserviceversion"]);
export function scrubHeaders(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).filter(([k]) => KEEP_HEADERS.has(k.toLowerCase()) && !isSecretHeader(k)));
}

function shapeOf(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0], depth + 1)] : [];
  if (v && typeof v === "object") {
    if (depth > 3) return "object";
    return Object.fromEntries(Object.entries(v).slice(0, 40).map(([k, x]) => [k, shapeOf(x, depth + 1)]));
  }
  return v === null ? "null" : typeof v;
}

/** Fit a parsed result into maxChars, keeping as many list items as fit plus the item shape. */
export function fitResult(data: unknown, maxChars: number): { data: unknown; truncated?: Record<string, unknown> } {
  const size = (x: unknown) => JSON.stringify(x)?.length ?? 0;
  if (size(data) <= maxChars) return { data };
  const arr = findItemsArray(data);
  if (arr && arr.items.length) {
    const total = arr.items.length;
    let lo = 0;
    let hi = total;
    const withItems = (n: number) => {
      if (!arr.path) return arr.items.slice(0, n);
      const clone = structuredClone(data) as any;
      const keys = arr.path.split(".");
      let cur = clone;
      for (const k of keys.slice(0, -1)) cur = cur[k];
      cur[keys[keys.length - 1]] = arr.items.slice(0, n);
      return clone;
    };
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(withItems(mid)) <= maxChars - 600) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) return { data: withItems(lo), truncated: { reason: "result too large", totalItems: total, shownItems: lo, itemsAt: arr.path || "(root)", itemShape: shapeOf(arr.items[0]), hint: "Use pagination or filter parameters to narrow the result." } };
  }
  const text = JSON.stringify(data);
  return { data: text.slice(0, maxChars - 800) + "…", truncated: { reason: "result too large", totalChars: text.length, shape: shapeOf(data) } };
}
