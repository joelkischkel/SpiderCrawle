import fs from "node:fs";
import { UserError } from "../config.js";
import type { Store } from "../store/db.js";
import { capturable } from "./browser.js";
import { redactHeaders, redactUrl, storeBody } from "./redact.js";

const API_MIME = /json|xml|graphql|x-www-form-urlencoded|text\/plain/i;

/** Load a DevTools HAR export into the store. Like a capture it keeps every host; learn_analyze picks the scope. */
export function importHar(file: string, store: Store): { imported: number; skipped: number; captureId: number } {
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
    const keep = type ? capturable(type, req.method) : API_MIME.test(mime) || !!req.postData;
    if (!keep) {
      skipped++;
      continue;
    }
    const headers = (list: any[] = []) => Object.fromEntries(list.filter((h) => !h.name.startsWith(":")).map((h) => [h.name.toLowerCase(), h.value]));
    const text: string | undefined = res?.content?.text;
    const buf = text == null ? null : Buffer.from(text, res.content.encoding === "base64" ? "base64" : "utf8");
    const reqText: string | undefined = req.postData?.text;
    const reqHeaders = headers(req.headers);
    const respHeaders = headers(res?.headers);
    const reqBody = storeBody(reqText == null ? null : Buffer.from(reqText, "utf8"), req.postData?.mimeType ?? reqHeaders["content-type"] ?? "");
    const respBody = storeBody(buf?.subarray(0, 1_000_000), mime);
    store.insertExchange({
      captureId,
      ts: Date.parse(e.startedDateTime) || Date.now(),
      method: req.method,
      url: redactUrl(req.url),
      host: url.host,
      path: url.pathname,
      reqHeaders: redactHeaders(reqHeaders),
      reqBody: reqBody.body,
      reqBinary: reqBody.binary,
      status: res?.status ?? 0,
      respHeaders: redactHeaders(respHeaders),
      respBody: respBody.body,
      respBinary: respBody.binary,
      respTruncated: !!buf && buf.length > 1_000_000,
      pageUrl: e.pageref ?? null,
      uiContext: null,
      resourceType: type ?? "xhr",
    });
    imported++;
  }
  store.stopCapture(captureId);
  return { imported, skipped, captureId };
}
