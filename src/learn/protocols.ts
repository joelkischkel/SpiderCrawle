/**
 * Special protocols. GraphQL calls are split by operationName and keep their query text or
 * persisted-query hash. OData services are read from $metadata when it is available, which is
 * exact, instead of being inferred from samples.
 */
import { XMLParser } from "fast-xml-parser";
import type { Exchange, GraphQLInfo, JSONSchema, Operation, Param } from "../types.js";
import { mapCrud, opIdFor, snake } from "./crud.js";
import { tryParseJson } from "./schema.js";

// ---------------------------------------------------------------- GraphQL

export interface GqlCall {
  server: string;
  path: string;
  host: string;
  info: GraphQLInfo;
  variables: unknown;
  response: unknown;
  ex: Exchange;
}

/**
 * Without query text (persisted queries) the type is a guess: GET is a query (servers refuse
 * mutations over GET), a read-verb name is a query, anything else counts as a mutation, so it
 * starts disabled. A bundle scan that recovers the text settles it.
 */
export function operationTypeOf(query: string | null, name: string | null, transport: "POST" | "GET" = "POST"): GraphQLInfo["operationType"] {
  if (query) {
    const q = query.replace(/#[^\n]*/g, "");
    const m = q.match(/^\s*(?:fragment[\s\S]*?\}\s*)*(query|mutation|subscription)\b/);
    if (m) return m[1] as any;
    const m2 = q.match(/\b(query|mutation|subscription)\s+[A-Za-z_]\w*\s*[({]/);
    if (m2) return m2[1] as any;
    return "query";
  }
  if (transport === "GET") return "query";
  return name && /^(get|list|fetch|find|search|query|load|read|lookup)($|[A-Z_])/.test(name.charAt(0).toLowerCase() + name.slice(1)) ? "query" : "mutation";
}

function nameFromQuery(q: string | null): string | null {
  return q?.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/)?.[1] ?? null;
}

export function parseGraphQL(e: Exchange): GqlCall[] | null {
  let u: URL;
  try {
    u = new URL(e.url);
  } catch {
    return null;
  }
  const looksGql = /\/(graphql|gql|graph)(\/|$)/i.test(u.pathname);
  const mk = (b: any, resp: unknown, transport: "POST" | "GET"): GqlCall | null => {
    if (!b || typeof b !== "object") return null;
    const query = typeof b.query === "string" ? b.query : null;
    const hash = b.extensions?.persistedQuery?.sha256Hash ?? null;
    if (!query && !hash) return null;
    const operationName = (typeof b.operationName === "string" && b.operationName) || nameFromQuery(query);
    return {
      server: u.origin,
      path: u.pathname,
      host: u.host,
      info: { operationName, operationType: operationTypeOf(query, operationName, transport), query, persistedHash: hash, transport },
      variables: b.variables ?? {},
      response: resp,
      ex: e,
    };
  };
  if (e.method === "GET") {
    if (!u.searchParams.has("query") && !u.searchParams.has("extensions")) return null;
    if (!looksGql && !u.searchParams.has("operationName")) return null;
    const parse = (k: string) => {
      try {
        return JSON.parse(u.searchParams.get(k) ?? "null");
      } catch {
        return null;
      }
    };
    const c = mk({ query: u.searchParams.get("query"), operationName: u.searchParams.get("operationName"), variables: parse("variables"), extensions: parse("extensions") }, tryParseJson(e.respBody), "GET");
    return c ? [c] : null;
  }
  const body = tryParseJson(e.reqBody);
  const resp = tryParseJson(e.respBody);
  if (Array.isArray(body)) {
    const calls = body.map((b, i) => mk(b, Array.isArray(resp) ? resp[i] : undefined, "POST")).filter(Boolean) as GqlCall[];
    return calls.length ? calls : null;
  }
  const c = mk(body, resp, "POST");
  return c && (looksGql || c.info.query) ? [c] : null;
}

export const INTROSPECTION_QUERY = `query IntrospectionQuery { __schema { queryType { name } mutationType { name }
  types { kind name fields(includeDeprecated: false) { name description args { name type { ...T } } type { ...T } }
  inputFields { name type { ...T } } enumValues(includeDeprecated: false) { name } } } }
fragment T on __Type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }`;

/** Turn an introspection result into operations for root fields that were never observed. */
export function opsFromIntrospection(schema: any, server: string, path: string, authProfile: string, observedFields: Set<string>): Operation[] {
  const types = new Map<string, any>((schema.types ?? []).map((t: any) => [t.name, t]));
  const unwrap = (t: any): any => (t?.ofType ? unwrap(t.ofType) : t);
  const typeRef = (t: any): string => (t.kind === "NON_NULL" ? `${typeRef(t.ofType)}!` : t.kind === "LIST" ? `[${typeRef(t.ofType)}]` : t.name);
  const toSchema = (t: any, depth = 0): JSONSchema => {
    if (t.kind === "NON_NULL") return toSchema(t.ofType, depth);
    if (t.kind === "LIST") return { type: "array", items: toSchema(t.ofType, depth) };
    const named = types.get(t.name);
    if (t.kind === "ENUM") return { type: "string", enum: (named?.enumValues ?? []).map((v: any) => v.name) };
    if (t.kind === "INPUT_OBJECT") {
      if (depth > 3) return { type: "object" };
      const props: Record<string, JSONSchema> = {};
      const req: string[] = [];
      for (const f of named?.inputFields ?? []) {
        props[f.name] = toSchema(f.type, depth + 1);
        if (f.type.kind === "NON_NULL") req.push(f.name);
      }
      return { type: "object", properties: props, ...(req.length ? { required: req } : {}) };
    }
    return ({ Int: { type: "integer" }, Float: { type: "number" }, Boolean: { type: "boolean" }, String: { type: "string" }, ID: { type: "string" } } as any)[t.name] ?? {};
  };
  const selection = (t: any, depth: number): string => {
    const named = types.get(unwrap(t).name);
    if (!named || !["OBJECT", "INTERFACE"].includes(named.kind)) return "";
    const parts: string[] = [];
    for (const f of named.fields ?? []) {
      const ft = unwrap(f.type);
      if (f.args?.some((a: any) => a.type.kind === "NON_NULL")) continue;
      if (["SCALAR", "ENUM"].includes(ft.kind)) parts.push(f.name);
      else if (depth < 1) {
        const sub = selection(f.type, depth + 1);
        if (sub) parts.push(`${f.name} ${sub}`);
      }
    }
    return parts.length ? `{ ${parts.slice(0, 40).join(" ")} }` : "{ __typename }";
  };
  const ops: Operation[] = [];
  for (const [kind, rootName] of [
    ["query", schema.queryType?.name],
    ["mutation", schema.mutationType?.name],
  ] as const) {
    const root = rootName && types.get(rootName);
    for (const f of root?.fields ?? []) {
      if (observedFields.has(f.name) || f.name.startsWith("__")) continue;
      const opName = f.name[0].toUpperCase() + f.name.slice(1);
      const vars = f.args.map((a: any) => `$${a.name}: ${typeRef(a.type)}`).join(", ");
      const args = f.args.map((a: any) => `${a.name}: $${a.name}`).join(", ");
      const query = `${kind} ${opName}${vars ? `(${vars})` : ""} { ${f.name}${args ? `(${args})` : ""} ${selection(f.type, 0)} }`;
      const props: Record<string, JSONSchema> = {};
      const req: string[] = [];
      for (const a of f.args) {
        props[a.name] = toSchema(a.type);
        if (a.type.kind === "NON_NULL") req.push(a.name);
      }
      const mutation = kind === "mutation";
      const destructive = mutation && !/^(create|add|insert)/i.test(f.name);
      ops.push({
        opId: `gql_${snake(f.name)}`.slice(0, 56),
        method: "POST",
        server,
        path,
        summary: `GraphQL ${kind} ${f.name}`,
        description: f.description ?? `GraphQL ${kind} ${f.name}, from schema introspection (never observed in traffic).`,
        params: [],
        requestBody: { contentType: "application/json", schema: { type: "object", properties: props, ...(req.length ? { required: req } : {}) }, required: req.length > 0 },
        responses: { "200": { description: "GraphQL response", contentType: "application/json" } },
        crud: { resource: snake(f.name), role: mutation ? (/^(delete|remove)/i.test(f.name) ? "delete" : /^(create|add)/i.test(f.name) ? "create" : /^(update|set|edit)/i.test(f.name) ? "update" : "action") : "action", action: snake(f.name), readOnly: !mutation },
        authProfile,
        destructive,
        enabled: !mutation,
        observed: { samples: 0, firstSeen: null, lastSeen: null, statuses: [], source: "graphql-introspection" },
        uiContext: [],
        idFlow: [],
        graphql: { operationName: opName, operationType: kind, query, persistedHash: null, transport: "POST" },
      });
    }
  }
  return ops;
}

// ---------------------------------------------------------------- OData

export function isOData(e: Exchange): boolean {
  if (/\/\$metadata(\b|$)/.test(e.path)) return true;
  if (/[?&]\$(filter|select|expand|top|skip|orderby|format|count|inlinecount)=/.test(e.url)) return true;
  if (e.respHeaders["odata-version"] || e.respHeaders["dataserviceversion"]) return true;
  const b = e.respBody ?? "";
  return b.includes('"@odata.context"') || b.includes('"odata.metadata"') || b.includes('"__metadata"');
}

/** Candidate OData service roots (origin + path) seen in traffic. */
export function odataRoots(exchanges: Exchange[]): Set<string> {
  const roots = new Set<string>();
  for (const e of exchanges) {
    const u = new URL(e.url);
    const mi = u.pathname.indexOf("/$metadata");
    if (mi >= 0) {
      roots.add(u.origin + u.pathname.slice(0, mi));
      continue;
    }
    const ctx = (tryParseJson(e.respBody) as any)?.["@odata.context"];
    if (typeof ctx === "string" && ctx.includes("$metadata")) {
      const abs = new URL(ctx.split("$metadata")[0], e.url);
      roots.add(abs.origin + abs.pathname.replace(/\/$/, ""));
    }
  }
  return roots;
}

export interface EdmModel {
  version: "2" | "4";
  sets: { name: string; type: EdmType; creatable: boolean; updatable: boolean; deletable: boolean }[];
  functions: { name: string; kind: "v2-import" | "v4-action" | "v4-function"; httpMethod: string; params: { name: string; type: string; nullable: boolean }[]; boundTo?: string; namespace: string }[];
  complex: Map<string, EdmType>;
}
interface EdmType {
  name: string;
  keys: { name: string; type: string }[];
  props: { name: string; type: string; nullable: boolean; maxLength?: number }[];
  navs: string[];
}

const ARR = new Set(["Schema", "EntityType", "ComplexType", "Property", "NavigationProperty", "PropertyRef", "EntityContainer", "EntitySet", "FunctionImport", "ActionImport", "Action", "Function", "Parameter"]);

export function parseMetadata(xml: string): EdmModel | null {
  let doc: any;
  try {
    doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", removeNSPrefix: true, isArray: (n, _path, _leaf, isAttribute) => !isAttribute && ARR.has(n) }).parse(xml);
  } catch {
    return null;
  }
  const edmx = doc?.Edmx;
  if (!edmx) return null;
  const version: "2" | "4" = String(edmx.Version).startsWith("4") ? "4" : "2";
  const schemas: any[] = edmx.DataServices?.Schema ?? [];
  const types = new Map<string, EdmType>();
  const complex = new Map<string, EdmType>();
  const readType = (t: any): EdmType => ({
    name: t.Name,
    keys: [],
    props: (t.Property ?? []).map((p: any) => ({ name: p.Name, type: p.Type, nullable: p.Nullable !== "false", ...(p.MaxLength && /^\d+$/.test(p.MaxLength) ? { maxLength: Number(p.MaxLength) } : {}) })),
    navs: (t.NavigationProperty ?? []).map((n: any) => n.Name),
  });
  for (const s of schemas) {
    for (const t of s.EntityType ?? []) {
      const et = readType(t);
      et.keys = (t.Key?.PropertyRef ?? []).map((r: any) => ({ name: r.Name, type: et.props.find((p) => p.name === r.Name)?.type ?? "Edm.String" }));
      types.set(`${s.Namespace}.${t.Name}`, et);
      if (s.Alias) types.set(`${s.Alias}.${t.Name}`, et);
    }
    for (const t of s.ComplexType ?? []) {
      complex.set(`${s.Namespace}.${t.Name}`, readType(t));
      if (s.Alias) complex.set(`${s.Alias}.${t.Name}`, readType(t));
    }
  }
  const model: EdmModel = { version, sets: [], functions: [], complex };
  const flag = (o: any, k: string) => o[k] !== "false" && o[`sap:${k}`] !== "false";
  for (const s of schemas) {
    for (const c of s.EntityContainer ?? []) {
      for (const es of c.EntitySet ?? []) {
        const t = types.get(es.EntityType);
        if (t) model.sets.push({ name: es.Name, type: t, creatable: flag(es, "creatable"), updatable: flag(es, "updatable"), deletable: flag(es, "deletable") });
      }
      for (const fi of c.FunctionImport ?? []) {
        if (version === "2") {
          model.functions.push({ name: fi.Name, kind: "v2-import", httpMethod: (fi.HttpMethod ?? "GET").toUpperCase(), namespace: s.Namespace, params: (fi.Parameter ?? []).map((p: any) => ({ name: p.Name, type: p.Type, nullable: p.Nullable !== "false" })) });
        }
      }
    }
  }
  if (version === "4") {
    for (const s of schemas) {
      const imports = new Set<string>();
      for (const c of s.EntityContainer ?? []) for (const ai of [...(c.ActionImport ?? []), ...(c.FunctionImport ?? [])]) imports.add(ai.Name);
      for (const [list, kind] of [
        [s.Action ?? [], "v4-action"],
        [s.Function ?? [], "v4-function"],
      ] as const) {
        for (const a of list) {
          let params = (a.Parameter ?? []).map((p: any) => ({ name: p.Name, type: p.Type, nullable: p.Nullable !== "false" }));
          const bound = a.IsBound === "true";
          if (!bound && !imports.has(a.Name)) continue;
          let boundTo: string | undefined;
          if (bound && params.length) {
            boundTo = params[0].type;
            params = params.slice(1);
          }
          model.functions.push({ name: a.Name, kind, httpMethod: kind === "v4-action" ? "POST" : "GET", params, boundTo, namespace: s.Namespace });
        }
      }
    }
  }
  return model;
}

function edmSchema(type: string, version: "2" | "4", model: EdmModel, depth = 0): JSONSchema {
  const coll = type.match(/^Collection\((.+)\)$/);
  if (coll) return { type: "array", items: edmSchema(coll[1], version, model, depth) };
  const ct = model.complex.get(type);
  if (ct) return depth > 3 ? { type: "object" } : entitySchema(ct, version, model, depth + 1);
  switch (type) {
    case "Edm.String":
      return { type: "string" };
    case "Edm.Boolean":
      return { type: "boolean" };
    case "Edm.Byte":
    case "Edm.SByte":
    case "Edm.Int16":
    case "Edm.Int32":
      return { type: "integer" };
    case "Edm.Int64":
      return version === "2" ? { type: "string", description: "Int64 as string" } : { type: "integer" };
    case "Edm.Decimal":
      return version === "2" ? { type: "string", description: "Decimal as string" } : { type: ["number", "string"] };
    case "Edm.Double":
    case "Edm.Single":
      return { type: "number" };
    case "Edm.Guid":
      return { type: "string", format: "uuid" };
    case "Edm.DateTimeOffset":
      return { type: "string", format: "date-time" };
    case "Edm.Date":
      return { type: "string", format: "date" };
    case "Edm.DateTime":
      return { type: "string", description: "OData v2 date, e.g. /Date(1700000000000)/ or 2024-01-31T00:00:00" };
    default:
      return { type: "string", description: type };
  }
}

function entitySchema(t: EdmType, version: "2" | "4", model: EdmModel, depth = 0): JSONSchema {
  const properties: Record<string, JSONSchema> = {};
  for (const p of t.props) {
    const s = edmSchema(p.type, version, model, depth);
    if (p.maxLength && s.type === "string") s.maxLength = p.maxLength;
    if (p.nullable && s.type && !Array.isArray(s.type)) s.type = [s.type, "null"];
    properties[p.name] = s;
  }
  return { type: "object", properties };
}

const keyTemplate = (keys: { name: string }[]) => (keys.length === 1 ? `({${keys[0].name}})` : `(${keys.map((k) => `${k.name}={${k.name}}`).join(",")})`);
const keyParams = (keys: { name: string; type: string }[], version: "2" | "4", model: EdmModel): Param[] =>
  keys.map((k) => ({ name: k.name, in: "path", required: true, schema: edmSchema(k.type, version, model), odataLiteral: k.type === "Edm.Guid" && version === "4" ? "Edm.Guid4" : k.type }));

export function opsFromMetadata(model: EdmModel, root: string, authProfile: string): Operation[] {
  const u = new URL(root);
  const server = u.origin;
  const base = u.pathname.replace(/\/$/, "");
  const v = model.version;
  const ops: Operation[] = [];
  const observed = { samples: 0, firstSeen: null, lastSeen: null, statuses: [] as number[], source: "odata-metadata" as const };
  const mk = (o: Partial<Operation> & Pick<Operation, "opId" | "method" | "path" | "crud" | "summary">): Operation => ({
    server,
    description: "",
    params: [],
    responses: { "200": { description: "OK", contentType: "application/json" } },
    authProfile,
    destructive: false,
    enabled: o.crud.readOnly,
    observed: { ...observed },
    uiContext: [],
    idFlow: [],
    odata: { version: v },
    ...o,
  });
  const wrapList = (s: JSONSchema) => (v === "4" ? { type: "object", properties: { value: { type: "array", items: s } } } : { type: "object", properties: { d: { type: "object", properties: { results: { type: "array", items: s } } } } });
  const wrapOne = (s: JSONSchema) => (v === "4" ? s : { type: "object", properties: { d: s } });
  for (const es of model.sets) {
    const r = snake(es.name);
    const ent = entitySchema(es.type, v, model);
    const keys = keyParams(es.type.keys, v, model);
    const coll = `${base}/${es.name}`;
    const item = `${coll}${keyTemplate(es.type.keys)}`;
    const nav = es.type.navs.length ? ` Navigation properties for $expand: ${es.type.navs.join(", ")}.` : "";
    const sys: Param[] = [
      ["$filter", "OData filter, e.g. Status eq 'OPEN'"],
      ["$select", "Comma-separated properties"],
      ["$expand", "Navigation properties to expand"],
      ["$orderby", "Sort, e.g. CreatedAt desc"],
      ["$top", "Max rows"],
      ["$skip", "Rows to skip"],
      v === "4" ? ["$count", "true to include total count"] : ["$inlinecount", "allpages to include total count"],
    ].map(([name, description]) => ({ name, in: "query" as const, required: false, description, schema: { type: name === "$top" || name === "$skip" ? "integer" : "string" } }));
    ops.push(mk({ opId: `${r}_list`, method: "GET", path: coll, summary: `List ${es.name}`, description: `Query the ${es.name} entity set.${nav}`, params: sys, responses: { "200": { description: "OK", contentType: "application/json", schema: wrapList(ent) } }, crud: { resource: r, role: "list", readOnly: true }, pagination: { style: "odata", params: { top: "$top", skip: "$skip" }, nextField: v === "4" ? "@odata.nextLink" : "__next" }, odata: { version: v, entitySet: es.name } }));
    if (keys.length) {
      ops.push(mk({ opId: `${r}_get`, method: "GET", path: item, summary: `Get one ${es.name} by key`, description: `Read one ${es.type.name} by key.${nav}`, params: [...keys, sys[1], sys[2]], responses: { "200": { description: "OK", contentType: "application/json", schema: wrapOne(ent) } }, crud: { resource: r, role: "get", readOnly: true }, odata: { version: v, entitySet: es.name }, ifMatch: false }));
      if (es.updatable)
        ops.push(mk({ opId: `${r}_update`, method: "PATCH", path: item, summary: `Update a ${es.type.name}`, description: `Change fields of one ${es.type.name}. Send only the fields to change.`, params: keys, requestBody: { contentType: "application/json", schema: ent, required: true }, responses: { "204": { description: "Updated" } }, crud: { resource: r, role: "update", readOnly: false }, odata: { version: v, entitySet: es.name, ...(v === "2" ? { tunnelMethod: "MERGE" } : {}) }, ifMatch: true }));
      if (es.deletable)
        ops.push(mk({ opId: `${r}_delete`, method: "DELETE", path: item, summary: `Delete a ${es.type.name}`, description: `Delete one ${es.type.name} by key.`, params: keys, responses: { "204": { description: "Deleted" } }, crud: { resource: r, role: "delete", readOnly: false }, destructive: true, odata: { version: v, entitySet: es.name }, ifMatch: true }));
    }
    if (es.creatable)
      ops.push(mk({ opId: `${r}_create`, method: "POST", path: coll, summary: `Create a ${es.type.name}`, description: `Create a ${es.type.name} in ${es.name}.`, requestBody: { contentType: "application/json", schema: ent, required: true }, responses: { "201": { description: "Created", contentType: "application/json", schema: wrapOne(ent) } }, crud: { resource: r, role: "create", readOnly: false }, odata: { version: v, entitySet: es.name } }));
  }
  for (const f of model.functions) {
    const name = snake(f.name);
    const readOnly = f.httpMethod === "GET";
    const pschema = (p: { type: string }) => edmSchema(p.type, v, model);
    if (f.kind === "v2-import") {
      ops.push(mk({ opId: name, method: f.httpMethod === "GET" ? "GET" : "POST", path: `${base}/${f.name}`, summary: `Function ${f.name}`, description: `OData function import ${f.name}.`, params: f.params.map((p) => ({ name: p.name, in: "query", required: !p.nullable, schema: pschema(p), odataLiteral: p.type })), crud: { resource: name, role: "action", action: name, readOnly }, destructive: !readOnly }));
      continue;
    }
    let path = `${base}/${f.name}`;
    let params: Param[] = [];
    let resource = name;
    if (f.boundTo) {
      const isColl = /^Collection\(/.test(f.boundTo);
      const tname = f.boundTo.replace(/^Collection\((.+)\)$/, "$1");
      const es = model.sets.find((s) => `${f.namespace}.${s.type.name}` === tname || tname.endsWith(`.${s.type.name}`));
      if (!es) continue;
      resource = snake(es.name);
      path = isColl ? `${base}/${es.name}/${f.namespace}.${f.name}` : `${base}/${es.name}${keyTemplate(es.type.keys)}/${f.namespace}.${f.name}`;
      if (!isColl) params = keyParams(es.type.keys, v, model);
    }
    if (f.kind === "v4-function") {
      path += `(${f.params.map((p) => `${p.name}={${p.name}}`).join(",")})`;
      params = [...params, ...f.params.map((p) => ({ name: p.name, in: "path" as const, required: true, schema: pschema(p), odataLiteral: p.type }))];
      ops.push(mk({ opId: `${resource === name ? "" : resource + "_"}${name}`, method: "GET", path, summary: `Function ${f.name}`, description: `OData function ${f.name}.`, params, crud: { resource, role: "action", action: name, readOnly: true } }));
    } else {
      const props = Object.fromEntries(f.params.map((p) => [p.name, pschema(p)]));
      const req = f.params.filter((p) => !p.nullable).map((p) => p.name);
      ops.push(mk({ opId: `${resource === name ? "" : resource + "_"}${name}`, method: "POST", path, summary: `Action ${f.name}`, description: `OData action ${f.name}.`, params, requestBody: { contentType: "application/json", schema: { type: "object", properties: props, ...(req.length ? { required: req } : {}) }, required: req.length > 0 }, crud: { resource, role: "action", action: name, readOnly: false }, destructive: true }));
    }
  }
  return ops;
}

// ---------------------------------------------------------------- published OpenAPI / Swagger

export const SPEC_PATHS = ["/openapi.json", "/swagger.json", "/v3/api-docs", "/v2/api-docs", "/api-docs", "/swagger/v1/swagger.json"];

/** A published OpenAPI 3 or Swagger 2 document in a response body, or null. */
export function asPublishedSpec(text: string | null | undefined): any | null {
  if (!text?.includes('"paths"')) return null;
  const d = tryParseJson(text) as any;
  return d && typeof d === "object" && (d.openapi || d.swagger) && d.paths && typeof d.paths === "object" ? d : null;
}

/** Schemas that stand alone: $refs left by circular types become a note, depth is capped. */
function standalone(s: any, depth = 0): any {
  if (Array.isArray(s)) return s.map((x) => standalone(x, depth + 1));
  if (!s || typeof s !== "object") return s;
  if (depth > 24) return {};
  if (typeof s.$ref === "string") return { description: `circular: ${s.$ref}` };
  return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, standalone(v, depth + 1)]));
}

