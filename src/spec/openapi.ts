/**
 * OpenAPI 3.1 is the contract. Standard fields carry paths, parameters and schemas; x-
 * extensions carry CRUD role, auth profile, risk, review state and observation data. GraphQL
 * operations share one path, so they live under the root `x-graphql-operations` instead.
 */
import fs from "node:fs";
import SwaggerParser from "@apidevtools/swagger-parser";
import YAML from "yaml";
import { sitePaths } from "../config.js";
import { uniqueIds } from "../learn/crud.js";
import type { AuthProfile, Operation, Param, SiteSpec } from "../types.js";

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

function opObject(op: Operation, primary: string): Record<string, any> {
  const o: Record<string, any> = {
    operationId: op.opId,
    summary: op.summary,
    ...(op.description ? { description: op.description } : {}),
    tags: [op.crud.resource],
  };
  if (op.server !== primary) o.servers = [{ url: op.server }];
  if (op.params.length) {
    o.parameters = op.params.map((p) => ({
      name: p.name,
      in: p.in,
      required: p.in === "path" ? true : p.required,
      ...(p.description ? { description: p.description } : {}),
      schema: p.schema,
      ...(p.odataLiteral ? { "x-odata-literal": p.odataLiteral } : {}),
    }));
  }
  if (op.requestBody) o.requestBody = { required: op.requestBody.required, content: { [op.requestBody.contentType]: { schema: op.requestBody.schema } } };
  o.responses = Object.fromEntries(
    Object.entries(op.responses).map(([code, r]) => [code, { description: r.description, ...(r.contentType ? { content: { [r.contentType]: r.schema ? { schema: r.schema } : {} } } : {}) }]),
  );
  if (!Object.keys(o.responses).length) o.responses = { default: { description: "Not observed" } };
  o["x-crud"] = op.crud;
  o["x-auth-profile"] = op.authProfile;
  o["x-destructive"] = op.destructive;
  o["x-enabled"] = op.enabled;
  o["x-observed"] = op.observed;
  if (op.uiContext.length) o["x-ui-context"] = op.uiContext;
  if (op.idFlow.length) o["x-id-flow"] = op.idFlow;
  if (op.pagination) o["x-pagination"] = op.pagination;
  if (op.graphql) o["x-graphql"] = op.graphql;
  if (op.odata) o["x-odata"] = op.odata;
  if (op.ifMatch) o["x-if-match"] = true;
  if (op.locked && Object.keys(op.locked).length) o["x-locked"] = op.locked;
  return o;
}

function fromOpObject(o: any, method: string, path: string, server: string): Operation {
  const content = (c: any) => {
    const [ct, v] = Object.entries(c ?? {})[0] ?? [];
    return { contentType: ct as string | undefined, schema: (v as any)?.schema };
  };
  const rb = o.requestBody ? content(o.requestBody.content) : null;
  return {
    opId: o.operationId,
    method: method.toUpperCase(),
    server: o.servers?.[0]?.url ?? server,
    path,
    summary: o.summary ?? "",
    description: o.description ?? "",
    params: (o.parameters ?? []).map(
      (p: any): Param => ({ name: p.name, in: p.in, required: !!p.required, schema: p.schema ?? {}, ...(p.description ? { description: p.description } : {}), ...(p["x-odata-literal"] ? { odataLiteral: p["x-odata-literal"] } : {}) }),
    ),
    ...(rb?.contentType ? { requestBody: { contentType: rb.contentType, schema: rb.schema ?? {}, required: !!o.requestBody.required } } : {}),
    responses: Object.fromEntries(
      Object.entries(o.responses ?? {})
        .filter(([k]) => k !== "default")
        .map(([k, r]: [string, any]) => {
          const c = content(r.content);
          return [k, { description: r.description ?? "", ...(c.contentType ? { contentType: c.contentType } : {}), ...(c.schema ? { schema: c.schema } : {}) }];
        }),
    ),
    crud: o["x-crud"] ?? { resource: o.tags?.[0] ?? "api", role: "action", readOnly: method.toLowerCase() === "get" },
    authProfile: o["x-auth-profile"] ?? "",
    destructive: !!o["x-destructive"],
    enabled: !!o["x-enabled"],
    observed: o["x-observed"] ?? { samples: 0, firstSeen: null, lastSeen: null, statuses: [], source: "traffic" },
    uiContext: o["x-ui-context"] ?? [],
    idFlow: o["x-id-flow"] ?? [],
    ...(o["x-pagination"] ? { pagination: o["x-pagination"] } : {}),
    ...(o["x-graphql"] ? { graphql: o["x-graphql"] } : {}),
    ...(o["x-odata"] ? { odata: o["x-odata"] } : {}),
    ...(o["x-if-match"] ? { ifMatch: true } : {}),
    ...(o["x-locked"] ? { locked: o["x-locked"] } : {}),
  };
}

