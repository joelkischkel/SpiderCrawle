import fs from "node:fs";
import { BrowserManager, snapshot } from "../capture/browser.js";
import { importHar } from "../capture/har.js";
import { defaultProfile, hostAllowed, listSites, loadProfile, saveProfile, sitePaths, sitesDir, UserError } from "../config.js";
import { analyze, inScope } from "../learn/analyze.js";
import { tryParseJson } from "../learn/schema.js";
import { joinSegs, templatePath } from "../learn/template.js";
import { Runner } from "../runtime/runner.js";
import { onLoginPage, SessionManager } from "../runtime/session.js";
import { loadSpec, writeSpec } from "../spec/openapi.js";
import { Store } from "../store/db.js";
import type { Operation, SiteProfile, SiteSpec } from "../types.js";

const OP_ID = /^[a-z0-9_]{1,56}$/;
const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
// ponytail: label heuristic for UI controls that destroy data or spend money; a miss means one click goes through unconfirmed.
const RISKY_CLICK = /\b(delete|remove|destroy|discard|erase|purge|revoke|deactivate|terminate|pay|purchase|buy|place order|checkout)\b/i;

export class App {
  readonly browsers = new BrowserManager();
  readonly sessions = new SessionManager(this.browsers);
  readonly runner = new Runner(this.browsers, this.sessions);
  private specs = new Map<string, SiteSpec | null>();
  onToolsChanged: () => void = () => {};

  // ---------------------------------------------------------------- state

  site(site?: string): string {
    if (site) return site;
    const all = listSites();
    if (all.length === 1) return all[0];
    throw new UserError(all.length ? `Pass site: one of ${all.join(", ")}.` : "No sites yet. Create one with site_init.", "site_required");
  }

  profile(site?: string): SiteProfile {
    return loadProfile(this.site(site));
  }

  spec(site: string): SiteSpec | null {
    if (!this.specs.has(site)) this.specs.set(site, loadSpec(site));
    return this.specs.get(site)!;
  }

  requireSpec(site: string): SiteSpec {
    const s = this.spec(site);
    if (!s) throw new UserError(`No spec for ${site} yet. Capture traffic, then run learn_analyze.`, "no_spec");
    return s;
  }

  op(site: string, opId: string): Operation {
    const op = this.requireSpec(site).ops.find((o) => o.opId === opId);
    if (!op) throw new UserError(`Unknown operation "${opId}" for ${site}. Use list_operations.`, "unknown_operation");
    return op;
  }

  /** Forget cached specs (after a write or an outside edit) and tell clients the tool list changed. */
  reload(site?: string) {
    if (site) this.specs.delete(site);
    else this.specs.clear();
    this.onToolsChanged();
  }

  async saveSpec(spec: SiteSpec) {
    const r = await writeSpec(spec);
    this.reload(spec.site);
    return r;
  }

  /** Operations that get a tool: enabled, and writes only when the site allows them. */
  visibleOps(site: string): Operation[] {
    const spec = this.spec(site);
    if (!spec) return [];
    const profile = loadProfile(site);
    return spec.ops.filter((o) => o.enabled && (o.crud.readOnly || profile.writesEnabled));
  }

