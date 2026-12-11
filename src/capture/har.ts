import fs from "node:fs";
import { hostAllowed, UserError } from "../config.js";
import type { Store } from "../store/db.js";
import type { SiteProfile } from "../types.js";
import { redactBody, redactHeaders, redactUrl } from "./redact.js";

const API_MIME = /json|xml|graphql|x-www-form-urlencoded|text\/plain/i;

/** Load a DevTools HAR export into the store, keeping only the site's API calls. */
export function importHar(file: string, profile: SiteProfile, store: Store): { imported: number; skipped: number; captureId: number } {
  if (!fs.existsSync(file)) throw new UserError(`HAR file not found: ${file}`);
  let har: any;
  try {
    har = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new UserError(`Not a valid HAR (JSON) file: ${(e as Error).message}`);
  }
  const entries: any[] = har?.log?.entries ?? [];
  const captureId = store.startCapture(`har:${file.split("/").pop()}`, "har");
  let imported = 0;
  let skipped = 0;
  for (const e of entries) {
    const req = e.request;
    const res = e.response;
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      skipped++;
      continue;
    }
    const type = e._resourceType as string | undefined;
    const mime = res?.content?.mimeType ?? "";
    const isApi = type ? type === "xhr" || type === "fetch" : API_MIME.test(mime) || !!req.postData;
    if (!isApi || !hostAllowed(url.host, profile.apiHosts)) {
      skipped++;
      continue;
    }
    const headers = (list: any[] = []) => Object.fromEntries(list.filter((h) => !h.name.startsWith(":")).map((h) => [h.name.toLowerCase(), h.value]));
    let body: string | null = res?.content?.text ?? null;
    if (body && res.content.encoding === "base64") body = Buffer.from(body, "base64").toString("utf8");
    const reqHeaders = headers(req.headers);
    const respHeaders = headers(res?.headers);
    store.insertExchange({
      captureId,
      ts: Date.parse(e.startedDateTime) || Date.now(),
      method: req.method,
      url: redactUrl(req.url),
      host: url.host,
      path: url.pathname,
      reqHeaders: redactHeaders(reqHeaders),
      reqBody: redactBody(req.postData?.text ?? null, req.postData?.mimeType ?? reqHeaders["content-type"] ?? ""),
      status: res?.status ?? 0,
      respHeaders: redactHeaders(respHeaders),
      respBody: redactBody(body ? body.slice(0, 1_000_000) : null, mime),
      respTruncated: !!body && body.length > 1_000_000,
      pageUrl: e.pageref ?? null,
      uiContext: null,
      resourceType: type ?? "xhr",
    });
    imported++;
  }
  store.stopCapture(captureId);
  return { imported, skipped, captureId };
}
