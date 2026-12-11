/**
 * The call pipeline: guard -> build request -> session credentials -> rate limit -> send
 * (in-page or direct) -> retry on 401 / CSRF / 429 -> scrub -> fit -> audit.
 */
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import type { BrowserManager } from "../capture/browser.js";
import { UserError } from "../config.js";
import { profileFor } from "../learn/auth.js";
import { tryParseJson } from "../learn/schema.js";
import type { AuthProfile, JSONSchema, Operation, SiteProfile, SiteSpec } from "../types.js";
import { buildRequest, type CallArgs, type HttpRequest, type HttpResponse, sendDirect, sendInPage } from "./executor.js";
import { audit, auditUrl, checkHost, checkOperation, fitResult, RateLimiter, scrub, scrubHeaders } from "./guard.js";
import { LoginRequired, onLoginPage, SessionManager, UNSAFE } from "./session.js";

const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

export interface CallOptions {
  confirm?: boolean;
  dryRun?: boolean;
  skipValidation?: boolean;
}

export interface SendOptions {
  authProfile?: AuthProfile;
  credentials?: "include" | "omit";
  mode?: SiteProfile["executionMode"];
  /** Skip CSRF and retries; used by learn-time probes. */
  raw?: boolean;
}

/** Inferred schemas are drawn from few samples: drop enums/formats/examples before enforcing them. */
export function relax(schema: JSONSchema, dropRequired = false): JSONSchema {
  if (Array.isArray(schema)) return schema.map((s) => relax(s, dropRequired)) as any;
  if (!schema || typeof schema !== "object") return schema;
  const out: JSONSchema = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "enum" || k === "format" || k === "examples" || k === "maxLength") continue;
    if (k === "required" && dropRequired) continue;
    if (k === "properties") out[k] = Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, relax(pv as JSONSchema, dropRequired)]));
    else if (k === "items" || k === "anyOf" || k === "oneOf" || k === "allOf") out[k] = relax(v as JSONSchema, dropRequired);
    else if (k === "type") out[k] = v === "integer" ? "number" : Array.isArray(v) ? v.map((t) => (t === "integer" ? "number" : t)) : v;
    else out[k] = v;
  }
  return out;
}

export class Runner {
  readonly limiter = new RateLimiter();
  private ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  /** Keyed by the spec's own schema object (relax() makes a new one each time). */
  private compiled = [new WeakMap<object, any>(), new WeakMap<object, any>()];

  constructor(
    public browsers: BrowserManager,
    public sessions: SessionManager,
  ) {
    addFormats(this.ajv);
  }

  /** Validator for a relaxed copy of schema (dropRequired for request bodies). */
  private validator(schema: JSONSchema, dropRequired = false) {
    const cache = this.compiled[dropRequired ? 1 : 0];
    let v = cache.get(schema);
    if (!v) {
      const relaxed = relax(schema, dropRequired);
      try {
        v = this.ajv.compile(relaxed);
        this.ajv.removeSchema(relaxed); // Ajv would otherwise hold every schema it ever compiled
      } catch {
        v = () => true;
      }
      cache.set(schema, v);
    }
    return v;
  }

