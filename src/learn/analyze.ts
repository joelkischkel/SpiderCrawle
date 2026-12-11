/**
 * Learn: raw exchanges -> operations with a path template, schemas, an auth profile and a CRUD
 * role -> draft OpenAPI spec (review state of an earlier spec is kept).
 */
import fs from "node:fs";
import path from "node:path";
import SwaggerParser from "@apidevtools/swagger-parser";
import { hostAllowed, sitePaths } from "../config.js";
import type { Runner } from "../runtime/runner.js";
import { loadSpec, mergeReview, opKey, writeSpec } from "../spec/openapi.js";
import type { Store } from "../store/db.js";
import type { AuthProfile, Exchange, GraphQLInfo, JSONSchema, Operation, Param, SiteProfile, SiteSpec } from "../types.js";
import { apiBase, detectAuth, profileFor, profileIdFor } from "./auth.js";
import { commonPrefixLength, type Group, mapCrud, opIdFor, snake } from "./crud.js";
import { linkIds } from "./idflow.js";
import { scanBundle, type BundleFindings } from "./bundle.js";
import { asPublishedSpec, INTROSPECTION_QUERY, isOData, odataRoots, opsFromIntrospection, opsFromMetadata, opsFromPublished, parseGraphQL, parseMetadata, SPEC_PATHS, type GqlCall } from "./protocols.js";
import { inferQuery } from "./query.js";
import { inferSchema, tryParseJson } from "./schema.js";
import { applyVariance, joinSegs, templatePath, type TemplatedPath } from "./template.js";

export interface AnalyzeOptions {
  /** Fetch $metadata for OData services not seen in traffic (needs the logged-in browser). */
  fetchMetadata?: boolean;
  /** Try GraphQL introspection (needs the logged-in browser). */
  introspect?: boolean;
  /** Replay one safe GET per host, dropping one header at a time, to find the minimal auth set. */
  minimizeHeaders?: boolean;
  /** Also learn analytics/telemetry-looking calls, which are left out by default. */
  includeNoise?: boolean;
  /** Look for a published OpenAPI/Swagger document on each API origin (needs the logged-in browser). Default true. */
  discoverSpecs?: boolean;
}

const NOISE_HOST =
  /(google-analytics|googletagmanager|doubleclick|segment\.(io|com)|sentry\.io|hotjar|mixpanel|amplitude|newrelic|nr-data|datadoghq|fullstory|intercom|launchdarkly|optimizely|clarity\.ms|facebook\.net|bat\.bing)/i;
const NOISE_PATH = /\/(collect|beacon|telemetry|analytics|metrics|log|logs|rum|events?)\/?$/i;

/** Captures keep every host; learning uses the site's API hosts and, unless asked, skips analytics and telemetry. */
export function inScope(e: Pick<Exchange, "host" | "path">, apiHosts: string[], includeNoise = false): boolean {
  if (!hostAllowed(e.host, apiHosts)) return false;
  return includeNoise || !(NOISE_HOST.test(e.host) || NOISE_PATH.test(e.path));
}

const ok = (e: Exchange) => e.status >= 200 && e.status < 400;
const iso = (ts: number) => new Date(ts).toISOString();
const baseCt = (ct: string | undefined) => (ct ?? "").split(";")[0].trim() || undefined;

function paramSchema(values: string[]): JSONSchema {
  if (values.every((v) => /^\d+$/.test(v))) return { type: "integer", examples: [Number(values[0])] };
  if (values.every((v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v))) return { type: "string", format: "uuid", examples: [values[0]] };
  return { type: "string", examples: [values[0].slice(0, 60)] };
}

