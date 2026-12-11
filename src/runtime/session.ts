/**
 * Session manager. Credentials come from the live, logged-in browser profile: cookies stay in
 * the browser; bearer tokens are read from the wire or from local/session storage where SPAs
 * keep them; CSRF tokens are fetched with the site's own handshake. Nothing is written to disk
 * and no password is ever handled: when the session is gone the result is `login_required`.
 */
import type { Page } from "playwright";
import { decodeJwt, JWT_RE } from "../capture/redact.js";
import type { BrowserManager, SiteBrowser } from "../capture/browser.js";
import { hostAllowed, UserError } from "../config.js";
import type { AuthProfile, SiteProfile } from "../types.js";

const LOGIN_PATH = /(^|\/)(login|signin|sign-in|logon|sso|saml2?|oauth2?|authorize|auth\/realms|adfs|idp)(\/|$|\?|\.)/i;
export const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE", "MERGE"]);

export class LoginRequired extends UserError {
  constructor(site: string, why: string) {
    super(`Not logged in to ${site} (${why}). Call session_login to open a window and sign in yourself, then retry.`, "login_required");
  }
}

export function onLoginPage(profile: SiteProfile, url: string): boolean {
  try {
    const u = new URL(url);
    const app = new URL(profile.startUrl);
    if (u.origin !== app.origin && !hostAllowed(u.host, profile.apiHosts)) return true;
    return LOGIN_PATH.test(u.pathname) && !LOGIN_PATH.test(app.pathname);
  } catch {
    return false;
  }
}

interface TokenCandidate {
  source: string;
  token: string;
  exp: number | null;
  score: number;
}

/**
 * Cookies of the site's own hosts only. The browser holds others (the identity provider; in cdp
 * mode every site the user visits), and their tokens must never be sent to this site's API.
 */
