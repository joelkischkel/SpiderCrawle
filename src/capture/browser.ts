import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright";
import { hostAllowed, sitePaths, UserError } from "../config.js";
import { Store } from "../store/db.js";
import type { SiteProfile } from "../types.js";
import { isSecretHeader, redactHeaders, redactUrl, storeBody } from "./redact.js";

const RESPONSE_CAP = 1_000_000;
/** Bundles are large; they are kept whole (once per URL) for the bundle scan. */
const SCRIPT_CAP = 10_000_000;

const STATIC = new Set(["stylesheet", "image", "media", "font", "texttrack", "manifest"]);

/**
 * What a capture records: every request on any host except static assets and page loads, so
 * learn_analyze can change scope (API hosts, noise) later without capturing again. Form POSTs
 * (document) are kept, and scripts, which learn_analyze scans for endpoints never called.
 */
export const capturable = (resourceType: string, method: string) => !STATIC.has(resourceType) && !(resourceType === "document" && method.toUpperCase() === "GET");

const UI_HOOK = `(() => {
  if (window.__wabHooked) return; window.__wabHooked = true;
  const describe = (t) => {
    const el = (t && t.closest && t.closest('button,a,[role=button],[role=menuitem],[role=tab],[role=option],input[type=submit],input[type=button],summary,label')) || t;
    if (!el) return '';
    const txt = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || el.innerText || el.value || '';
    return String(txt).replace(/\\s+/g, ' ').trim().slice(0, 80);
  };
  const send = (text) => { try { text && window.__wabUi && window.__wabUi(text); } catch (e) {} };
  document.addEventListener('click', (e) => send(describe(e.target)), true);
  document.addEventListener('submit', (e) => { const b = e.submitter || e.target; send(describe(b) || 'submit form'); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') send('Enter in ' + (e.target.name || e.target.placeholder || 'input')); }, true);
})();`;

/**
 * Numbers the page's visible interactive elements (data-wab-ref) so browse can act on them.
 * A string, not a function: tsx/esbuild name helpers would break inside page.evaluate.
 * ponytail: top document only, no iframes or shadow DOM; add when a site needs them.
 */
const SNAPSHOT = `(() => {
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=switch],[onclick],[contenteditable=""],[contenteditable=true]';
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  document.querySelectorAll('[data-wab-ref]').forEach((e) => e.removeAttribute('data-wab-ref'));
  const elements = [];
  for (const el of document.querySelectorAll(SEL)) {
    if (elements.length >= 200) break;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || el.disabled || getComputedStyle(el).visibility === 'hidden') continue;
    const ref = elements.length + 1;
    el.setAttribute('data-wab-ref', String(ref));
    const type = (el.getAttribute('type') || '').toLowerCase();
    const e = { ref, tag: el.tagName.toLowerCase() };
    if (el.getAttribute('role')) e.role = el.getAttribute('role');
    if (type) e.type = type;
    e.label = clean(el.getAttribute('aria-label') || el.getAttribute('title') || (el.labels && el.labels[0] && el.labels[0].innerText) || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || (type !== 'password' && el.value));
    if (el.name) e.name = el.name;
    if ('value' in el && el.tagName !== 'BUTTON' && type !== 'password' && el.value) e.value = clean(el.value);
    if (el.tagName === 'SELECT') e.options = [...el.options].slice(0, 30).map((o) => clean(o.text));
    if (el.href) e.href = el.origin === location.origin ? el.pathname + el.search + el.hash : el.href;
    elements.push(e);
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n\\s*\\n+/g, '\\n').slice(0, 4000);
  return { url: location.href, title: document.title, elements, text };
})()`;

export type PageSnapshot = { url: string; title: string; elements: Array<Record<string, unknown>>; text: string };

export function snapshot(page: Page): Promise<PageSnapshot> {
  return page.evaluate(SNAPSHOT);
}

interface ActiveCapture {
  id: number;
  label: string | null;
  store: Store;
  count: number;
}

