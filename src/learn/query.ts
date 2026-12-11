import { isRedacted } from "../capture/redact.js";
import type { Exchange, JSONSchema, Pagination, Param } from "../types.js";
import { tryParseJson } from "./schema.js";

const PAGE = ["page", "pageNumber", "page_number", "pageIndex", "pageNo", "p"];
const SIZE = ["size", "pageSize", "page_size", "per_page", "perPage", "limit", "count", "take", "rows", "max", "maxResults"];
const OFFSET = ["offset", "skip", "start", "from", "startIndex"];
const CURSOR = ["cursor", "after", "before", "next", "nextToken", "next_token", "pageToken", "page_token", "continuation", "continuationToken", "since_id", "max_id", "starting_after"];
const SORT = /^(sort|sortBy|sort_by|order|orderBy|order_by|\$orderby|sortOrder|sort_order|direction|dir)$/i;
export const ODATA_SYSTEM: Record<string, string> = {
  $filter: "OData filter expression, e.g. Status eq 'OPEN'",
  $select: "Comma-separated properties to return",
  $expand: "Navigation properties to expand",
  $orderby: "Sort, e.g. CreatedAt desc",
  $top: "Max rows to return",
  $skip: "Rows to skip",
  $count: "true to include the total count (OData v4)",
  $inlinecount: "allpages to include the total count (OData v2)",
  $search: "Free-text search",
  $format: "Response format, e.g. json",
  $skiptoken: "Server-driven paging token",
};
const NEXT_FIELDS = ["@odata.nextLink", "odata.nextLink", "__next", "nextLink", "next", "nextCursor", "next_cursor", "nextPageToken", "next_page_token", "cursor", "continuationToken", "endCursor"];

const pick = (keys: Set<string>, names: string[]) => names.find((n) => keys.has(n)) ?? [...keys].find((k) => names.some((n) => n.toLowerCase() === k.toLowerCase()));

function valueSchema(values: string[]): JSONSchema {
  const real = values.filter((v) => !isRedacted(v));
  if (real.length && real.every((v) => /^-?\d+$/.test(v))) return { type: "integer", examples: [Number(real[0])] };
  if (real.length && real.every((v) => /^-?\d+(\.\d+)?$/.test(v))) return { type: "number", examples: [Number(real[0])] };
  if (real.length && real.every((v) => /^(true|false)$/i.test(v))) return { type: "boolean" };
  const distinct = [...new Set(real)];
  const s: JSONSchema = { type: "string" };
  if (real.length >= 4 && distinct.length <= 5 && distinct.length <= real.length / 2 && distinct.every((d) => d.length <= 40)) s.enum = distinct.sort();
  else if (real.length) s.examples = [real[0].slice(0, 60)];
  return s;
}

export function inferQuery(exchanges: Exchange[], odata: boolean): { params: Param[]; pagination?: Pagination } {
  const values = new Map<string, string[]>();
  const presence = new Map<string, number>();
  for (const e of exchanges) {
    let u: URL;
    try {
      u = new URL(e.url);
    } catch {
      continue;
    }
    const seen = new Set<string>();
    for (const [k, v] of u.searchParams) {
      if (!values.has(k)) values.set(k, []);
      values.get(k)!.push(v);
      seen.add(k);
    }
    for (const k of seen) presence.set(k, (presence.get(k) ?? 0) + 1);
  }
  const keys = new Set(values.keys());
  let pagination: Pagination | undefined;
  const pageK = pick(keys, PAGE);
  const sizeK = pick(keys, SIZE);
  const offK = pick(keys, OFFSET);
  const curK = pick(keys, CURSOR);
  if (keys.has("$top") || keys.has("$skip") || keys.has("$skiptoken")) pagination = { style: "odata", params: { top: "$top", skip: "$skip" } };
  else if (curK) pagination = { style: "cursor", params: { cursor: curK, ...(sizeK ? { size: sizeK } : {}) } };
  else if (pageK) pagination = { style: "page", params: { page: pageK, ...(sizeK ? { size: sizeK } : {}) } };
  else if (offK) pagination = { style: "offset", params: { offset: offK, ...(sizeK ? { limit: sizeK } : {}) } };

  if (pagination) {
    for (const e of exchanges) {
      const body = tryParseJson(e.respBody) as any;
      if (!body || typeof body !== "object" || Array.isArray(body)) continue;
      const scopes = [body, body.d, body.meta, body.pagination, body.paging, body.page_info, body.pageInfo, body.links, body._links].filter((x) => x && typeof x === "object");
      const f = NEXT_FIELDS.find((n) => scopes.some((s) => n in s));
      if (f) {
        pagination.nextField = f;
        break;
      }
    }
  }
  const paginationKeys = new Set(pagination ? Object.values(pagination.params) : []);
  const n = exchanges.length;
  const params: Param[] = [];
  for (const [k, vs] of values) {
    if (k === "_" || /^_?(cache|cb|ts|t|nocache|timestamp)$/i.test(k)) continue; // cache busters
    const always = presence.get(k) === n;
    const special = paginationKeys.has(k) || SORT.test(k) || k.startsWith("$");
    const p: Param = {
      name: k,
      in: "query",
      required: always && n >= 3 && !special,
      schema: valueSchema(vs),
    };
    if (ODATA_SYSTEM[k]) p.description = ODATA_SYSTEM[k];
    else if (paginationKeys.has(k)) p.description = `Pagination (${pagination!.style})`;
    else if (SORT.test(k)) p.description = "Sort key";
    params.push(p);
  }
  if (odata) {
    for (const [k, d] of Object.entries(ODATA_SYSTEM)) {
      if (!values.has(k) && ["$filter", "$select", "$expand", "$orderby", "$top", "$skip"].includes(k)) {
        params.push({ name: k, in: "query", required: false, schema: { type: k === "$top" || k === "$skip" ? "integer" : "string" }, description: d });
      }
    }
    pagination ??= { style: "odata", params: { top: "$top", skip: "$skip" } };
  }
  return { params, pagination };
}