function bodySample(e: Exchange): unknown {
  const ct = e.reqHeaders["content-type"] ?? "";
  const j = tryParseJson(e.reqBody);
  if (j !== undefined) return j;
  if (e.reqBody && ct.includes("x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(e.reqBody));
  return undefined;
}

function responsesOf(list: Exchange[]): Operation["responses"] {
  const byStatus = new Map<number, Exchange[]>();
  for (const e of list) if (e.status > 0) byStatus.set(e.status, [...(byStatus.get(e.status) ?? []), e]);
  const out: Operation["responses"] = {};
  for (const [status, exs] of [...byStatus.entries()].sort((a, b) => a[0] - b[0])) {
    const ct = baseCt(exs[0].respHeaders["content-type"]);
    const samples = exs
      .filter((e) => !e.respTruncated)
      .slice(-20)
      .map((e) => tryParseJson(e.respBody))
      .filter((x) => x !== undefined);
    out[String(status)] = { description: status < 400 ? "Observed response" : "Observed error", ...(ct ? { contentType: ct } : {}), ...(samples.length ? { schema: inferSchema(samples) } : {}) };
  }
  return out;
}

const ROLE_SUMMARY: Record<string, (r: string, a?: string) => string> = {
  list: (r) => `List ${r.replace(/_/g, " ")}`,
  get: (r) => `Get one ${r.replace(/_/g, " ")} item`,
  create: (r) => `Create ${r.replace(/_/g, " ")}`,
  update: (r) => `Update ${r.replace(/_/g, " ")}`,
  delete: (r) => `Delete ${r.replace(/_/g, " ")}`,
  action: (r, a) => `${(a ?? "action").replace(/_/g, " ")} (${r.replace(/_/g, " ")})`,
};

function describe(op: Operation): string {
  const parts = [`${op.method} ${op.path} on ${new URL(op.server).host}.`];
  if (op.observed.samples) parts.push(`Observed ${op.observed.samples}x (status ${op.observed.statuses.join(", ")}).`);
  if (op.uiContext.length) parts.push(`Called when the user clicks ${op.uiContext.map((u) => `"${u}"`).join(" or ")}.`);
  if (op.pagination) parts.push(`Paginated (${op.pagination.style}: ${Object.values(op.pagination.params).join(", ")}).`);
  return parts.join(" ");
}

function uiOf(list: Exchange[]): string[] {
  const counts = new Map<string, number>();
  for (const e of list) if (e.uiContext) counts.set(e.uiContext, (counts.get(e.uiContext) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t]) => t);
}

function observed(list: Exchange[]): Operation["observed"] {
  return {
    samples: list.length,
    firstSeen: list.length ? iso(Math.min(...list.map((e) => e.ts))) : null,
    lastSeen: list.length ? iso(Math.max(...list.map((e) => e.ts))) : null,
    statuses: [...new Set(list.map((e) => e.status))].sort(),
    source: "traffic",
  };
}

interface RestGroup extends Group {
  server: string;
  tps: TemplatedPath[];
}

export async function analyze(profile: SiteProfile, store: Store, runner: Runner | null, opts: AnalyzeOptions = {}) {
  const hosts = store.hosts().filter((h) => hostAllowed(h, profile.apiHosts));
  const all = store.exchanges({ hosts }).filter((e) => e.status > 0 && e.method !== "OPTIONS" && inScope(e, profile.apiHosts, opts.includeNoise));
  const notes: string[] = [];
  const published = all.filter((e) => asPublishedSpec(e.respBody)).map((e) => ({ url: e.url, doc: asPublishedSpec(e.respBody) }));

  // ---- bundle scan: endpoints and GraphQL documents the app's own JavaScript names
  const apiBases = new Set(all.map((e) => apiBase(e.path)).filter((b) => b !== "/"));
  const bundle: BundleFindings = { paths: new Set(), graphql: new Map() };
  const scripts = store.index({ scripts: true }).filter((s) => !NOISE_HOST.test(s.host));
  for (const s of scripts) {
    const [ex] = store.exchanges({ scripts: true, ids: [s.id] }); // one bundle in memory at a time
    if (ex?.respBody && !ex.respBinary) scanBundle(ex.respBody, apiBases, bundle);
  }
  const exchangesOf = new Map<Operation, Exchange[]>();
  const pathValuesOf = new Map<Operation, Map<string, Set<string>>>();
  const authProfiles = detectAuth(all);
  const apFor = (url: string) => profileFor(authProfiles, url);

  // ---- GraphQL
  const gqlCalls: GqlCall[] = [];
  const rest: Exchange[] = [];
  for (const e of all) {
    const calls = parseGraphQL(e);
    if (calls) gqlCalls.push(...calls);
    else if (!/\/\$metadata$/.test(e.path) && !published.some((p) => p.url === e.url)) rest.push(e);
  }

  // ---- REST: template, vary, group
  const items = rest.map((e) => ({ host: e.host, t: templatePath(e.path), e }));
  applyVariance(items);
  const groups = new Map<string, RestGroup>();
  for (const it of items) {
    const key = `${it.host} ${it.e.method} ${joinSegs(it.t.segs)}`;
    if (!groups.has(key)) groups.set(key, { host: it.host, server: new URL(it.e.url).origin, method: it.e.method.toUpperCase(), segs: it.t.segs, exchanges: [], tps: [] });
    const g = groups.get(key)!;
    g.exchanges.push(it.e);
    g.tps.push(it.t);
  }
  const siblings = new Set([...groups.values()].map((g) => `${g.host} ${joinSegs(g.segs).replace(/\{[^}]+\}/g, "{}")}`));
  const prefixByHost = new Map<string, number>();
  for (const host of new Set([...groups.values()].map((g) => g.host))) {
    prefixByHost.set(host, commonPrefixLength([...groups.values()].filter((g) => g.host === host).map((g) => g.segs)));
  }

  const ops: Operation[] = [];
  const skipped: string[] = [];
  for (const g of groups.values()) {
    const good = g.exchanges.filter(ok);
    if (!good.length) {
      skipped.push(`${g.method} ${g.host}${joinSegs(g.segs)} (only status ${[...new Set(g.exchanges.map((e) => e.status))].join(", ")})`);
      continue;
    }
    const crud = mapCrud({ ...g, exchanges: good }, siblings, prefixByHost.get(g.host) ?? 0);
    const odataEx = g.exchanges.some(isOData);
    const values = new Map<string, Set<string>>();
    const literals = new Map<string, string>();
    for (const t of g.tps)
      for (const p of t.params) {
        if (!values.has(p.name)) values.set(p.name, new Set());
        values.get(p.name)!.add(p.value);
        if (p.literal) literals.set(p.name, p.literal);
      }
    const pathParams: Param[] = [...values.entries()].map(([name, vs]) => ({ name, in: "path", required: true, schema: paramSchema([...vs]), ...(literals.has(name) ? { odataLiteral: literals.get(name)! } : {}) }));
    const q = inferQuery(good, odataEx && crud.role === "list");
    const bodies = good.map(bodySample).filter((b) => b !== undefined);
    const reqCt = baseCt(good.find((e) => e.reqHeaders["content-type"])?.reqHeaders["content-type"]);
    const v2 = g.exchanges.some((e) => e.respHeaders["dataserviceversion"] || (e.respBody ?? "").startsWith('{"d":'));
    const op: Operation = {
      opId: opIdFor(crud),
      method: g.method,
      server: g.server,
      path: joinSegs(g.segs),
      summary: ROLE_SUMMARY[crud.role](crud.resource, crud.action),
      description: "",
      params: [...pathParams, ...q.params],
      ...(bodies.length ? { requestBody: { contentType: reqCt ?? "application/json", schema: inferSchema(bodies), required: bodies.length === good.length } } : {}),
      responses: responsesOf(g.exchanges),
      crud: { resource: crud.resource, role: crud.role, ...(crud.action ? { action: crud.action } : {}), readOnly: crud.readOnly },
      authProfile: profileIdFor(g.host, joinSegs(g.segs)),
      destructive: crud.destructive,
      enabled: crud.readOnly,
      observed: observed(g.exchanges),
      uiContext: uiOf(g.exchanges),
      idFlow: [],
      ...(crud.role === "list" && q.pagination ? { pagination: q.pagination } : {}),
      ...(odataEx ? { odata: { version: v2 ? "2" : "4" } } : {}),
      ...(g.exchanges.some((e) => e.reqHeaders["if-match"]) ? { ifMatch: true } : {}),
    } as Operation;
    op.description = describe(op);
    ops.push(op);
    exchangesOf.set(op, g.exchanges);
    pathValuesOf.set(op, values);
  }

  // ---- GraphQL operations
  const gqlGroups = new Map<string, GqlCall[]>();
  for (const c of gqlCalls) {
    const k = `${c.server}${c.path} ${c.info.operationName ?? c.info.persistedHash ?? c.info.query?.slice(0, 80)}`;
    gqlGroups.set(k, [...(gqlGroups.get(k) ?? []), c]);
  }
  const observedRootFields = new Set<string>();
  for (const calls of gqlGroups.values()) {
    const c = calls[calls.length - 1];
    const info: GraphQLInfo = { ...c.info, query: calls.map((x) => x.info.query).find(Boolean) ?? null, persistedHash: calls.map((x) => x.info.persistedHash).find(Boolean) ?? null };
    const found = !info.query && info.operationName ? bundle.graphql.get(info.operationName) : undefined;
    if (found) {
      info.recoveredQuery = found.text;
      info.operationType = found.type;
    }
    for (const m of info.query?.matchAll(/\{\s*([A-Za-z_]\w*)/g) ?? []) observedRootFields.add(m[1]);
    const name = info.operationName ?? `anonymous_${(info.persistedHash ?? "").slice(0, 8)}`;
    const mutation = info.operationType === "mutation";
    const role = !mutation ? "action" : /^(delete|remove)/i.test(name) ? "delete" : /^(create|add|insert)/i.test(name) ? "create" : /^(update|edit|set|save|rename)/i.test(name) ? "update" : "action";
    const exs = calls.map((x) => x.ex);
    const vars = calls.map((x) => x.variables).filter((v) => v && typeof v === "object");
    const responses = calls.map((x) => x.response).filter((x) => x !== undefined);
    const op: Operation = {
      opId: `gql_${snake(name)}`.slice(0, 56),
      method: info.transport,
      server: c.server,
      path: c.path,
      summary: `GraphQL ${info.operationType} ${name}`,
      description: "",
      params: [],
      requestBody: { contentType: "application/json", schema: vars.length ? inferSchema(vars) : { type: "object" }, required: false },
      responses: { "200": { description: "GraphQL response", contentType: "application/json", ...(responses.length ? { schema: inferSchema(responses) } : {}) } },
      crud: { resource: snake(name), role, action: snake(name), readOnly: !mutation },
      authProfile: profileIdFor(c.host, c.path),
      destructive: mutation && role !== "create" && role !== "update",
      enabled: !mutation,
      observed: observed(exs),
      uiContext: uiOf(exs),
      idFlow: [],
      graphql: info,
    };
    op.description = `${describe(op)} The tool's body is the GraphQL variables object.${info.query ? "" : info.recoveredQuery ? " Persisted query: its text was found in the app's bundle (recoveredQuery); calls send only the hash." : " Persisted query: only the hash is known."}`;
    ops.push(op);
    exchangesOf.set(op, exs);
  }

  // ---- OData $metadata (exact, replaces inference for the service)
  for (const root of odataRoots(all)) {
    const captured = all.find((e) => e.url.startsWith(`${root}/$metadata`) && ok(e) && !e.respTruncated && e.respBody?.includes("Edmx"));
    let xml = captured?.respBody ?? null;
    if (!xml && opts.fetchMetadata !== false && runner) {
      try {
        const res = await runner.send(profile, { method: "GET", url: `${root}/$metadata`, headers: { accept: "application/xml" } }, { authProfile: apFor(root), raw: true });
        if (res.status === 200 && res.text.includes("Edmx")) xml = res.text;
      } catch (e) {
        notes.push(`Could not fetch ${root}/$metadata: ${(e as Error).message}`);
      }
    }
    const model = xml ? parseMetadata(xml) : null;
    if (!model) {
      notes.push(`OData service ${root}: no $metadata available; operations inferred from traffic.`);
      continue;
    }
    const metaOps = opsFromMetadata(model, root, profileIdFor(new URL(root).host, new URL(root).pathname));
    const byKey = new Map(ops.map((o) => [opKey(o), o]));
    for (const m of metaOps) {
      const seen = byKey.get(opKey(m));
      if (seen) {
        m.observed = seen.observed;
        m.uiContext = seen.uiContext;
        m.enabled = seen.enabled;
        exchangesOf.set(m, exchangesOf.get(seen) ?? []);
        const pv = pathValuesOf.get(seen);
        if (pv) {
          // observed param names may differ from the metadata key names; map by position
          const names = m.params.filter((p) => p.in === "path").map((p) => p.name);
          pathValuesOf.set(m, new Map([...pv.values()].map((v, i) => [names[i] ?? `p${i}`, v])));
        }
        ops.splice(ops.indexOf(seen), 1);
      }
      m.description = `${m.description} ${describe(m)}`.trim();
      ops.push(m);
    }
    notes.push(`OData v${model.version} service ${root}: ${model.sets.length} entity sets and ${model.functions.length} functions/actions from $metadata.`);
  }

  // ---- GraphQL introspection
  if (opts.introspect && runner) {
    const endpoints = new Map([...gqlCalls].map((c) => [`${c.server}${c.path}`, c]));
    for (const [url, c] of endpoints) {
      try {
        const res = await runner.send(profile, { method: "POST", url, headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ query: INTROSPECTION_QUERY, operationName: "IntrospectionQuery" }) }, { authProfile: apFor(url), raw: true });
        const schema = (tryParseJson(res.text) as any)?.data?.__schema;
        if (!schema) {
          notes.push(`GraphQL ${url}: introspection is disabled (status ${res.status}).`);
          continue;
        }
        fs.writeFileSync(sitePaths(profile.name).graphqlSchema, JSON.stringify(schema));
        const intro = opsFromIntrospection(schema, c.server, c.path, profileIdFor(c.host, c.path), observedRootFields);
        ops.push(...intro);
        notes.push(`GraphQL ${url}: introspection added ${intro.length} root-field operations not seen in traffic.`);
      } catch (e) {
        notes.push(`GraphQL ${url}: introspection failed: ${(e as Error).message}`);
      }
    }
  }

  // ---- published OpenAPI/Swagger: captured, or found at the usual locations
  if (opts.discoverSpecs !== false && runner) {
    const origins = new Map<string, Set<string>>();
    for (const e of rest) {
      const o = new URL(e.url).origin;
      if (!origins.has(o)) origins.set(o, new Set([""]));
      if (apiBase(e.path) !== "/") origins.get(o)!.add(apiBase(e.path));
    }
    probing: for (const [origin, bases] of origins) {
      if (published.some((p) => p.url.startsWith(origin))) continue;
      for (const base of bases) {
        for (const sp of SPEC_PATHS) {
          const url = origin + base + sp;
          try {
            const res = await runner.send(profile, { method: "GET", url, headers: { accept: "application/json" } }, { authProfile: apFor(url), raw: true });
            const doc = res.status === 200 ? asPublishedSpec(res.text) : null;
            if (doc) {
              published.push({ url, doc });
              continue probing;
            }
          } catch (e) {
            notes.push(`Spec discovery stopped at ${url}: ${(e as Error).message}`);
            break probing;
          }
        }
      }
    }
  }
  for (const { url, doc } of published) {
    fs.writeFileSync(path.join(sitePaths(profile.name).dir, `published-${new URL(url).host.replace(/[^\w.-]/g, "_")}.json`), JSON.stringify(doc, null, 1));
    let deref = doc;
    try {
      deref = await SwaggerParser.dereference(structuredClone(doc), { dereference: { circular: "ignore" } });
    } catch (e) {
      notes.push(`Published spec ${url}: could not resolve all $refs (${(e as Error).message.slice(0, 200)}).`);
    }
    const pubOps = opsFromPublished(deref, url, (server, p) => profileIdFor(new URL(server).host, p));
    const byKey = new Map(ops.map((o) => [opKey(o), o]));
    let matched = 0;
    for (const m of pubOps) {
      const seen = byKey.get(opKey(m));
      if (!seen) {
        ops.push(m);
        continue;
      }
      // the published contract wins; what only traffic knows is kept
      matched++;
      m.opId = seen.opId;
      m.observed = seen.observed;
      m.uiContext = seen.uiContext;
      m.enabled = seen.enabled;
      m.pagination ??= seen.pagination;
      m.ifMatch ||= seen.ifMatch;
      m.requestBody ??= seen.requestBody;
      m.responses = { ...seen.responses, ...m.responses };
      for (const p of seen.params) if (p.in === "query" && !m.params.some((x) => x.in === "query" && x.name === p.name)) m.params.push(p);
      exchangesOf.set(m, exchangesOf.get(seen) ?? []);
      const pv = pathValuesOf.get(seen);
      if (pv) {
        const names = m.params.filter((p) => p.in === "path").map((p) => p.name);
        pathValuesOf.set(m, new Map([...pv.values()].map((v, i) => [names[i] ?? `p${i}`, v])));
      }
      ops[ops.indexOf(seen)] = m;
    }
    for (const m of pubOps) m.description = `${m.description} ${describe(m)}`.trim();
    notes.push(`Published spec ${url}: ${pubOps.length} operations, ${matched} of them seen in traffic.`);
  }

  // ---- bundle: GraphQL operations never observed (sent as full query text; unverified, so off)
  const gqlEndpoint = gqlCalls[0];
  const knownGql = new Set(ops.map((o) => o.graphql?.operationName).filter(Boolean));
  let bundleGql = 0;
  if (gqlEndpoint) {
    for (const [name, d] of bundle.graphql) {
      if (knownGql.has(name) || d.type === "subscription") continue;
      const mutation = d.type === "mutation";
      const role = !mutation ? "action" : /^(delete|remove)/i.test(name) ? "delete" : /^(create|add|insert)/i.test(name) ? "create" : /^(update|edit|set|save|rename)/i.test(name) ? "update" : "action";
      ops.push({
        opId: `gql_${snake(name)}`.slice(0, 56),
        method: "POST",
        server: gqlEndpoint.server,
        path: gqlEndpoint.path,
        summary: `GraphQL ${d.type} ${name}`,
        description: `Found in the app's JavaScript bundle, never observed in traffic. The tool's body is the GraphQL variables object.`,
        params: [],
        requestBody: { contentType: "application/json", schema: { type: "object" }, required: false },
        responses: { "200": { description: "GraphQL response", contentType: "application/json" } },
        crud: { resource: snake(name), role, action: snake(name), readOnly: !mutation },
        authProfile: profileIdFor(gqlEndpoint.host, gqlEndpoint.path),
        destructive: mutation && role !== "create" && role !== "update",
        enabled: false,
        observed: { samples: 0, firstSeen: null, lastSeen: null, statuses: [], source: "js-bundle" },
        uiContext: [],
        idFlow: [],
        graphql: { operationName: name, operationType: d.type, query: d.text, persistedHash: null, transport: "POST" },
      });
      bundleGql++;
    }
  }
  // ---- bundle: REST paths no operation covers (a static prefix of a known path counts as covered)
  const known = ops.map((o) => o.path.replace(/\{[^}]+\}/g, "{}"));
  const unseen = [...bundle.paths].filter((p) => {
    const n = p.replace(/\{param\}/g, "{}");
    return !known.some((k) => k === n || k.startsWith(`${n}/`));
  }).sort();
  if (scripts.length) fs.writeFileSync(path.join(sitePaths(profile.name).dir, "bundle-endpoints.json"), JSON.stringify({ unseenPaths: unseen, graphql: Object.fromEntries(bundle.graphql) }, null, 1));

  // ---- every operation has an auth profile
  for (const op of ops) {
    const host = new URL(op.server).host;
    if (!authProfiles.some((a) => a.id === op.authProfile)) authProfiles.push({ id: op.authProfile, host, pathPrefix: apiBase(op.path), cookies: [], staticHeaders: {}, wireHeaders: [] });
  }

  // ---- keep review state, unique ids
  const prev = loadSpec(profile.name);
  const prevKeys = new Set(prev?.ops.map(opKey) ?? []);
  const merged = mergeReview(ops, prev?.ops);

  // ---- id flow
  const flow = linkIds(
    merged.filter((o) => exchangesOf.has(o) && ["create", "list", "get", "action"].includes(o.crud.role)).map((o) => ({ opId: o.opId, role: o.crud.role, responses: exchangesOf.get(o)!.filter(ok).map((e) => tryParseJson(e.respBody)).filter(Boolean) })),
    merged.filter((o) => pathValuesOf.has(o)).map((o) => ({ opId: o.opId, values: pathValuesOf.get(o)! })),
  );
  for (const op of merged) if (flow.has(op.opId)) op.idFlow = flow.get(op.opId)!;

  const spec: SiteSpec = { site: profile.name, ops: merged, authProfiles };

  if (opts.minimizeHeaders && runner) notes.push(...(await minimizeHeaders(profile, spec, runner, all)));

  const written = await writeSpec(spec);
  return {
    spec,
    summary: {
      exchanges: all.length,
      operations: merged.length,
      newOperations: merged.filter((o) => !prevKeys.has(opKey(o))).length,
      byRole: merged.reduce<Record<string, number>>((acc, o) => ((acc[o.crud.role] = (acc[o.crud.role] ?? 0) + 1), acc), {}),
      authProfiles: authProfiles.map((a) => ({ id: a.id, host: a.host, bearer: a.bearer ? `${a.bearer.scheme}${a.bearer.jwt ? " (JWT)" : ""}` : null, cookies: a.cookies.length, csrf: a.csrf ? `${a.csrf.header} via ${a.csrf.source}` : null, staticHeaders: Object.keys(a.staticHeaders), wireHeaders: a.wireHeaders })),
      skippedGroups: skipped,
      ...(published.length ? { publishedSpecs: published.map((p) => p.url) } : {}),
      ...(scripts.length
        ? {
            bundle: {
              scripts: scripts.length,
              graphqlDocuments: bundle.graphql.size,
              graphqlAdded: bundleGql,
              unseenPaths: unseen.slice(0, 50),
              ...(unseen.length > 50 ? { more: `${unseen.length - 50} more in bundle-endpoints.json` } : {}),
              hint: "unseenPaths are named in the app's code but never called: try them with api_request (GET) or capture the views that use them.",
            },
          }
        : {}),
      notes,
      specPath: written.path,
      specValidation: written.validationError ?? "valid OpenAPI 3.1",
    },
  };
}

