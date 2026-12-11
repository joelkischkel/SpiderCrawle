/**
 * Id flow: an id returned by one operation (a create, or the items of a list) that later shows
 * up as a path parameter of another links the two. The link goes into tool descriptions.
 */
import { findItemsArray } from "./schema.js";

const ID_KEY = /^(id|uuid|guid|key|_id)$|Id$|_id$|ID$|Key$|Number$|No$/;

export interface IdSource {
  opId: string;
  role: string;
  responses: unknown[];
}
export interface IdUse {
  opId: string;
  /** param name -> observed values */
  values: Map<string, Set<string>>;
}

function collectIds(v: unknown, prefix: string, out: Map<string, string>, depth = 0) {
  if (!v || typeof v !== "object" || depth > 2) return;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if ((typeof x === "string" || typeof x === "number") && ID_KEY.test(k) && String(x).length > 0 && String(x).length < 100) {
      out.set(String(x), prefix + k);
    } else if (x && typeof x === "object" && !Array.isArray(x) && (k === "d" || k === "data" || k === "result")) {
      collectIds(x, `${prefix}${k}.`, out, depth + 1);
    }
  }
}

/** Returns, per operation, human-readable notes about where its ids come from and go. */
export function linkIds(sources: IdSource[], uses: IdUse[]): Map<string, string[]> {
  const notes = new Map<string, string[]>();
  const add = (op: string, note: string) => {
    if (!notes.has(op)) notes.set(op, []);
    const list = notes.get(op)!;
    if (!list.includes(note)) list.push(note);
  };
  const valueIndex = new Map<string, { opId: string; param: string }[]>();
  for (const u of uses) {
    for (const [param, vals] of u.values) {
      for (const v of vals) {
        if (!valueIndex.has(v)) valueIndex.set(v, []);
        valueIndex.get(v)!.push({ opId: u.opId, param });
      }
    }
  }
  for (const s of sources) {
    for (const resp of s.responses) {
      const ids = new Map<string, string>();
      if (s.role === "list") {
        const arr = findItemsArray(resp);
        for (const item of arr?.items.slice(0, 50) ?? []) collectIds(item, `${arr!.path ? arr!.path + "[]." : "[]."}`, ids);
      } else collectIds(resp, "", ids);
      for (const [value, field] of ids) {
        for (const target of valueIndex.get(value) ?? []) {
          if (target.opId === s.opId) continue;
          add(s.opId, `Its \`${field}\` is the {${target.param}} of ${target.opId}.`);
          add(target.opId, `{${target.param}} comes from \`${field}\` of ${s.opId}.`);
        }
      }
    }
  }
  return notes;
}