/** One live browser context per site: the logged-in session everything else runs through. */
export class SiteBrowser {
  readonly lastUi = new WeakMap<Page, { text: string; ts: number }>();
  /** Latest values of secret and custom headers seen on the wire, keyed `host|header`. Memory only. */
  readonly wire = new Map<string, { value: string; ts: number }>();
  capture: ActiveCapture | null = null;
  suppress = 0;
  inflight = 0;

  constructor(
    public profile: SiteProfile,
    public ctx: BrowserContext,
    public headed: boolean,
    private cdpBrowser: Browser | null,
  ) {}

  get isCdp() {
    return this.cdpBrowser != null;
  }

  async install() {
    await this.ctx.exposeBinding("__wabUi", ({ page }, text: string) => {
      if (page) this.lastUi.set(page, { text: String(text).slice(0, 80), ts: Date.now() });
    });
    await this.ctx.addInitScript(UI_HOOK);
    for (const p of this.ctx.pages()) await p.evaluate(UI_HOOK).catch(() => {});
    this.ctx.on("request", () => this.inflight++);
    this.ctx.on("requestfailed", () => (this.inflight = Math.max(0, this.inflight - 1)));
    this.ctx.on("requestfinished", (req) => {
      this.inflight = Math.max(0, this.inflight - 1);
      void this.onRequest(req).catch(() => {});
    });
    this.ctx.on("response", (res) => {
      // SAP-style CSRF tokens come back on a response header; remember the latest one per host.
      const tok = res.headers()["x-csrf-token"];
      if (tok && !/^(required|fetch)$/i.test(tok)) {
        try {
          this.wire.set(`${new URL(res.url()).host}|x-csrf-token`, { value: tok, ts: Date.now() });
        } catch {}
      }
    });
  }

  private async onRequest(req: Request) {
    if (!capturable(req.resourceType(), req.method())) return;
    const url = new URL(req.url());
    // live headers are harvested for the site's own hosts only; the capture takes every host
    const own = hostAllowed(url.host, this.profile.apiHosts);
    if (!own && !this.capture) return;
    const headers = await req.allHeaders();
    if (own) {
      for (const [k, v] of Object.entries(headers)) {
        const n = k.toLowerCase();
        if (n === "cookie" || n.startsWith(":")) continue;
        if (isSecretHeader(n) && /^(fetch|required)$/i.test(v)) continue;
        this.wire.set(`${url.host}|${n}`, { value: v, ts: Date.now() });
      }
    }
    const cap = this.capture;
    if (!cap || this.suppress > 0) return;
    const script = req.resourceType() === "script";
    if (script && cap.store.hasScript(redactUrl(req.url()))) return;
    const limit = script ? SCRIPT_CAP : RESPONSE_CAP;
    const res = await req.response();
    let page: Page | null = null;
    try {
      page = req.frame().page();
    } catch {}
    const ui = page ? this.lastUi.get(page) : undefined;
    let buf: Buffer | null = null;
    try {
      buf = res ? await res.body() : null;
    } catch {
      /* redirects and aborted responses have no body */
    }
    const respHeaders = res ? await res.allHeaders() : {};
    const reqBody = storeBody(req.postDataBuffer(), headers["content-type"] ?? "");
    const respBody = storeBody(buf?.subarray(0, limit), respHeaders["content-type"] ?? "");
    cap.store.insertExchange({
      captureId: cap.id,
      ts: Date.now(),
      method: req.method(),
      url: redactUrl(req.url()),
      host: url.host,
      path: url.pathname,
      reqHeaders: redactHeaders(headers),
      reqBody: reqBody.body,
      reqBinary: reqBody.binary,
      status: res?.status() ?? 0,
      respHeaders: redactHeaders(respHeaders),
      respBody: respBody.body,
      respBinary: respBody.binary,
      respTruncated: !!buf && buf.length > limit,
      pageUrl: page ? redactUrl(page.url()) : null,
      uiContext: ui && Date.now() - ui.ts < 8000 ? ui.text : null,
      resourceType: req.resourceType(),
    });
    cap.count++;
  }