/** Replay one safe GET per host dropping one explicit header at a time; drop those not needed. */
async function minimizeHeaders(profile: SiteProfile, spec: SiteSpec, runner: Runner, all: Exchange[]): Promise<string[]> {
  const notes: string[] = [];
  for (const ap of spec.authProfiles) {
    const sample = [...all].reverse().find((e) => e.host === ap.host && apiBase(e.path) === ap.pathPrefix && e.method === "GET" && e.status >= 200 && e.status < 300 && !e.url.includes("<redacted"));
    if (!sample) continue;
    const probe = async (p: AuthProfile, credentials: "include" | "omit" = "include") =>
      (await runner.send(profile, { method: "GET", url: sample.url, headers: { accept: sample.reqHeaders["accept"] ?? "application/json" } }, { authProfile: p, credentials, raw: true })).status;
    try {
      const base = await probe(ap);
      if (base < 200 || base >= 300) {
        notes.push(`Minimize ${ap.host}: baseline replay returned ${base}; profile left unchanged.`);
        continue;
      }
      const dropped: string[] = [];
      for (const h of Object.keys(ap.staticHeaders)) {
        const { [h]: _, ...rest } = ap.staticHeaders;
        if ((await probe({ ...ap, staticHeaders: rest })) === base) {
          ap.staticHeaders = rest;
          dropped.push(h);
        }
      }
      for (const h of [...ap.wireHeaders]) {
        if ((await probe({ ...ap, wireHeaders: ap.wireHeaders.filter((x) => x !== h) })) === base) {
          ap.wireHeaders = ap.wireHeaders.filter((x) => x !== h);
          dropped.push(h);
        }
      }
      if (ap.bearer) {
        const { bearer: _, ...noBearer } = ap;
        if ((await probe(noBearer as AuthProfile)) === base) {
          delete ap.bearer;
          dropped.push("authorization");
        }
      }
      ap.cookiesRequired = (await probe(ap, "omit")) !== base;
      ap.minimized = true;
      notes.push(`Minimize ${ap.host}: dropped ${dropped.length ? dropped.join(", ") : "nothing"}; cookies ${ap.cookiesRequired ? "required" : "not required"}.`);
    } catch (e) {
      notes.push(`Minimize ${ap.host}: ${(e as Error).message}`);
    }
  }
  return notes;
}