  watch() {
    const dir = sitesDir();
    fs.mkdirSync(dir, { recursive: true });
    let timer: NodeJS.Timeout | null = null;
    try {
      fs.watch(dir, { recursive: true }, (_ev, file) => {
        if (!file || !/(openapi\.yaml|profile\.json)$/.test(String(file))) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => this.reload(), 300);
      });
    } catch {
      /* recursive watch unsupported: reloads still happen on our own writes */
    }
  }

  async shutdown() {
    await this.browsers.closeAll();
  }

  // ---------------------------------------------------------------- sites

  siteInit(a: { site: string; startUrl: string; apiHosts?: string[]; browserMode?: "persistent" | "cdp"; cdpUrl?: string; executionMode?: "in-page" | "direct" }) {
    let url: URL;
    try {
      url = new URL(a.startUrl);
    } catch {
      throw new UserError(`startUrl is not a URL: ${a.startUrl}`);
    }
    sitePaths(a.site);
    const existing = fs.existsSync(sitePaths(a.site).profile) ? loadProfile(a.site) : null;
    const p: SiteProfile = existing ?? defaultProfile(a.site, url.toString());
    p.startUrl = url.toString();
    if (a.apiHosts?.length) p.apiHosts = [...new Set([url.host, ...a.apiHosts])];
    if (a.browserMode) p.browser.mode = a.browserMode;
    if (a.cdpUrl) p.browser.cdpUrl = a.cdpUrl;
    if (a.executionMode) p.executionMode = a.executionMode;
    saveProfile(p);
    this.reload(a.site);
    return {
      site: a.site,
      created: !existing,
      profile: p,
      next: "Call capture_start, sign in in the window that opens if needed, then click through the app: list, open, create, edit and delete one test object per resource. Then capture_stop and learn_analyze.",
    };
  }

  siteConfigure(a: { site?: string; writesEnabled?: boolean; apiHosts?: string[]; executionMode?: "in-page" | "direct"; runtimeHeadless?: boolean; typedToolsMax?: number; rateLimitPerSecond?: number; maxResultChars?: number; browserMode?: "persistent" | "cdp"; cdpUrl?: string }) {
    const p = this.profile(a.site);
    if (a.writesEnabled !== undefined) p.writesEnabled = a.writesEnabled;
    if (a.apiHosts) p.apiHosts = [...new Set([new URL(p.startUrl).host, ...a.apiHosts])];
    if (a.executionMode) p.executionMode = a.executionMode;
    if (a.runtimeHeadless !== undefined) p.browser.runtimeHeadless = a.runtimeHeadless;
    if (a.typedToolsMax !== undefined) p.typedToolsMax = a.typedToolsMax;
    if (a.rateLimitPerSecond !== undefined) p.rateLimit = { perSecond: a.rateLimitPerSecond, burst: Math.max(1, Math.ceil(a.rateLimitPerSecond * 2)) };
    if (a.maxResultChars !== undefined) p.maxResultChars = a.maxResultChars;
    if (a.browserMode) p.browser.mode = a.browserMode;
    if (a.cdpUrl) p.browser.cdpUrl = a.cdpUrl;
    saveProfile(p);
    this.reload(p.name);
    return { site: p.name, profile: p };
  }

  siteList() {
    return listSites().map((s) => {
      const p = loadProfile(s);
      const spec = this.spec(s);
      return {
        site: s,
        startUrl: p.startUrl,
        writesEnabled: p.writesEnabled,
        operations: spec?.ops.length ?? 0,
        enabled: spec?.ops.filter((o) => o.enabled).length ?? 0,
        browserOpen: !!this.browsers.current(s),
        capturing: !!this.browsers.current(s)?.capture,
      };
    });
  }

  // ---------------------------------------------------------------- capture

  async captureStart(a: { site?: string; label?: string }) {
    const profile = this.profile(a.site);
    const sb = await this.browsers.get(profile, { headed: true });
    if (sb.capture) return { site: profile.name, alreadyCapturing: true, captureId: sb.capture.id, recorded: sb.capture.count };
    const store = new Store(sitePaths(profile.name).db);
    const id = store.startCapture(a.label ?? null);
    sb.capture = { id, label: a.label ?? null, store, count: 0 };
    const page = await sb.appPage();
    const login = onLoginPage(profile, page.url());
    return {
      site: profile.name,
      captureId: id,
      recording: `xhr/fetch calls to ${profile.apiHosts.join(", ")}`,
      pageUrl: page.url(),
      ...(login ? { loginRequired: "The window shows a sign-in page. Sign in there yourself; recording continues." } : {}),
      next: "Use the app in the browser window, or drive it yourself with browse (snapshot, then click/fill by ref). To see every verb, create, edit and delete one test object per resource. Call capture_stop when done.",
    };
  }

  captureStop(a: { site?: string }) {
    const site = this.site(a.site);
    const sb = this.browsers.current(site);
    if (!sb?.capture) throw new UserError(`No capture running for ${site}.`, "not_capturing");
    const cap = sb.capture;
    sb.capture = null;
    cap.store.stopCapture(cap.id);
    const exs = cap.store.index({ captureId: cap.id });
    const scripts = cap.store.index({ captureId: cap.id, scripts: true }).length;
    cap.store.close();
    const { apiHosts } = loadProfile(site);
    const otherHosts = new Map<string, number>();
    let noise = 0;
    const counts = new Map<string, { n: number; statuses: Set<number>; ui: Set<string> }>();
    for (const e of exs) {
      if (!inScope(e, apiHosts)) {
        if (hostAllowed(e.host, apiHosts)) noise++;
        else otherHosts.set(e.host, (otherHosts.get(e.host) ?? 0) + 1);
        continue;
      }
      const k = `${e.method} ${e.host}${joinSegs(templatePath(e.path).segs)}`;
      const c = counts.get(k) ?? { n: 0, statuses: new Set(), ui: new Set() };
      c.n++;
      c.statuses.add(e.status);
      if (e.uiContext) c.ui.add(e.uiContext);
      counts.set(k, c);
    }
    return {
      site,
      captureId: cap.id,
      exchanges: exs.length,
      endpoints: [...counts.entries()].sort((x, y) => y[1].n - x[1].n).map(([endpoint, c]) => ({ endpoint, calls: c.n, statuses: [...c.statuses], ui: [...c.ui].slice(0, 3) })),
      ...(otherHosts.size ? { otherHosts: [...otherHosts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 20).map(([host, calls]) => ({ host, calls })) } : {}),
      ...(noise ? { noiseCalls: noise } : {}),
      ...(scripts ? { scriptsKept: scripts } : {}),
      next: "Run learn_analyze to build the spec. Everything was recorded: to learn otherHosts too, add them with site_configure(apiHosts); to learn noiseCalls (analytics/telemetry paths), pass includeNoise: true.",
    };
  }

  captureList(a: { site?: string }) {
    const site = this.site(a.site);
    const running = this.browsers.current(site)?.capture?.id;
    if (!fs.existsSync(sitePaths(site).db)) return { site, captures: [] };
    const store = new Store(sitePaths(site).db);
    try {
      const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);
      return { site, captures: store.captures().map((c) => ({ ...c, started: iso(c.started), stopped: iso(c.stopped), ...(c.id === running ? { running: true } : {}) })) };
    } finally {
      store.close();
    }
  }

  captureDrop(a: { site?: string; captureIds: number[]; confirm?: boolean }) {
    const site = this.site(a.site);
    if (a.captureIds.includes(this.browsers.current(site)?.capture?.id ?? -1)) throw new UserError("That capture is still running. Stop it with capture_stop first.", "capturing");
    const store = new Store(sitePaths(site).db);
    try {
      const drop = store.captures().filter((c) => a.captureIds.includes(c.id));
      if (!drop.length) throw new UserError(`No captures ${a.captureIds.join(", ")} for ${site}. See capture_list.`, "unknown_capture");
      if (!a.confirm) return { site, needsConfirm: true, message: "This deletes the recorded traffic for good. Call again with confirm: true.", captures: drop };
      const exchanges = store.dropCaptures(drop.map((c) => c.id));
      return { site, dropped: drop.map((c) => c.id), exchangesDeleted: exchanges, next: "Run learn_analyze again: schemas are rebuilt from the remaining traffic. Operations seen only in the dropped captures stay in the spec with their review state." };
    } finally {
      store.close();
    }
  }

  captureImportHar(a: { site?: string; path: string }) {
    const profile = this.profile(a.site);
    const store = new Store(sitePaths(profile.name).db);
    try {
      return { site: profile.name, ...importHar(a.path, store), next: "Run learn_analyze to build the spec." };
    } finally {
      store.close();
    }
  }

  /** Let the model drive the site's browser: the capture (if running) records what its actions trigger. */
  async browse(a: { site?: string; action: "snapshot" | "goto" | "click" | "fill" | "select" | "press" | "back"; ref?: number; url?: string; value?: string; key?: string; confirm?: boolean }) {
    const profile = this.profile(a.site);
    const sb = await this.browsers.get(profile);
    const page = await sb.appPage();
    const target = async () => {
      if (a.ref == null) throw new UserError(`${a.action} needs ref, an element number from the last snapshot.`);
      const loc = page.locator(`[data-wab-ref="${a.ref}"]`).first();
      if (!(await loc.count())) throw new UserError(`No element ${a.ref} on the page any more. Take a new snapshot.`, "stale_ref");
      return loc;
    };
    switch (a.action) {
      case "snapshot":
        break;
      case "goto": {
        const u = new URL(a.url ?? "", page.url());
        if (!hostAllowed(u.host, profile.apiHosts)) throw new UserError(`${u.host} is not one of the site's hosts (${profile.apiHosts.join(", ")}).`, "host_not_allowed");
        await page.goto(u.toString(), { waitUntil: "domcontentloaded", timeout: 45_000 });
        break;
      }
      case "click": {
        const loc = await target();
        const label = await loc.evaluate((e: any) => e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || e.value || "");
        if (RISKY_CLICK.test(label) && !a.confirm) {
          return { site: profile.name, notClicked: true, ref: a.ref, label: String(label).trim().slice(0, 80), message: "This control looks destructive or spends money. Click only a test object you created, and pass confirm: true." };
        }
        await loc.click({ timeout: 10_000 });
        break;
      }
      case "fill": {
        const loc = await target();
        if ((await loc.getAttribute("type"))?.toLowerCase() === "password") throw new UserError("This server never types passwords. Ask the user to sign in in the browser window (session_login).", "password_field");
        await loc.fill(a.value ?? "", { timeout: 10_000 });
        break;
      }
      case "select":
        await (await target()).selectOption(a.value ?? "", { timeout: 10_000 });
        break;
      case "press":
        if (!a.key) throw new UserError("press needs key, e.g. Enter.");
        if (a.ref != null) await (await target()).press(a.key, { timeout: 10_000 });
        else await page.keyboard.press(a.key);
        break;
      case "back":
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
        break;
    }
    await sb.settle();
    const snap = await snapshot(page);
    return {
      site: profile.name,
      ...(sb.capture ? { recording: true, recorded: sb.capture.count } : { recording: false }),
      ...(onLoginPage(profile, snap.url) ? { loginRequired: "Sign-in page: ask the user to sign in in the browser window. Never type their password." } : {}),
      ...snap,
    };
  }

  // ---------------------------------------------------------------- learn & review

  async learnAnalyze(a: { site?: string; fetchMetadata?: boolean; introspect?: boolean; minimizeHeaders?: boolean; includeNoise?: boolean; discoverSpecs?: boolean }) {
    const profile = this.profile(a.site);
    const store = new Store(sitePaths(profile.name).db);
    try {
      if (!store.count()) throw new UserError(`No traffic captured for ${profile.name}. Run capture_start / capture_stop or capture_import_har first.`, "no_traffic");
      const { summary } = await analyze(profile, store, this.runner, a);
      this.reload(profile.name);
      return { site: profile.name, ...summary, next: "Review with spec_review. Reads are enabled, writes are not: enable write operations with spec_set_enabled and the site with site_configure(writesEnabled: true)." };
    } finally {
      store.close();
    }
  }

  specReview(a: { site?: string; filter?: string; opId?: string }) {
    const site = this.site(a.site);
    const spec = this.requireSpec(site);
    const profile = loadProfile(site);
    if (a.opId) {
      const op = this.op(site, a.opId);
      return { site, operation: this.describeOp(site, op), samples: this.samples(site, op) };
    }
    const f = a.filter?.toLowerCase();
    const ops = spec.ops.filter((o) => !f || `${o.opId} ${o.path} ${o.crud.resource} ${o.summary} ${o.uiContext.join(" ")}`.toLowerCase().includes(f));
    return {
      site,
      writesEnabled: profile.writesEnabled,
      toolMode: this.visibleOps(site).length <= profile.typedToolsMax ? "typed tools per operation" : "discovery tools (list/describe/call_operation)",
      operations: ops.map((o) => ({
        opId: o.opId,
        enabled: o.enabled,
        risk: o.crud.readOnly ? "read" : o.destructive ? "DESTRUCTIVE" : "write",
        role: o.crud.role,
        endpoint: `${o.method} ${new URL(o.server).host}${o.path}`,
        samples: o.observed.samples,
        source: o.observed.source,
        ...(o.uiContext.length ? { ui: o.uiContext } : {}),
      })),
      authProfiles: spec.authProfiles.map((ap) => ({ id: ap.id, host: ap.host, bearer: ap.bearer ?? null, cookies: ap.cookies, csrf: ap.csrf ?? null, staticHeaders: ap.staticHeaders, sessionHeaders: ap.wireHeaders })),
      hint: "Pass opId for samples of one operation. Rename or describe with spec_update_operation.",
    };
  }

  private samples(site: string, op: Operation) {
    if (!fs.existsSync(sitePaths(site).db)) return [];
    const store = new Store(sitePaths(site).db);
    try {
      const host = new URL(op.server).host;
      const re = new RegExp(`^${op.path.split(/\{[^}]+\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}$`);
      const clip = (s: string | null) => {
        if (s == null) return null;
        const j = tryParseJson(s);
        const t = j !== undefined ? JSON.stringify(j) : s;
        return t.length > 1500 ? t.slice(0, 1500) + "…" : t;
      };
      const ids = store
        .index({ hosts: [host], method: op.method })
        .filter((e) => re.test(safeDecode(e.path)) || re.test(e.path))
        .slice(-2)
        .map((e) => e.id);
      return store
        .exchanges({ ids })
        .map((e) => ({
          url: e.url,
          status: e.status,
          ui: e.uiContext,
          requestBody: clip(e.reqBody),
          responseBody: clip(e.respBody),
          ...(e.reqBinary || e.respBinary ? { base64: [...(e.reqBinary ? ["requestBody"] : []), ...(e.respBinary ? ["responseBody"] : [])] } : {}),
        }));
    } catch {
      return [];
    } finally {
      store.close();
    }
  }

  async specSetEnabled(a: { site?: string; opIds: string[]; enabled: boolean }) {
    const site = this.site(a.site);
    const spec = this.requireSpec(site);
    const changed: string[] = [];
    // look every id up before changing any, so a bad id changes nothing
    for (const op of a.opIds.map((id) => this.op(site, id))) {
      if (op.enabled !== a.enabled) changed.push(op.opId);
      op.enabled = a.enabled;
    }
    await this.saveSpec(spec);
    const profile = loadProfile(site);
    const writes = spec.ops.filter((o) => a.opIds.includes(o.opId) && !o.crud.readOnly);
    return {
      site,
      changed,
      enabled: a.enabled,
      ...(a.enabled && writes.length && !profile.writesEnabled ? { note: "These operations write; they stay unavailable until site_configure(writesEnabled: true)." } : {}),
    };
  }

  async specUpdateOperation(a: { site?: string; opId: string; newId?: string; summary?: string; description?: string; destructive?: boolean }) {
    const site = this.site(a.site);
    const spec = this.requireSpec(site);
    const op = this.op(site, a.opId);
    op.locked ??= {};
    if (a.newId && a.newId !== op.opId) {
      if (!OP_ID.test(a.newId)) throw new UserError("newId must be lowercase snake_case, max 56 chars.");
      if (spec.ops.some((o) => o.opId === a.newId)) throw new UserError(`Operation ${a.newId} already exists.`);
      op.opId = a.newId;
      op.locked.name = true;
    }
    if (a.summary !== undefined || a.description !== undefined) {
      if (a.summary !== undefined) op.summary = a.summary;
      if (a.description !== undefined) op.description = a.description;
      op.locked.description = true;
    }
    if (a.destructive !== undefined) {
      op.destructive = a.destructive;
      op.locked.destructive = true;
    }
    await this.saveSpec(spec);
    return { site, operation: this.describeOp(site, op) };
  }

  // ---------------------------------------------------------------- session

  async sessionStatus(a: { site?: string; probe?: boolean }) {
    const profile = this.profile(a.site);
    const spec = this.spec(profile.name);
    const out: Record<string, unknown> = { site: profile.name, ...(await this.sessions.describe(profile, spec?.authProfiles ?? [])) };
    if (a.probe) {
      const op = this.visibleOps(profile.name).find((o) => o.crud.readOnly && !o.graphql && !o.params.some((p) => p.required) && (o.crud.role === "list" || o.crud.role === "get"));
      if (!op) out.probe = "No enabled read operation without required parameters to probe with.";
      else {
        try {
          const r = await this.runner.callOperation(profile, spec!, op, {}, {});
          out.probe = { operation: op.opId, status: (r as any).status, ok: (r as any).ok };
          out.loggedIn = (r as any).ok;
        } catch (e) {
          out.probe = { operation: op.opId, error: (e as UserError).code ?? "error", message: (e as Error).message };
          out.loggedIn = false;
        }
      }
    }
    return out;
  }

  async sessionLogin(a: { site?: string; waitSeconds?: number }) {
    const profile = this.profile(a.site);
    const sb = await this.browsers.get(profile, { headed: true });
    const page = await sb.appPage();
    const deadline = Date.now() + Math.min(a.waitSeconds ?? 0, 300) * 1000;
    let login = onLoginPage(profile, page.url());
    while (login && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const p = sb.ctx.pages().find((x) => !x.isClosed());
      login = !p || onLoginPage(profile, p.url());
    }
    return {
      site: profile.name,
      window: sb.headed ? "open (headed)" : "headless (WAB_HEADLESS=1)",
      onLoginPage: login,
      message: login ? "Sign in in the browser window (MFA included). Then call session_status with probe: true." : "The app page is open and not on a sign-in page. Check with session_status(probe: true).",
    };
  }

  // ---------------------------------------------------------------- runtime

  listOperations(a: { site?: string; filter?: string; includeDisabled?: boolean }) {
    const sites = a.site ? [a.site] : listSites();
    const f = a.filter?.toLowerCase();
    return sites.flatMap((site) =>
      (a.includeDisabled ? this.spec(site)?.ops ?? [] : this.visibleOps(site))
        .filter((o) => !f || `${o.opId} ${o.crud.resource} ${o.summary} ${o.path}`.toLowerCase().includes(f))
        .map((o) => ({ site, opId: o.opId, summary: o.summary, role: o.crud.role, risk: o.crud.readOnly ? "read" : o.destructive ? "destructive" : "write", ...(a.includeDisabled ? { enabled: o.enabled } : {}) })),
    );
  }

  describeOp(site: string, op: Operation) {
    const example = (s: any): any => {
      if (!s || typeof s !== "object") return undefined;
      if (s.examples?.length) return s.examples[0];
      if (s.enum?.length) return s.enum[0];
      if (s.type === "object" || s.properties) return Object.fromEntries(Object.entries(s.properties ?? {}).slice(0, 25).map(([k, v]) => [k, example(v)]));
      if (s.type === "array") return [example(s.items)].filter((x) => x !== undefined);
      return undefined;
    };
    const ok = Object.entries(op.responses).find(([c]) => c.startsWith("2"));
    return {
      site,
      opId: op.opId,
      summary: op.summary,
      description: op.description,
      endpoint: `${op.method} ${op.server}${op.path}`,
      role: op.crud.role,
      risk: op.crud.readOnly ? "read" : op.destructive ? "destructive (needs confirm: true)" : "write",
      enabled: op.enabled,
      params: op.params.map((p) => ({ name: p.name, in: p.in, required: p.required, schema: p.schema, ...(p.description ? { description: p.description } : {}) })),
      ...(op.requestBody ? { body: { contentType: op.requestBody.contentType, required: op.requestBody.required, schema: op.requestBody.schema, example: example(op.requestBody.schema) } } : {}),
      ...(op.graphql ? { graphql: { operationType: op.graphql.operationType, query: op.graphql.query, ...(op.graphql.recoveredQuery ? { recoveredQuery: op.graphql.recoveredQuery } : {}), body: "the variables object" } } : {}),
      ...(ok?.[1].schema ? { responseSchema: ok[1].schema } : {}),
      ...(op.pagination ? { pagination: op.pagination } : {}),
      ...(op.idFlow.length ? { idFlow: op.idFlow } : {}),
      ...(op.ifMatch ? { ifMatch: "Pass ifMatch with the ETag from a previous get to avoid overwriting concurrent changes." } : {}),
      observed: op.observed,
    };
  }

  async callOperation(a: { site?: string; opId: string; params?: Record<string, unknown>; body?: unknown; confirm?: boolean; dryRun?: boolean; ifMatch?: string; skipValidation?: boolean }) {
    const site = this.site(a.site);
    const profile = loadProfile(site);
    const spec = this.requireSpec(site);
    const op = this.op(site, a.opId);
    return this.runner.callOperation(profile, spec, op, { params: a.params, body: a.body, ifMatch: a.ifMatch }, { confirm: a.confirm, dryRun: a.dryRun, skipValidation: a.skipValidation });
  }

  async apiRequest(a: { site?: string; method: string; url?: string; path?: string; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string>; confirm?: boolean; dryRun?: boolean }) {
    const site = this.site(a.site);
    const profile = loadProfile(site);
    const spec = this.spec(site);
    let url: URL;
    if (a.url) url = new URL(a.url);
    else if (a.path) {
      const base = spec?.ops[0]?.server ?? new URL(profile.startUrl).origin;
      url = new URL(a.path, base);
    } else throw new UserError("Pass url, or path (relative to the main learned host).");
    for (const [k, v] of Object.entries(a.query ?? {})) url.searchParams.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    return this.runner.rawRequest(profile, spec, { method: a.method, url: url.toString(), body: a.body, headers: a.headers }, { confirm: a.confirm, dryRun: a.dryRun });
  }
}
