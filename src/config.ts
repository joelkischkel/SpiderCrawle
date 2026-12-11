import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SiteProfile } from "./types.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function sitesDir(): string {
  return path.resolve(process.env.WAB_SITES_DIR ?? path.join(packageRoot, "sites"));
}

export const SITE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function sitePaths(site: string) {
  if (!SITE_NAME.test(site)) throw new UserError(`Invalid site name "${site}": use lowercase letters, digits, - and _ (max 32).`);
  const dir = path.join(sitesDir(), site);
  return {
    dir,
    profile: path.join(dir, "profile.json"),
    spec: path.join(dir, "openapi.yaml"),
    db: path.join(dir, "traffic.db"),
    browserProfile: path.join(dir, "browser-profile"),
    audit: path.join(dir, "audit.log"),
    graphqlSchema: path.join(dir, "graphql-schema.json"),
  };
}

export function defaultProfile(name: string, startUrl: string): SiteProfile {
  const u = new URL(startUrl);
  return {
    name,
    startUrl,
    apiHosts: [u.host],
    browser: { mode: "persistent", runtimeHeadless: true },
    executionMode: "in-page",
    writesEnabled: false,
    typedToolsMax: 30,
    rateLimit: { perSecond: 2, burst: 5 },
    maxResultChars: 40_000,
  };
}

export function loadProfile(site: string): SiteProfile {
  const p = sitePaths(site).profile;
  if (!fs.existsSync(p)) throw new UserError(`Unknown site "${site}". Create it with site_init first.`);
  const raw = JSON.parse(fs.readFileSync(p, "utf8"));
  const base = defaultProfile(site, raw.startUrl);
  return { ...base, ...raw, browser: { ...base.browser, ...raw.browser }, rateLimit: { ...base.rateLimit, ...raw.rateLimit }, name: site };
}

export function saveProfile(profile: SiteProfile) {
  const paths = sitePaths(profile.name);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.profile, JSON.stringify(profile, null, 2) + "\n");
}

export function listSites(): string[] {
  const dir = sitesDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((d) => SITE_NAME.test(d) && fs.existsSync(path.join(dir, d, "profile.json")))
    .sort();
}

/** True if url's host matches one of the allowlisted host suffixes. */
export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase();
  return allow.some((a) => {
    const s = a.toLowerCase();
    return h === s || h.endsWith("." + s) || (!s.includes(":") && h.split(":")[0] === s) || (!s.includes(":") && h.split(":")[0].endsWith("." + s));
  });
}

/** An error whose message is safe and useful to show to the model as a tool result. */
export class UserError extends Error {
  constructor(
    message: string,
    public code = "error",
    public details?: unknown,
  ) {
    super(message);
  }
}
