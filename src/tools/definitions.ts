import type { JSONSchema, Operation } from "../types.js";
import type { App } from "./app.js";

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: JSONSchema;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  handler: (args: any) => Promise<unknown> | unknown;
}

const site = { type: "string", description: "Site name. Optional when only one site exists." };
const obj = (properties: Record<string, JSONSchema>, required: string[] = []): JSONSchema => ({ type: "object", properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function staticTools(app: App): ToolDef[] {
  return [
    {
      name: "site_init",
      description: "Create or update a site profile: the app URL to open and the API hosts to record. Only automate sites whose terms allow it, with your own account; client systems need the owner's written approval.",
      inputSchema: obj(
        {
          site: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,31}$", description: "Short name, e.g. crm" },
          startUrl: { type: "string", description: "The app page to open, e.g. https://app.example.com/" },
          apiHosts: { type: "array", items: { type: "string" }, description: "Extra API host suffixes beyond the app's host, e.g. api.example.com" },
          browserMode: { type: "string", enum: ["persistent", "cdp"], description: "persistent (default): own Playwright profile. cdp: attach to a Chrome started with --remote-debugging-port." },
          cdpUrl: { type: "string", description: "For cdp mode, e.g. http://127.0.0.1:9222" },
          executionMode: { type: "string", enum: ["in-page", "direct"] },
        },
        ["site", "startUrl"],
      ),
      annotations: LOCAL_WRITE,
      handler: (a) => app.siteInit(a),
    },
    {
      name: "site_configure",
      description: "Change a site's settings. writesEnabled is the site-level write switch; write operations also need enabling one by one with spec_set_enabled.",
      inputSchema: obj({
        site,
        writesEnabled: { type: "boolean" },
        apiHosts: { type: "array", items: { type: "string" } },
        executionMode: { type: "string", enum: ["in-page", "direct"] },
        runtimeHeadless: { type: "boolean", description: "Run the persistent profile headless for calls (default true)" },
        typedToolsMax: { type: "integer", minimum: 0, description: "Above this many enabled operations only discovery tools are listed (default 30)" },
        rateLimitPerSecond: { type: "number", exclusiveMinimum: 0 },
        maxResultChars: { type: "integer", minimum: 2000 },
        browserMode: { type: "string", enum: ["persistent", "cdp"] },
        cdpUrl: { type: "string" },
      }),
      annotations: { ...LOCAL_WRITE, destructiveHint: true },
      handler: (a) => app.siteConfigure(a),
    },
    { name: "site_list", description: "List configured sites with operation counts and browser state.", inputSchema: obj({}), annotations: RO, handler: () => app.siteList() },
    {
      name: "capture_start",
      description: "Open (or attach to) the site's browser and start recording the calls the front-end makes on any host (not static assets or page loads), with the UI action that triggered each. Binary bodies are kept as base64. Secrets are redacted before storage; learn_analyze picks which hosts to learn.",
      inputSchema: obj({ site, label: { type: "string", description: "What this session covers, e.g. 'orders CRUD'" } }),
      annotations: { ...LOCAL_WRITE, idempotentHint: false, openWorldHint: true },
      handler: (a) => app.captureStart(a),
    },
    {
      name: "browse",
      description:
        "Drive the site's browser yourself, e.g. to explore the app while capture_start records. snapshot lists the page's visible interactive elements by ref, with the page text; click/fill/select/press act on a ref; goto stays on the site's hosts; back goes back. Every action returns a fresh snapshot. Never types passwords: on a sign-in page ask the user to sign in. A click on a delete/remove/pay-like control needs confirm: true; use it only on test objects you created.",
      inputSchema: obj(
        {
          site,
          action: { type: "string", enum: ["snapshot", "goto", "click", "fill", "select", "press", "back"] },
          ref: { type: "integer", minimum: 1, description: "Element number from the last snapshot (click, fill, select; optional for press)" },
          url: { type: "string", description: "goto: absolute URL or path on the app" },
          value: { type: "string", description: "fill: text to type. select: option value or label." },
          key: { type: "string", description: "press: key name, e.g. Enter, Escape, Tab" },
          confirm: { type: "boolean", description: "Allow a click on a control that looks destructive" },
        },
        ["action"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (a) => app.browse(a),
    },
    { name: "capture_stop", description: "Stop recording; returns call counts per endpoint.", inputSchema: obj({ site }), annotations: LOCAL_WRITE, handler: (a) => app.captureStop(a) },
    {
      name: "capture_list",
      description: "List the site's recorded captures (id, label, source, when, how many exchanges).",
      inputSchema: obj({ site }),
      annotations: RO,
      handler: (a) => app.captureList(a),
    },
    {
      name: "capture_drop",
      description: "Delete captures and their recorded traffic, e.g. ones from an older version of the API whose shapes should no longer shape the schemas. Without confirm: true it only lists what would go.",
      inputSchema: obj({ site, captureIds: { type: "array", items: { type: "integer" }, minItems: 1 }, confirm: { type: "boolean" } }, ["captureIds"]),
      annotations: { ...LOCAL_WRITE, destructiveHint: true, idempotentHint: true },
      handler: (a) => app.captureDrop(a),
    },
    {
      name: "capture_import_har",
      description: "Load a DevTools HAR export into the site's traffic store (fallback when no browser can be attached). All hosts are kept like a capture; secrets are redacted.",
      inputSchema: obj({ site, path: { type: "string", description: "Absolute path to the .har file" } }, ["path"]),
      annotations: { ...LOCAL_WRITE, idempotentHint: false },
      handler: (a) => app.captureImportHar(a),
    },
    {
      name: "learn_analyze",
      description: "Turn captured traffic on the site's apiHosts into operations (path templates, schemas, auth, CRUD roles) and write the site's draft OpenAPI spec. Also merges a published OpenAPI/Swagger spec if one is found, and scans the recorded JavaScript bundles for endpoints and GraphQL documents never called (bundle.unseenPaths). Keeps review decisions from an earlier spec. Change apiHosts and re-run to learn other recorded hosts.",
      inputSchema: obj({
        site,
        fetchMetadata: { type: "boolean", description: "Fetch OData $metadata when not captured (default true)" },
        introspect: { type: "boolean", description: "Try GraphQL introspection (default false)" },
        minimizeHeaders: { type: "boolean", description: "Replay one safe GET per host to find the minimal header set (default false)" },
        includeNoise: { type: "boolean", description: "Also learn analytics/telemetry-looking calls on the API hosts (default false)" },
        discoverSpecs: { type: "boolean", description: "Request /openapi.json, /swagger.json, /v3/api-docs and similar once per API origin and merge a published spec (default true)" },
      }),
      annotations: { ...LOCAL_WRITE, openWorldHint: true },
      handler: (a) => app.learnAnalyze(a),
    },
    {
      name: "spec_review",
      description: "List the learned operations with risk, enabled state, sample counts and UI context, plus the auth profiles. Pass opId for one operation's detail and redacted samples.",
      inputSchema: obj({ site, filter: { type: "string" }, opId: { type: "string" } }),
      annotations: RO,
      handler: (a) => app.specReview(a),
    },
    {
      name: "spec_set_enabled",
      description: "Switch operations on or off. Disabled operations get no tool and cannot be called.",
      inputSchema: obj({ site, opIds: { type: "array", items: { type: "string" }, minItems: 1 }, enabled: { type: "boolean" } }, ["opIds", "enabled"]),
      annotations: LOCAL_WRITE,
      handler: (a) => app.specSetEnabled(a),
    },
    {
      name: "spec_update_operation",
      description: "Rename an operation, rewrite its summary/description (the naming pass), or override its destructive flag. Hand-set values survive a re-learn.",
      inputSchema: obj(
        {
          site,
          opId: { type: "string" },
          newId: { type: "string", pattern: "^[a-z0-9_]{1,56}$" },
          summary: { type: "string" },
          description: { type: "string" },
          destructive: { type: "boolean" },
        },
        ["opId"],
      ),
      annotations: LOCAL_WRITE,
      handler: (a) => app.specUpdateOperation(a),
    },
    {
      name: "session_status",
      description: "Is the site's session alive: browser state, session cookies present, bearer token expiry. probe: true makes one safe read call to be sure. Never returns secret values.",
      inputSchema: obj({ site, probe: { type: "boolean" } }),
      annotations: { ...RO, openWorldHint: true },
      handler: (a) => app.sessionStatus(a),
    },
    {
      name: "session_login",
      description: "Open a visible browser window on the site for the user to sign in themselves (MFA included). This server never handles passwords.",
      inputSchema: obj({ site, waitSeconds: { type: "integer", minimum: 0, maximum: 300, description: "Wait up to this long for the sign-in to finish (default 0)" } }),
      annotations: { ...RO, openWorldHint: true },
      handler: (a) => app.sessionLogin(a),
    },
    {
      name: "list_operations",
      description: "Find callable operations by keyword across sites (resource, summary, path).",
      inputSchema: obj({ site, filter: { type: "string" }, includeDisabled: { type: "boolean" } }),
      annotations: RO,
      handler: (a) => app.listOperations(a),
    },
    {
      name: "describe_operation",
      description: "Parameters, body schema with an example, response schema, risk and id flow of one operation.",
      inputSchema: obj({ site, opId: { type: "string" } }, ["opId"]),
      annotations: RO,
      handler: (a) => {
        const s = app.site(a.site);
        return app.describeOp(s, app.op(s, a.opId));
      },
    },
    {
      name: "call_operation",
      description:
        "Call a learned operation through the guard with your logged-in session. Use list_operations and describe_operation first. Destructive operations return the exact request without sending it unless confirm is true; dryRun always previews.",
      inputSchema: obj(
        {
          site,
          opId: { type: "string" },
          params: { type: "object", description: "Path and query parameters by name" },
          body: { description: "Request body (GraphQL: the variables object)" },
          confirm: { type: "boolean" },
          dryRun: { type: "boolean" },
          ifMatch: { type: "string", description: "ETag for If-Match" },
          skipValidation: { type: "boolean", description: "Send a body that does not match the learned schema" },
        },
        ["opId"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (a) => app.callOperation(a),
    },
    {
      name: "api_request",
      description:
        "Guarded raw call for endpoints that were never captured, limited to learned and allowlisted hosts, with the session's credentials. Writes need the site's write switch and confirm: true.",
      inputSchema: obj(
        {
          site,
          method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
          url: { type: "string", description: "Absolute URL" },
          path: { type: "string", description: "Path relative to the main learned host (instead of url)" },
          query: { type: "object" },
          body: {},
          headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra non-auth headers" },
          confirm: { type: "boolean" },
          dryRun: { type: "boolean" },
        },
        ["method"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (a) => app.apiRequest(a),
    },
  ];
}

/**
 * Inferred schemas come from few samples. In a tool's input schema, keep types and structure
 * but drop `required` and turn observed enums into examples, so valid new values are not refused.
 */
export function looseSchema(s: any): any {
  if (Array.isArray(s)) return s.map(looseSchema);
  if (!s || typeof s !== "object") return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "required") continue;
    if (k === "enum") {
      out.examples = (v as unknown[]).filter((x) => x !== null).slice(0, 5);
      continue;
    }
    if (k === "properties") out[k] = Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, looseSchema(pv)]));
    else if (k === "items" || k === "anyOf" || k === "oneOf" || k === "allOf") out[k] = looseSchema(v);
    else out[k] = v;
  }
  return out;
}

const RESERVED = new Set(["body", "confirm", "dryRun", "ifMatch", "skipValidation"]);
const safeKey = (name: string) => {
  let k = name.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^_+(?=.)/, (m) => (name.startsWith("$") ? "" : m)) || "param";
  if (RESERVED.has(k)) k = `param_${k}`;
  return k.slice(0, 64);
};

export function toolName(site: string, opId: string) {
  return `${site.replace(/-/g, "_")}_${opId}`.slice(0, 64);
}

/** One typed tool per enabled operation, for sites at or under typedToolsMax. */
export function typedTool(app: App, site: string, op: Operation): ToolDef {
  const props: Record<string, JSONSchema> = {};
  const required: string[] = [];
  const keyToParam = new Map<string, string>();
  for (const p of op.params) {
    let key = safeKey(p.name);
    while (props[key]) key = `${key}_`;
    keyToParam.set(key, p.name);
    props[key] = { ...(p.in === "path" || op.observed.source !== "traffic" ? p.schema : looseSchema(p.schema)), ...(p.description ? { description: p.description } : {}) };
    if (p.required) required.push(key);
  }
  if (op.requestBody || op.graphql) {
    const bodySchema = op.requestBody?.schema ?? { type: "object" };
    props.body = { ...(op.observed.source === "traffic" ? looseSchema(bodySchema) : bodySchema), description: op.graphql ? "GraphQL variables" : "Request body" };
    if (op.requestBody?.required) required.push("body");
  }
  if (op.destructive) props.confirm = { type: "boolean", description: "Must be true to send. Without it the tool returns the request it would send." };
  if (op.ifMatch) props.ifMatch = { type: "string", description: "ETag for If-Match" };
  props.dryRun = { type: "boolean", description: "Return the request without sending it" };
  if (op.requestBody && !op.graphql) props.skipValidation = { type: "boolean" };
  const role = op.crud.role;
  const risk = op.crud.readOnly ? "Read-only." : op.destructive ? "DESTRUCTIVE: needs confirm: true." : "Writes data.";
  return {
    name: toolName(site, op.opId),
    title: op.summary,
    description: [op.summary + ".", risk, op.description, ...op.idFlow].filter(Boolean).join(" ").slice(0, 1500),
    inputSchema: { type: "object", properties: props, required },
    annotations: {
      title: op.summary,
      readOnlyHint: op.crud.readOnly,
      destructiveHint: !op.crud.readOnly && (op.destructive || role === "update" || role === "delete"),
      idempotentHint: op.crud.readOnly || role === "delete" || (role === "update" && op.method === "PUT"),
      openWorldHint: true,
    },
    handler: (a: Record<string, unknown>) => {
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(a)) if (keyToParam.has(k)) params[keyToParam.get(k)!] = v;
      return app.callOperation({ site, opId: op.opId, params, body: a.body, confirm: a.confirm as boolean, dryRun: a.dryRun as boolean, ifMatch: a.ifMatch as string, skipValidation: a.skipValidation as boolean });
    },
  };
}
