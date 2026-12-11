/**
 * CRUD mapping: a collection path and its item path form a resource. GET collection -> list,
 * GET item -> get, POST collection -> create, PUT/PATCH item -> update, DELETE item -> delete.
 * Anything else is a named action.
 */
import type { CrudRole, Exchange } from "../types.js";
import { findItemsArray, tryParseJson } from "./schema.js";
import { camel, joinSegs, singular } from "./template.js";

const PREFIX_WORDS = /^(api|apis|rest|v\d+(\.\d+)?|odata|services?|public|internal|private|graphql|gql|sap|opu|bff|backend|ajax|json|data|app)$/i;
const READ_VERB = /^(search|query|find|lookup|filter|count|list|get|fetch|read|load|resolve|preview|validate|check|calculate|estimate|suggest|autocomplete)($|[A-Z_-])/;
const WRITE_VERB = /^(create|update|delete|remove|save|set|submit|post|put|add|insert|upsert|write|send|approve|reject|cancel|release|close|archive|purge|reset|start|stop|complete|confirm|assign|move|copy|import|execute|run|trigger)($|[A-Z_-])/;
const lc1 = (w: string) => w.charAt(0).toLowerCase() + w.slice(1);
const READ_ACTION = { test: (w: string) => READ_VERB.test(lc1(w)) };
const WRITE_WORD = { test: (w: string) => WRITE_VERB.test(lc1(w)) };
const BULK = /(bulk|batch|mass|multi|\$batch)/i;

export const snake = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();

export interface Group {
  host: string;
  method: string;
  segs: string[];
  exchanges: Exchange[];
}

export interface CrudInfo {
  resource: string;
  role: CrudRole;
  action?: string;
  readOnly: boolean;
  destructive: boolean;
}

const isParam = (s: string) => s.startsWith("{");
/** `Orders({orderId})` counts as an item segment of collection `Orders`. */
const odataItem = (s: string) => s.match(/^([A-Za-z_][\w.]*)\((.*\{.*)\)$/);
const baseName = (s: string) => s.replace(/\(.*$/, "");

/** Meaningful static words of a template, without api/v1/odata-style prefixes. */
export function nouns(segs: string[], commonPrefix: number): string[] {
  return segs
    .slice(commonPrefix)
    .filter((s) => s && !isParam(s))
    .map(baseName)
    .filter((s) => !PREFIX_WORDS.test(s) && !/_SRV$|\.svc$/i.test(s) && !s.startsWith("$"));
}

export function commonPrefixLength(all: string[][]): number {
  if (!all.length) return 0;
  let i = 0;
  for (;; i++) {
    const s = all[0][i];
    if (s === undefined || isParam(s) || odataItem(s)) break;
    if (!all.every((t) => t[i] === s && t.length > i + 1)) break;
  }
  return i;
}

export function mapCrud(g: Group, siblings: Set<string>, commonPrefix: number): CrudInfo {
  const segs = g.segs;
  const last = segs[segs.length - 1] ?? "";
  const m = g.method.toUpperCase();
  const lastIsItem = isParam(last) || !!odataItem(last);
  const words = nouns(segs, commonPrefix);
  const lastWord = words[words.length - 1] ?? "root";
  const parentWord = words.length > 1 ? words[words.length - 2] : undefined;
  const resourceOf = (w: string, parent?: string) => snake(parent ? `${camel(singular(parent))}_${w}` : w);
  const hasItem = siblings.has(`${g.host} ${joinSegs(segs)}/{}`) || siblings.has(`${g.host} ${joinSegs(segs)}({})`);
  const bodyIsArray = g.exchanges.some((e) => Array.isArray(tryParseJson(e.reqBody)));
  const bulk = BULK.test(joinSegs(segs)) || bodyIsArray;
  const listy = g.exchanges.some((e) => findItemsArray(tryParseJson(e.respBody)) != null);

  // nested resource: /orders/{orderId}/lines -> order_lines
  const prevSeg = lastIsItem ? (odataItem(last) ? segs[segs.length - 2] : segs[segs.length - 3]) : segs[segs.length - 2];
  const nested = !!prevSeg && (isParam(prevSeg) || !!odataItem(prevSeg)) && !!parentWord;

  let info: CrudInfo;
  if (lastIsItem) {
    const resource = resourceOf(lastWord, nested ? parentWord : undefined);
    const role: CrudRole = m === "GET" || m === "HEAD" ? "get" : m === "PUT" || m === "PATCH" || m === "MERGE" ? "update" : m === "DELETE" ? "delete" : "action";
    info = { resource, role, readOnly: role === "get", destructive: role === "delete", ...(role === "action" ? { action: m.toLowerCase() } : {}) };
  } else {
    const isVerb = !/s$/i.test(lastWord) || READ_ACTION.test(lastWord) || WRITE_WORD.test(lastWord);
    if (m === "GET" || m === "HEAD") {
      const resource = resourceOf(lastWord, nested ? parentWord : undefined);
      info = { resource, role: listy || hasItem ? "list" : "get", readOnly: true, destructive: false };
    } else if (m === "POST" && (hasItem || (!isVerb && !nested) || (nested && /s$/i.test(lastWord) && !WRITE_WORD.test(lastWord)))) {
      info = { resource: resourceOf(lastWord, nested ? parentWord : undefined), role: "create", readOnly: false, destructive: bulk };
    } else if ((m === "PUT" || m === "PATCH") && !READ_ACTION.test(lastWord)) {
      info = { resource: resourceOf(lastWord, nested ? parentWord : undefined), role: "update", readOnly: false, destructive: bulk };
    } else if (m === "DELETE") {
      info = { resource: resourceOf(lastWord, nested ? parentWord : undefined), role: "delete", readOnly: false, destructive: true };
    } else {
      // RPC-style action: POST /orders/{id}/release, POST /api/releaseOrder, POST /search.
      // Only GET/HEAD are reads: a read-sounding verb (search, resolve, check-out) still needs the
      // write switch, but skips confirm.
      const resource = parentWord ? resourceOf(parentWord) : resourceOf(lastWord);
      const readVerb = READ_ACTION.test(lastWord) && !/create|update|delete|remove|save|submit|insert|upsert/i.test(lastWord);
      const read = m === "GET" || m === "HEAD";
      info = { resource, role: "action", action: snake(lastWord), readOnly: read, destructive: !read && !readVerb };
    }
  }
  if (bulk && !info.readOnly) info.destructive = true;
  return info;
}

export function opIdFor(info: { resource: string; role: CrudRole; action?: string }): string {
  const tail = info.role === "action" ? info.action ?? "action" : info.role;
  const r = info.resource || "root";
  return snake(r.endsWith(`_${tail}`) || r === tail ? r : `${r}_${tail}`).slice(0, 56);
}

export function uniqueIds<T extends { opId: string; method: string }>(ops: T[]) {
  const seen = new Map<string, number>();
  for (const op of ops) {
    let id = op.opId;
    if (seen.has(id)) {
      id = `${op.opId}_${op.method.toLowerCase()}`;
      for (let i = 2; seen.has(id); i++) id = `${op.opId}_${i}`;
    }
    seen.set(id, 1);
    op.opId = id;
  }
}