export function toOpenApi(spec: SiteSpec): Record<string, any> {
  const counts = new Map<string, number>();
  for (const op of spec.ops) counts.set(op.server, (counts.get(op.server) ?? 0) + 1);
  const primary = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "http://localhost";
  const paths: Record<string, Record<string, any>> = {};
  const extra: Record<string, any> = {};
  const sorted = [...spec.ops].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  for (const op of sorted) {
    const m = op.method.toLowerCase();
    const p = op.path.startsWith("/") ? op.path : `/${op.path}`;
    if (op.graphql || !METHODS.has(m) || paths[p]?.[m]) {
      extra[op.opId] = { "x-method": op.method, "x-server": op.server, "x-path": op.path, ...opObject(op, "") };
      continue;
    }
    paths[p] ??= {};
    paths[p][m] = opObject(op, primary);
  }
  return {
    openapi: "3.1.0",
    info: {
      title: `${spec.site} (learned web API)`,
      version: new Date().toISOString().slice(0, 10),
      description:
        "Learned by web-api-bridge from the site's own front-end traffic. Review x-enabled and x-destructive before enabling writes. Not an official API: it can change without notice.",
    },
    servers: [{ url: primary }],
    paths,
    ...(Object.keys(extra).length ? { "x-graphql-operations": extra } : {}),
    "x-auth-profiles": Object.fromEntries(spec.authProfiles.map((a) => [a.id, a])),
  };
}

export function fromOpenApi(site: string, doc: any): SiteSpec {
  const primary = doc.servers?.[0]?.url ?? "http://localhost";
  const ops: Operation[] = [];
  for (const [path, item] of Object.entries<any>(doc.paths ?? {})) {
    for (const [m, o] of Object.entries<any>(item)) if (METHODS.has(m)) ops.push(fromOpObject(o, m, path, primary));
  }
  for (const o of Object.values<any>(doc["x-graphql-operations"] ?? {})) ops.push(fromOpObject(o, o["x-method"] ?? "POST", o["x-path"], o["x-server"] ?? primary));
  const authProfiles: AuthProfile[] = Object.values(doc["x-auth-profiles"] ?? {});
  return { site, ops, authProfiles };
}

export function loadSpec(site: string): SiteSpec | null {
  const p = sitePaths(site).spec;
  if (!fs.existsSync(p)) return null;
  return fromOpenApi(site, YAML.parse(fs.readFileSync(p, "utf8")));
}

export async function validateOpenApi(doc: any): Promise<string | null> {
  try {
    await SwaggerParser.validate(structuredClone(doc));
    return null;
  } catch (e) {
    return (e as Error).message.slice(0, 2000);
  }
}

export async function writeSpec(spec: SiteSpec): Promise<{ path: string; validationError: string | null }> {
  const doc = toOpenApi(spec);
  const p = sitePaths(spec.site).spec;
  fs.writeFileSync(p, `# Generated by web-api-bridge. Review with spec_review; keep this file in git.\n${YAML.stringify(doc, { lineWidth: 0, aliasDuplicateObjects: false })}`);
  return { path: p, validationError: await validateOpenApi(doc) };
}

export function opKey(op: Operation): string {
  if (op.graphql) return `gql ${op.server}${op.path} ${op.graphql.operationName ?? op.graphql.persistedHash}`;
  return `${op.method} ${op.server}${op.path.replace(/\{[^}]+\}/g, "{}")}`;
}

/** Keep review decisions (enabled, hand-set names, descriptions, risk) across a re-learn. */
export function mergeReview(next: Operation[], prev: Operation[] | undefined): Operation[] {
  if (!prev?.length) {
    uniqueIds(next);
    return next;
  }
  const byKey = new Map(prev.map((o) => [opKey(o), o]));
  const seen = new Set<string>();
  for (const op of next) {
    const k = opKey(op);
    const p = byKey.get(k);
    if (!p) continue;
    seen.add(k);
    op.enabled = p.enabled;
    if (p.locked?.name) op.opId = p.opId;
    if (p.locked?.description) {
      op.summary = p.summary;
      op.description = p.description;
    }
    if (p.locked?.destructive) op.destructive = p.destructive;
    if (p.locked) op.locked = { ...p.locked };
    if (p.observed.firstSeen && (!op.observed.firstSeen || p.observed.firstSeen < op.observed.firstSeen)) op.observed.firstSeen = p.observed.firstSeen;
  }
  const kept = prev.filter((p) => !seen.has(opKey(p)));
  const all = [...next, ...kept];
  // locked names first so they win any collision
  const order = [...all].sort((a, b) => Number(!!b.locked?.name) - Number(!!a.locked?.name));
  uniqueIds(order);
  return all;
}