  /** Send one request with the live session's credentials. */
  async send(profile: SiteProfile, req: HttpRequest, opts: SendOptions = {}): Promise<HttpResponse> {
    const { sb } = await this.sessions.page(profile);
    const url = new URL(req.url);
    const ap = opts.authProfile;
    const mode = opts.mode ?? profile.executionMode;
    const transmit = async (r: HttpRequest) => {
      await this.limiter.take(url.host, profile.rateLimit);
      return mode === "direct" ? sendDirect(sb, profile, r, { credentials: opts.credentials ?? "include" }) : sendInPage(sb, r, { credentials: opts.credentials ?? "include" });
    };
    const handshake = async (fetchUrl: string, header: string) => {
      const res = await transmit({ method: "GET", url: new URL(fetchUrl, req.url).toString(), headers: { ...(await this.sessions.headersFor(profile, sb, url.host, ap)), [header]: "Fetch" } });
      const v = res.headers[header.toLowerCase()];
      return v && !/^(required|fetch)$/i.test(v) ? v : null;
    };
    const csrfRoot = ap?.csrf?.fetchUrl ?? (req.url.includes("/$") ? req.url.split("/$")[0] + "/" : new URL(".", req.url).toString());
    const prepare = async () => {
      const auth = await this.sessions.headersFor(profile, sb, url.host, ap);
      const headers = { ...req.headers, ...auth };
      if (ap?.staticHeaders?.accept && !req.headers.accept?.startsWith("application/json")) headers.accept = ap.staticHeaders.accept;
      if (!opts.raw && UNSAFE.has(req.method.toUpperCase()) && ap?.csrf) {
        const tok = await this.sessions.csrfToken(profile, sb, url.host, ap, handshake, csrfRoot);
        if (tok) headers[tok.header] = tok.value;
      }
      return { ...req, headers };
    };

    let res = await transmit(await prepare());
    if (opts.raw) return res;
    for (let attempt = 0; attempt < 3; attempt++) {
      const finalHost = new URL(res.finalUrl || req.url).host;
      if (finalHost !== url.host && onLoginPage(profile, res.finalUrl)) {
        await this.sessions.refresh(profile);
        res = await transmit(await prepare());
        if (onLoginPage(profile, res.finalUrl)) throw new LoginRequired(profile.name, `the API redirected to ${new URL(res.finalUrl).host}`);
        continue;
      }
      if (res.status === 401 && attempt === 0) {
        await this.sessions.refresh(profile);
        res = await transmit(await prepare());
        if (res.status === 401) throw new LoginRequired(profile.name, "the API answered 401 after a session refresh");
        continue;
      }
      if (res.status === 403 && /required/i.test(res.headers["x-csrf-token"] ?? "") && attempt < 2) {
        this.sessions.invalidateCsrf(profile.name, url.host, sb);
        const tok = await this.sessions.csrfToken(profile, sb, url.host, ap ?? { id: "", host: url.host, pathPrefix: "/", cookies: [], staticHeaders: {}, wireHeaders: [], csrf: { header: "x-csrf-token", source: "handshake" } }, handshake, csrfRoot);
        if (!tok) break;
        const p = await prepare();
        res = await transmit({ ...p, headers: { ...p.headers, [tok.header]: tok.value } });
        continue;
      }
      if (res.status === 429 && attempt < 2) {
        const ra = Number(res.headers["retry-after"]);
        const wait = Math.min(Number.isFinite(ra) ? ra * 1000 : 2000 * (attempt + 1), 30_000);
        await new Promise((r) => setTimeout(r, wait));
        res = await transmit(await prepare());
        continue;
      }
      break;
    }
    return res;
  }

  learnedHosts(spec: SiteSpec | null): Set<string> {
    return new Set((spec?.ops ?? []).map((o) => new URL(o.server).host));
  }

  preview(op: Operation, req: HttpRequest, ap: AuthProfile | undefined) {
    const sessionHeaders = [...(ap?.bearer ? [ap.bearer.header] : []), ...(ap?.wireHeaders ?? []), ...(ap?.csrf && UNSAFE.has(req.method) ? [ap.csrf.header] : [])];
    return {
      operation: op.opId,
      request: {
        method: req.method,
        url: req.url,
        headers: { ...req.headers, ...(ap?.staticHeaders ?? {}), ...Object.fromEntries(sessionHeaders.map((h) => [h, "<from live session>"])) },
        ...(req.body !== undefined ? { body: tryParseJson(req.body) ?? req.body } : {}),
      },
    };
  }

  async callOperation(profile: SiteProfile, spec: SiteSpec, op: Operation, args: CallArgs, opts: CallOptions = {}) {
    checkOperation(profile, op);
    if (op.requestBody && args.body !== undefined && !opts.skipValidation && !op.graphql) {
      const v = this.validator(op.requestBody.schema, true);
      if (!v(args.body)) throw new UserError(`Body does not match ${op.opId}'s learned schema: ${this.ajv.errorsText(v.errors, { dataVar: "body" })}. Fix it, or pass skipValidation: true if the schema is too narrow.`, "invalid_body");
    }
    const req = buildRequest(op, args);
    checkHost(profile, req.url, this.learnedHosts(spec));
    const ap = spec.authProfiles.find((a) => a.id === op.authProfile);
    if (opts.dryRun) return { dryRun: true, ...this.preview(op, req, ap) };
    if (op.destructive && !opts.confirm)
      return { needsConfirm: true, message: `${op.opId} is destructive. Nothing was sent. Check the request below, then call again with confirm: true.`, ...this.preview(op, req, ap) };
    const t0 = Date.now();
    let res: HttpResponse;
    try {
      res = await this.send(profile, req, { authProfile: ap });
    } catch (e) {
      audit(profile.name, { op: op.opId, method: req.method, url: auditUrl(req.url), error: (e as UserError).code ?? "error", ms: Date.now() - t0 });
      throw e;
    }
    return this.shape(profile, op, req, res, t0);
  }

