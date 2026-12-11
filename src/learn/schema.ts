/**
 * Merge-based JSON Schema inference. Samples are folded into an accumulator, then finalized:
 * a property is required when every sample has it, low-cardinality strings become enums, and
 * date-time / date / uuid / email / uri formats are detected.
 */
import { isRedacted } from "../capture/redact.js";
import type { JSONSchema } from "../types.js";

const MAX_DEPTH = 10;
const MAX_ARRAY_SAMPLE = 50;
const MAX_TRACKED_STRINGS = 30;

interface Acc {
  n: number;
  types: Map<string, number>;
  strings: Map<string, number>;
  stringObs: number;
  stringOverflow: boolean;
  formats: Map<string, number>;
  props: Map<string, Acc>;
  propSeen: Map<string, number>;
  objects: number;
  items: Acc | null;
  example: unknown;
}

const newAcc = (): Acc => ({
  n: 0,
  types: new Map(),
  strings: new Map(),
  stringObs: 0,
  stringOverflow: false,
  formats: new Map(),
  props: new Map(),
  propSeen: new Map(),
  objects: 0,
  items: null,
  example: undefined,
});

const FORMATS: [string, RegExp][] = [
  ["date-time", /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/],
  ["date", /^\d{4}-\d{2}-\d{2}$/],
  ["uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i],
  ["email", /^[^\s@]+@[^\s@]+\.[^\s@]+$/],
  ["uri", /^https?:\/\/\S+$/],
];

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function add(acc: Acc, v: unknown, depth: number) {
  acc.n++;
  const t = typeOf(v);
  if (t === "undefined" || t === "function" || t === "bigint" || t === "symbol") return;
  bump(acc.types, t);
  if (depth > MAX_DEPTH) return;
  if (t === "string") {
    const s = v as string;
    if (isRedacted(s)) return;
    acc.stringObs++;
    if (acc.example === undefined) acc.example = s.length > 60 ? s.slice(0, 57) + "..." : s;
    if (acc.strings.size < MAX_TRACKED_STRINGS || acc.strings.has(s)) bump(acc.strings, s);
    else acc.stringOverflow = true;
    for (const [f, re] of FORMATS) if (re.test(s)) bump(acc.formats, f);
  } else if (t === "integer" || t === "number" || t === "boolean") {
    if (acc.example === undefined) acc.example = v;
  } else if (t === "object") {
    acc.objects++;
    for (const [k, x] of Object.entries(v as object)) {
      if (!acc.props.has(k)) acc.props.set(k, newAcc());
      bump(acc.propSeen, k);
      add(acc.props.get(k)!, x, depth + 1);
    }
  } else if (t === "array") {
    acc.items ??= newAcc();
    for (const x of (v as unknown[]).slice(0, MAX_ARRAY_SAMPLE)) add(acc.items, x, depth + 1);
  }
}

function finalize(acc: Acc): JSONSchema {
  const types = [...acc.types.keys()];
  if (!types.length) return {};
  let nonNull = types.filter((t) => t !== "null");
  if (nonNull.includes("integer") && nonNull.includes("number")) nonNull = nonNull.filter((t) => t !== "integer");
  const nullable = types.includes("null");
  const one = (t: string): JSONSchema => {
    if (t === "object") {
      const properties: Record<string, JSONSchema> = {};
      const required: string[] = [];
      for (const [k, a] of acc.props) {
        properties[k] = finalize(a);
        if (acc.propSeen.get(k) === acc.objects) required.push(k);
      }
      const s: JSONSchema = { type: "object", properties };
      if (required.length) s.required = required;
      return s;
    }
    if (t === "array") return { type: "array", items: acc.items ? finalize(acc.items) : {} };
    if (t === "string") {
      const s: JSONSchema = { type: "string" };
      const obs = acc.stringObs;
      const fmt = [...acc.formats.entries()].find(([, c]) => c === obs && obs > 0)?.[0];
      if (fmt) s.format = fmt;
      const distinct = acc.strings.size;
      if (!fmt && !acc.stringOverflow && obs >= 4 && distinct <= 5 && distinct <= obs / 2 && [...acc.strings.keys()].every((x) => x.length <= 40 && x.length > 0)) {
        s.enum = [...acc.strings.keys()].sort();
      } else if (acc.example !== undefined) s.examples = [acc.example];
      return s;
    }
    const s: JSONSchema = { type: t };
    if (acc.example !== undefined && (t === "integer" || t === "number")) s.examples = [acc.example];
    return s;
  };
  if (nonNull.length === 0) return { type: "null" };
  if (nonNull.length === 1) {
    const s = one(nonNull[0]);
    if (nullable) s.type = [s.type, "null"];
    if (nullable && s.enum) s.enum = [...s.enum, null];
    return s;
  }
  if (nonNull.every((t) => !["object", "array"].includes(t))) {
    return { type: nullable ? [...nonNull, "null"] : nonNull };
  }
  const anyOf = nonNull.map(one);
  if (nullable) anyOf.push({ type: "null" });
  return { anyOf };
}

export class SchemaBuilder {
  private acc = newAcc();
  get samples() {
    return this.acc.n;
  }
  add(v: unknown) {
    add(this.acc, v, 0);
    return this;
  }
  build(): JSONSchema {
    return finalize(this.acc);
  }
}

export function inferSchema(samples: unknown[]): JSONSchema {
  const b = new SchemaBuilder();
  samples.forEach((s) => b.add(s));
  return b.build();
}

export function tryParseJson(s: string | null | undefined): unknown {
  if (s == null) return undefined;
  const t = s.trim();
  if (!t || !(t.startsWith("{") || t.startsWith("["))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** Find the main array in a list response: top level or a common wrapper property. */
export function findItemsArray(v: unknown): { path: string; items: unknown[] } | null {
  if (Array.isArray(v)) return { path: "", items: v };
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, any>;
  for (const k of ["value", "items", "data", "results", "content", "records", "rows", "list", "entries", "hits", "nodes", "edges", "elements"]) {
    if (Array.isArray(o[k])) return { path: k, items: o[k] };
    if (o[k] && typeof o[k] === "object" && !Array.isArray(o[k])) {
      const inner = findItemsArray(o[k]);
      if (inner && inner.path) return { path: `${k}.${inner.path}`, items: inner.items };
    }
  }
  if (o.d && typeof o.d === "object") {
    if (Array.isArray(o.d.results)) return { path: "d.results", items: o.d.results };
    if (Array.isArray(o.d)) return { path: "d", items: o.d };
  }
  const arrays = Object.entries(o).filter(([, x]) => Array.isArray(x) && x.length && typeof x[0] === "object");
  if (arrays.length === 1) return { path: arrays[0][0], items: arrays[0][1] as unknown[] };
  return null;
}
