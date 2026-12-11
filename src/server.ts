#!/usr/bin/env node
/**
 * Web API Bridge MCP server. Learns a logged-in website's internal API from its own traffic
 * and exposes it as guarded tools. stdio by default; `--http <port>` for Streamable HTTP.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Ajv } from "ajv";
import { listSites, loadProfile, sitesDir, UserError } from "./config.js";
import { App } from "./tools/app.js";
import { staticTools, type ToolDef, typedTool } from "./tools/definitions.js";

const log = (...a: unknown[]) => console.error("[web-api-bridge]", ...a);

export function buildTools(app: App): ToolDef[] {
  const tools = staticTools(app);
  for (const site of listSites()) {
    try {
      const ops = app.visibleOps(site);
      if (ops.length && ops.length <= loadProfile(site).typedToolsMax) tools.push(...ops.map((op) => typedTool(app, site, op)));
    } catch (e) {
      log(`skipping typed tools for ${site}:`, (e as Error).message);
    }
  }
  const seen = new Set<string>();
  return tools.filter((t) => !seen.has(t.name) && seen.add(t.name));
}

const text = (v: unknown) => {
  const s = JSON.stringify(v, null, 2);
  return s.length > 20_000 ? JSON.stringify(v) : s;
};

export function createServer(app: App): Server {
  const server = new Server({ name: "web-api-bridge", version: "0.1.0" }, { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS });
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  let cache: { tools: ToolDef[]; byName: Map<string, ToolDef> } | null = null;
  const validators = new WeakMap<ToolDef, ((a: unknown) => boolean) & { errors?: any } | null>();
  const tools = () => {
    if (!cache) {
      const list = buildTools(app);
      cache = { tools: list, byName: new Map(list.map((t) => [t.name, t])) };
    }
    return cache;
  };
  (server as any).__invalidate = () => (cache = null);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools().tools.map((t) => ({ name: t.name, ...(t.title ? { title: t.title } : {}), description: t.description, inputSchema: t.inputSchema as any, ...(t.annotations ? { annotations: t.annotations } : {}) })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = tools().byName.get(req.params.name);
    if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool ${req.params.name}. The tool list may have changed; list tools again.` }] };
    const args = req.params.arguments ?? {};
    let validate = validators.get(tool);
    if (validate === undefined) {
      try {
        validate = ajv.compile(tool.inputSchema);
        ajv.removeSchema(tool.inputSchema); // tools are rebuilt on every spec change; don't pile them up
      } catch {
        validate = null;
      }
      validators.set(tool, validate);
    }
    if (validate && !validate(args)) return { isError: true, content: [{ type: "text", text: `Invalid arguments: ${ajv.errorsText(validate.errors)}` }] };
    try {
      const result = await tool.handler(args);
      return { content: [{ type: "text", text: text(result) }] };
    } catch (e) {
      const err = e as UserError;
      if (!(e instanceof UserError)) log(`tool ${req.params.name} failed:`, e);
      return { isError: true, content: [{ type: "text", text: text({ error: err.code ?? "internal_error", message: err.message?.split("\n")[0] ?? String(e), ...(err.details ? { details: err.details } : {}) }) }] };
    }
  });
  return server;
}

const INSTRUCTIONS = `Turns a website the user is logged into into tools, learned from the site's own front-end traffic.
Learn a site: site_init -> capture_start (user signs in; then the user or you, with browse, clicks through every view; create/edit/delete one test object per resource) -> capture_stop -> learn_analyze -> spec_review.
Use it: typed <site>_<operation> tools for small APIs, or list_operations -> describe_operation -> call_operation.
Reads are on by default; writes need site_configure(writesEnabled: true) and spec_set_enabled per operation. Destructive calls need confirm: true; dryRun previews any call.
On login_required, call session_login and let the user sign in. Never ask for passwords. Only automate sites whose terms allow it.`;

async function main() {
  const args = process.argv.slice(2);
  const httpIdx = args.indexOf("--http");
  const dirIdx = args.indexOf("--sites-dir");
  if (dirIdx >= 0 && args[dirIdx + 1]) process.env.WAB_SITES_DIR = args[dirIdx + 1];

  const app = new App();
  const servers = new Set<Server>();
  app.onToolsChanged = () => {
    for (const s of servers) {
      (s as any).__invalidate?.();
      s.sendToolListChanged().catch(() => {});
    }
  };
  app.watch();
  log(`sites dir: ${sitesDir()}`);

  const shutdown = async () => {
    await app.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (httpIdx < 0) {
    const server = createServer(app);
    servers.add(server);
    process.stdin.on("close", shutdown);
    await server.connect(new StdioServerTransport());
    log("ready on stdio");
    return;
  }

  const port = Number(args[httpIdx + 1] ?? 8765);
  const host = process.env.WAB_HTTP_HOST ?? "127.0.0.1";
  const token = process.env.WAB_HTTP_TOKEN;
  if (!token && !["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("Set WAB_HTTP_TOKEN before binding to a non-loopback address.");
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  // Without a token, only loopback names are accepted: a web page that rebinds its own domain to
  // 127.0.0.1 (DNS rebinding) sends its own Host header and is refused.
  const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${port}`));
  http
    .createServer(async (req, res) => {
      if (!req.url?.startsWith("/mcp")) return void res.writeHead(404).end();
      if (token && req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
      if (!token && !loopbackHosts.has(req.headers.host ?? "")) return void res.writeHead(403).end("Invalid Host header");
      const sid = req.headers["mcp-session-id"] as string | undefined;
      let transport = sid ? sessions.get(sid) : undefined;
      let body: unknown;
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return void res.writeHead(400).end("invalid JSON");
        }
      }
      if (!transport) {
        if (req.method !== "POST" || !isInitializeRequest(body)) return void res.writeHead(400).end("No valid session");
        const server = createServer(app);
        const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => void sessions.set(id, t),
        });
        t.onclose = () => {
          if (t.sessionId) sessions.delete(t.sessionId);
          servers.delete(server);
        };
        servers.add(server);
        await server.connect(t);
        transport = t;
      }
      await transport.handleRequest(req, res, body);
    })
    .listen(port, host, () => log(`ready on http://${host}:${port}/mcp`));
}

const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  main().catch((e) => {
    log(e);
    process.exit(1);
  });
}