  async rawRequest(profile: SiteProfile, spec: SiteSpec | null, input: { method: string; url: string; body?: unknown; headers?: Record<string, string> }, opts: CallOptions = {}) {
    const method = input.method.toUpperCase();
    const write = method !== "GET" && method !== "HEAD";
    if (write && !profile.writesEnabled) throw new UserError(`api_request with ${method} writes, and writes are off for ${profile.name}.`, "writes_disabled");
    checkHost(profile, input.url, this.learnedHosts(spec));
    const extra = Object.fromEntries(Object.entries(input.headers ?? {}).filter(([k]) => !/^(cookie|authorization|host)$/i.test(k)));
    const req: HttpRequest = {
      method,
      url: input.url,
      headers: { accept: "application/json, text/plain, */*", ...extra, ...(input.body !== undefined ? { "content-type": extra["content-type"] ?? "application/json" } : {}) },
      ...(input.body !== undefined ? { body: typeof input.body === "string" ? input.body : JSON.stringify(input.body) } : {}),
    };
    const ap = profileFor(spec?.authProfiles ?? [], req.url);
    const pseudo = { opId: "api_request", destructive: write } as Operation;
    if (opts.dryRun) return { dryRun: true, ...this.preview(pseudo, req, ap) };
    if ((method === "DELETE" || write) && !opts.confirm) return { needsConfirm: true, message: `api_request ${method} changes data. Nothing was sent. Call again with confirm: true.`, ...this.preview(pseudo, req, ap) };
    const t0 = Date.now();
    const res = await this.send(profile, req, { authProfile: ap });
    return this.shape(profile, pseudo, req, res, t0);
  }

  private shape(profile: SiteProfile, op: Operation, req: HttpRequest, res: HttpResponse, t0: number) {
    const ct = res.headers["content-type"] ?? "";
    const parsed = ct.includes("json") || /^\s*[[{]/.test(res.text) ? tryParseJson(res.text) : undefined;
    let drift: string[] | undefined;
    const schema = op.responses?.[String(res.status)]?.schema;
    if (parsed !== undefined && schema && op.observed?.samples) {
      const v = this.validator(schema);
      if (!v(parsed)) drift = (v.errors ?? []).slice(0, 5).map((e: any) => `${e.instancePath || "(root)"} ${e.message}`);
    }
    let nextPage: unknown;
    if (op.pagination?.nextField && parsed && typeof parsed === "object") {
      const p = parsed as any;
      for (const scope of [p, p.d, p.meta, p.pagination, p.paging, p.pageInfo, p.links]) if (scope && op.pagination.nextField in scope) nextPage = scope[op.pagination.nextField];
    }
    audit(profile.name, { op: op.opId, method: req.method, url: auditUrl(req.url), status: res.status, ms: Date.now() - t0, ...(drift ? { drift: drift.length } : {}) });
    const body = parsed !== undefined ? scrub(parsed) : scrub(res.text.length > 4000 && /html/i.test(ct) ? `${res.text.slice(0, 1000)}… (HTML, ${res.text.length} chars)` : res.text);
    const fitted = fitResult(body, profile.maxResultChars);
    return {
      operation: op.opId,
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: scrubHeaders(res.headers),
      data: fitted.data,
      ...(fitted.truncated ? { truncated: fitted.truncated } : {}),
      ...(nextPage != null ? { nextPage } : {}),
      ...(drift ? { drift: { note: "Response differs from the learned schema; the API may have changed. Consider re-learning.", errors: drift } } : {}),
    };
  }
}