const firstContent = (c: any): [string | undefined, any] => {
  const ct = c?.["application/json"] ? "application/json" : Object.keys(c ?? {})[0];
  return [ct, ct ? c[ct]?.schema : undefined];
};

/** Operations from a dereferenced published spec (OpenAPI 3 or Swagger 2), named and rated like learned ones. */
export function opsFromPublished(doc: any, specUrl: string, authProfileFor: (server: string, path: string) => string): Operation[] {
  const v2 = !!doc.swagger;
  let base: URL;
  try {
    base = v2 ? new URL(doc.basePath ?? "/", doc.host ? `${new URL(specUrl).protocol}//${doc.host}` : specUrl) : new URL(doc.servers?.[0]?.url ?? "/", specUrl);
  } catch {
    base = new URL("/", specUrl); // server URL with {variables}
  }
  const server = base.origin;
  const prefix = base.pathname.replace(/\/$/, "");
  const host = base.host;
  const siblings = new Set(Object.keys(doc.paths).map((p) => `${host} ${(prefix + p).replace(/\{[^}]+\}/g, "{}")}`));
  const ops: Operation[] = [];
  for (const [p, item] of Object.entries<any>(doc.paths)) {
    for (const m of ["get", "put", "post", "delete", "patch", "head"]) {
      const o = item?.[m];
      if (!o) continue;
      const path = prefix + p;
      const method = m.toUpperCase();
      const declared = [...(item.parameters ?? []), ...(o.parameters ?? [])];
      const params: Param[] = declared
        .filter((x: any) => x.in === "path" || x.in === "query")
        .map((x: any) => ({
          name: x.name,
          in: x.in,
          required: x.in === "path" || !!x.required,
          schema: standalone(x.schema ?? Object.fromEntries(["type", "format", "enum", "items", "default", "minimum", "maximum"].filter((k) => k in x).map((k) => [k, x[k]]))),
          ...(x.description ? { description: x.description } : {}),
        }));
      for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) if (!params.some((x) => x.in === "path" && x.name === name)) params.push({ name, in: "path", required: true, schema: { type: "string" } });
      let body: Operation["requestBody"];
      if (v2) {
        const b = declared.find((x: any) => x.in === "body");
        const form = declared.filter((x: any) => x.in === "formData");
        const ct = (o.consumes ?? doc.consumes)?.[0] ?? (form.length ? "application/x-www-form-urlencoded" : "application/json");
        if (b) body = { contentType: ct, schema: standalone(b.schema ?? {}), required: !!b.required };
        else if (form.length) body = { contentType: ct, schema: { type: "object", properties: Object.fromEntries(form.map((f: any) => [f.name, standalone({ type: f.type === "file" ? "string" : f.type })])) }, required: form.some((f: any) => f.required) };
      } else if (o.requestBody) {
        const [ct, schema] = firstContent(o.requestBody.content);
        if (ct) body = { contentType: ct, schema: standalone(schema ?? {}), required: !!o.requestBody.required };
      }
      const responses: Operation["responses"] = {};
      for (const [code, r] of Object.entries<any>(o.responses ?? {})) {
        if (!/^\d{3}$/.test(code)) continue;
        const [ct, schema] = v2 ? [(o.produces ?? doc.produces)?.[0] ?? (r.schema ? "application/json" : undefined), r.schema] : firstContent(r.content);
        responses[code] = { description: r.description ?? "", ...(ct ? { contentType: ct } : {}), ...(schema ? { schema: standalone(schema) } : {}) };
      }
      const crud = mapCrud({ host, method, segs: path.split("/"), exchanges: [] }, siblings, 0);
      const okSchema = Object.entries(responses).find(([c]) => c.startsWith("2"))?.[1].schema;
      if (crud.role === "get" && !path.endsWith("}") && okSchema?.type === "array") crud.role = "list";
      ops.push({
        opId: opIdFor(crud),
        method,
        server,
        path,
        summary: o.summary || `${method} ${path}`,
        description: [o.description, o.deprecated ? "Deprecated." : "", o.operationId ? `Published operationId: ${o.operationId}.` : ""].filter(Boolean).join(" "),
        params,
        ...(body ? { requestBody: body } : {}),
        responses,
        crud: { resource: crud.resource, role: crud.role, ...(crud.action ? { action: crud.action } : {}), readOnly: crud.readOnly },
        authProfile: authProfileFor(server, path),
        destructive: crud.destructive,
        enabled: crud.readOnly,
        observed: { samples: 0, firstSeen: null, lastSeen: null, statuses: [], source: "published-openapi" },
        uiContext: [],
        idFlow: [],
      });
    }
  }
  return ops;
}