export async function siteCookies(sb: SiteBrowser) {
  const hosts = [sb.profile.startUrl, ...sb.profile.apiHosts.map((h) => `http://${h}`)].map((u) => {
    try {
      return new URL(u).hostname;
    } catch {
      return "";
    }
  });
  return (await sb.ctx.cookies().catch(() => [])).filter((c) => {
    const d = c.domain.replace(/^\./, "");
    return hosts.some((h) => h && (h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`)));
  });
}

export class SessionManager {
  private csrf = new Map<string, string>();

  constructor(private browsers: BrowserManager) {}

  async browser(profile: SiteProfile): Promise<SiteBrowser> {
    return this.browsers.get(profile);
  }

  /** The app's tab, opened at startUrl if needed; throws login_required on an IdP page. */
  async page(profile: SiteProfile): Promise<{ sb: SiteBrowser; page: Page }> {
    const sb = await this.browser(profile);
    const page = await sb.appPage();
    if (onLoginPage(profile, page.url())) throw new LoginRequired(profile.name, `the app redirected to ${new URL(page.url()).host}`);
    return { sb, page };
  }

  private async storageTokens(sb: SiteBrowser, page: Page | null): Promise<TokenCandidate[]> {
    const found: { k: string; t: string }[] = [];
    if (page) {
      const fromStorage = await page
        .evaluate((reSrc) => {
          const out: { k: string; t: string }[] = [];
          const re = new RegExp(reSrc, "g");
          for (const st of [localStorage, sessionStorage]) {
            for (let i = 0; i < st.length; i++) {
              const k = st.key(i) ?? "";
              for (const t of (st.getItem(k) ?? "").match(re) ?? []) out.push({ k, t });
            }
          }
          return out;
        }, JWT_RE.source)
        .catch(() => []);
      found.push(...fromStorage);
    }
    for (const c of await siteCookies(sb)) for (const t of c.value.match(JWT_RE) ?? []) found.push({ k: `cookie:${c.name}`, t });
    const now = Date.now() / 1000;
    return found
      .map(({ k, t }) => {
        const claims = decodeJwt(t) ?? {};
        const exp = typeof claims.exp === "number" ? claims.exp : null;
        let score = 0;
        if (/access/i.test(k)) score += 3;
        if (/id_?token|idtoken|refresh/i.test(k)) score -= 5;
        if (claims.nonce) score -= 3;
        if (claims.scp || claims.scope || claims.roles) score += 1;
        if (exp && exp < now + 30) score -= 10;
        return { source: `storage:${k}`, token: t, exp, score };
      })
      .sort((a, b) => b.score - a.score || (b.exp ?? 0) - (a.exp ?? 0));
  }

  private async bearer(profile: SiteProfile, sb: SiteBrowser, host: string, ap: AuthProfile, allowRefresh = true): Promise<string | null> {
    const b = ap.bearer!;
    const now = Date.now() / 1000;
    const wire = sb.wire.get(`${host}|${b.header}`)?.value;
    if (wire) {
      const tok = wire.replace(/^\S+\s+/, "");
      const exp = decodeJwt(tok)?.exp;
      if (!b.jwt || typeof exp !== "number" || exp > now + 60) return wire;
    }
    if (!b.jwt) return wire ?? null;
    const page = await sb.appPage().catch(() => null);
    const best = (await this.storageTokens(sb, page))[0];
    if (best && (best.exp == null || best.exp > now + 60)) return `${b.scheme} ${best.token}`;
    if (allowRefresh) {
      await this.refresh(profile);
      return this.bearer(profile, sb, host, ap, false);
    }
    return null;
  }

  async csrfToken(profile: SiteProfile, sb: SiteBrowser, host: string, ap: AuthProfile | undefined, handshake: (url: string, header: string) => Promise<string | null>, fallbackUrl: string): Promise<{ header: string; value: string } | null> {
    const header = ap?.csrf?.header ?? "x-csrf-token";
    const key = `${profile.name}|${host}|${header}`;
    const cached = this.csrf.get(key);
    if (cached) return { header, value: cached };
    let value: string | null = sb.wire.get(`${host}|${header}`)?.value ?? null;
    if (!value && ap?.csrf?.cookieName) value = (await siteCookies(sb)).find((c) => c.name === ap.csrf!.cookieName)?.value ?? null;
    const learnedHandshake = ap?.csrf?.source === "handshake" || !ap?.csrf;
    if (!value && learnedHandshake) value = await handshake(ap?.csrf?.fetchUrl || fallbackUrl, header);
    if (!value && ap?.csrf) {
      const page = await sb.appPage().catch(() => null);
      value = page ? await page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="csrf-token" i], meta[name="_csrf" i], meta[name="xsrf-token" i], meta[name="csrf_token" i]')?.content ?? null).catch(() => null) : null;
    }
    if (!value) return null;
    this.csrf.set(key, value);
    return { header, value };
  }

  /** Forget a rejected CSRF token, cached or seen on the wire, so the next one is fetched fresh. */
  invalidateCsrf(site: string, host: string, sb?: SiteBrowser) {
    for (const k of [...this.csrf.keys()]) if (k.startsWith(`${site}|${host}|`)) this.csrf.delete(k);
    if (sb) for (const k of [...sb.wire.keys()]) if (k.startsWith(`${host}|`) && /csrf|xsrf/.test(k)) sb.wire.delete(k);
  }

  /** Headers to add to a call: tenant and other static headers, live secrets, bearer token. */
  async headersFor(profile: SiteProfile, sb: SiteBrowser, host: string, ap: AuthProfile | undefined): Promise<Record<string, string>> {
    const h: Record<string, string> = { ...(ap?.staticHeaders ?? {}) };
    for (const name of ap?.wireHeaders ?? []) {
      const v = sb.wire.get(`${host}|${name}`)?.value;
      if (v) h[name] = v;
    }
    if (ap?.bearer) {
      const v = await this.bearer(profile, sb, host, ap);
      if (v) h[ap.bearer.header] = v;
    }
    return h;
  }

  /** Reload the app page so the SPA refreshes its own token; throws login_required if it can't. */
  async refresh(profile: SiteProfile) {
    const sb = await this.browser(profile);
    const page = await sb.appPage();
    await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    if (onLoginPage(profile, page.url())) throw new LoginRequired(profile.name, "session expired");
    for (const k of [...this.csrf.keys()]) if (k.startsWith(`${profile.name}|`)) this.csrf.delete(k);
  }

  /** Summary of what the live session holds. Never returns secret values. */
  async describe(profile: SiteProfile, aps: AuthProfile[]) {
    const sb = this.browsers.current(profile.name);
    if (!sb) return { browserOpen: false };
    const page = sb.ctx.pages().find((p) => !p.isClosed());
    const cookies = await siteCookies(sb);
    const now = Date.now() / 1000;
    const tokens = await this.storageTokens(sb, page ?? null);
    const best = tokens[0];
    return {
      browserOpen: true,
      headed: sb.headed,
      pageUrl: page?.url() ?? null,
      onLoginPage: page ? onLoginPage(profile, page.url()) : null,
      cookies: aps.flatMap((ap) => ap.cookies.map((name) => ({ host: ap.host, name, present: cookies.some((c) => c.name === name && (c.expires === -1 || c.expires > now)) }))),
      bearerToken: best ? { source: best.source.replace(/^storage:/, ""), expiresAt: best.exp ? new Date(best.exp * 1000).toISOString() : null, expiresInSeconds: best.exp ? Math.round(best.exp - now) : null } : null,
    };
  }
}
