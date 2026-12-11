/**
 * Path templating: segments that look like ids become parameters. `/orders/8812/lines/3`
 * becomes `/orders/{orderId}/lines/{lineId}`. OData key predicates such as `Orders('8812')`
 * become `Orders({orderId})` with the literal type kept for the executor.
 */

const ID: RegExp[] = [
  /^\d+$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^(?=.*\d)[0-9a-f]{16,}$/i,
  /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{24,}$/,
  /^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/,
  /^[A-Z]{1,6}[-_]?\d{3,}$/i,
];

export interface PathParamValue {
  name: string;
  value: string;
  literal?: string;
}

export interface TemplatedPath {
  segs: string[];
  params: PathParamValue[];
}

export const isIdSegment = (s: string) => ID.some((re) => re.test(s));

export function camel(s: string): string {
  const parts = s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (!parts.length) return "id";
  return parts.map((p, i) => (i === 0 ? p.toLowerCase() : p[0].toUpperCase() + p.slice(1).toLowerCase())).join("");
}

export function singular(s: string): string {
  if (/ies$/i.test(s)) return s.replace(/ies$/i, "y");
  if (/(ss|us|is)$/i.test(s)) return s;
  if (/(x|ch|sh)es$/i.test(s)) return s.replace(/es$/i, "");
  return s.replace(/s$/i, "");
}

export function paramName(prev: string | undefined): string {
  if (!prev || prev.includes("{") || /^v\d+$/i.test(prev)) return "id";
  return camel(singular(prev.replace(/\(.*$/, ""))) + "Id";
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Parse an OData literal: `'abc'`, `42`, `guid'...'`, `datetime'...'`. */
export function parseODataLiteral(raw: string): { value: string; literal: string } {
  const r = raw.trim();
  let m: RegExpMatchArray | null;
  if ((m = r.match(/^'(.*)'$/s))) return { value: m[1].replace(/''/g, "'"), literal: "Edm.String" };
  if ((m = r.match(/^guid'(.*)'$/i))) return { value: m[1], literal: "Edm.Guid" };
  if ((m = r.match(/^datetime'(.*)'$/i))) return { value: m[1], literal: "Edm.DateTime" };
  if ((m = r.match(/^datetimeoffset'(.*)'$/i))) return { value: m[1], literal: "Edm.DateTimeOffset" };
  if (/^-?\d+L?$/.test(r)) return { value: r.replace(/L$/, ""), literal: "Edm.Int64" };
  if (/^-?\d*\.\d+[mMdDfF]?$/.test(r)) return { value: r.replace(/[mMdDfF]$/, ""), literal: "Edm.Decimal" };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r)) return { value: r, literal: "Edm.Guid4" };
  if (/^(true|false)$/.test(r)) return { value: r, literal: "Edm.Boolean" };
  return { value: r, literal: "Edm.String" };
}

function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (const ch of s) {
    if (ch === "'") q = !q;
    if (ch === "," && !q) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export function templatePath(path: string): TemplatedPath {
  const raw = path.split("/");
  const segs: string[] = [];
  const params: PathParamValue[] = [];
  const used = new Set<string>();
  const uniq = (n: string) => {
    let name = n;
    for (let i = 2; used.has(name); i++) name = `${n}${i}`;
    used.add(name);
    return name;
  };
  raw.forEach((rs, i) => {
    const s = safeDecode(rs);
    const od = s.match(/^([A-Za-z_][\w.]*)\((.+)\)$/s);
    if (od && !od[1].startsWith("$")) {
      const parts = splitTopLevel(od[2]);
      if (parts.every((p) => /^\s*[A-Za-z_]\w*\s*=/.test(p))) {
        const inner = parts.map((p) => {
          const [k, ...rest] = p.split("=");
          const lit = parseODataLiteral(rest.join("="));
          const name = uniq(k.trim());
          params.push({ name, value: lit.value, literal: lit.literal });
          return `${k.trim()}={${name}}`;
        });
        segs.push(`${od[1]}(${inner.join(",")})`);
        return;
      }
      if (parts.length === 1) {
        const lit = parseODataLiteral(parts[0]);
        const name = uniq(paramName(od[1]));
        params.push({ name, value: lit.value, literal: lit.literal });
        segs.push(`${od[1]}({${name}})`);
        return;
      }
    }
    if (i > 0 && s && isIdSegment(s)) {
      const name = uniq(paramName(segs[i - 1]));
      params.push({ name, value: s });
      segs.push(`{${name}}`);
      return;
    }
    segs.push(rs);
  });
  return { segs, params };
}

export const joinSegs = (segs: string[]) => segs.join("/") || "/";

const NOT_COLLECTION = /^(api|rest|v\d+(\.\d+)?|odata|services?|public|internal|graphql|gql|sap|opu)$/i;

/**
 * Second pass: a static segment that varies between calls with the same neighbours, under a
 * parent that is a collection, is a parameter too (`/users/alice`, `/users/bob`, `/users/carol`).
 * Mutates the given templated paths in place.
 */
export function applyVariance(items: { host: string; t: TemplatedPath }[]) {
  const observed = new Set(items.map((x) => `${x.host} ${joinSegs(x.t.segs)}`));
  // static values that are followed by a parameter somewhere are collection names, never ids
  const collectionNames = new Set<string>();
  for (const { t } of items) t.segs.forEach((s, i) => t.segs[i + 1]?.startsWith("{") && collectionNames.add(s));

  const buckets = new Map<string, { host: string; t: TemplatedPath }[]>();
  for (const it of items) {
    const k = `${it.host} ${it.t.segs.length}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(it);
  }
  for (const bucket of buckets.values()) {
    const len = bucket[0].t.segs.length;
    for (let i = 1; i < len; i++) {
      const groups = new Map<string, typeof bucket>();
      for (const it of bucket) {
        const s = it.t.segs[i];
        if (s.includes("{") || s.includes("(")) continue;
        const key = it.t.segs.map((x, j) => (j === i ? "*" : x)).join("/");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(it);
      }
      for (const g of groups.values()) {
        const values = new Set(g.map((it) => it.t.segs[i]));
        if (values.size < 3) continue;
        if ([...values].some((v) => collectionNames.has(v))) continue;
        const prev = g[0].t.segs[i - 1];
        const prefix = joinSegs(g[0].t.segs.slice(0, i));
        const parentIsCollection = observed.has(`${g[0].host} ${prefix}`) || (/s$/i.test(prev) && !NOT_COLLECTION.test(prev) && !prev.includes("{"));
        if (!parentIsCollection) continue;
        for (const it of g) {
          const value = safeDecode(it.t.segs[i]);
          const taken = new Set(it.t.params.map((p) => p.name));
          let name = paramName(prev);
          for (let n = 2; taken.has(name); n++) name = `${paramName(prev)}${n}`;
          it.t.segs[i] = `{${name}}`;
          it.t.params.push({ name, value });
        }
      }
    }
  }
}