  /**
   * Wait until no request has been in flight for 500 ms, so the calls an action triggered are recorded.
   * ponytail: capped at maxMs because long-polling never goes quiet.
   */
  async settle(maxMs = 8000) {
    const end = Date.now() + maxMs;
    await new Promise((r) => setTimeout(r, 150));
    let quietSince = Date.now();
    while (Date.now() < end) {
      if (this.inflight > 0) quietSince = Date.now();
      else if (Date.now() - quietSince >= 500) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** A tab on the app's origin, opened at startUrl when none exists. */
  async appPage(): Promise<Page> {
    const origin = new URL(this.profile.startUrl).origin;
    const existing = this.ctx.pages().find((p) => {
      try {
        return new URL(p.url()).origin === origin;
      } catch {
        return false;
      }
    });
    if (existing) return existing;
    const blank = this.ctx.pages().find((p) => p.url() === "about:blank");
    const page = blank ?? (await this.ctx.newPage());
    await page.goto(this.profile.startUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
    return page;
  }

  async close() {
    if (this.cdpBrowser) await this.cdpBrowser.close().catch(() => {});
    else await this.ctx.close().catch(() => {});
  }
}

export class BrowserManager {
  private sites = new Map<string, SiteBrowser>();
  private pending = new Map<string, Promise<SiteBrowser>>();

  current(site: string): SiteBrowser | undefined {
    return this.sites.get(site);
  }

  /**
   * Get the site's browser. `headed: true` forces a visible window (relaunching a headless
   * persistent profile); otherwise an open browser is reused or the runtime default is used.
   */
  async get(profile: SiteProfile, opts: { headed?: boolean } = {}): Promise<SiteBrowser> {
    const key = profile.name;
    const pend = this.pending.get(key);
    if (pend) await pend.catch(() => {});
    let sb = this.sites.get(key);
    if (sb) {
      sb.profile = profile;
      if (!opts.headed || sb.headed || sb.isCdp) return sb;
      if (sb.capture) throw new UserError("A headless capture is running; stop it before opening a headed window.");
      await this.close(key);
    }
    const p = this.launch(profile, opts.headed ?? (process.env.WAB_HEADLESS === "1" ? false : !profile.browser.runtimeHeadless));
    this.pending.set(key, p);
    try {
      sb = await p;
      this.sites.set(key, sb);
      return sb;
    } finally {
      this.pending.delete(key);
    }
  }

  private async launch(profile: SiteProfile, headed: boolean): Promise<SiteBrowser> {
    if (process.env.WAB_HEADLESS === "1") headed = false;
    let sb: SiteBrowser;
    if (profile.browser.mode === "cdp") {
      if (!profile.browser.cdpUrl) throw new UserError("browser.mode is cdp but browser.cdpUrl is not set (e.g. http://127.0.0.1:9222).");
      const browser = await chromium.connectOverCDP(profile.browser.cdpUrl);
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      sb = new SiteBrowser(profile, ctx, true, browser);
    } else {
      const dir = sitePaths(profile.name).browserProfile;
      fs.mkdirSync(dir, { recursive: true });
      const ctx = await chromium.launchPersistentContext(dir, {
        headless: !headed,
        viewport: headed ? null : { width: 1366, height: 900 },
        args: ["--disable-blink-features=AutomationControlled"],
      });
      sb = new SiteBrowser(profile, ctx, headed, null);
    }
    await sb.install();
    return sb;
  }

  async close(site: string) {
    const sb = this.sites.get(site);
    if (!sb) return;
    this.sites.delete(site);
    if (sb.capture) {
      sb.capture.store.stopCapture(sb.capture.id);
      sb.capture.store.close();
      sb.capture = null;
    }
    await sb.close();
  }

  async closeAll() {
    await Promise.all([...this.sites.keys()].map((s) => this.close(s)));
  }
}
