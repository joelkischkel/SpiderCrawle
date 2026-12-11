/**
 * End to end against the mock site with a real (headless) Chromium: capture -> learn ->
 * review -> read/write calls through the guard -> token refresh -> CSRF recovery -> MCP stdio.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startMockSite } from "./mock-site.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wab-e2e-"));
process.env.WAB_SITES_DIR = dir;
process.env.WAB_HEADLESS = "1";

const { App } = await import("../src/tools/app.js");
const { buildTools } = await import("../src/server.js");
const { loadSpec } = await import("../src/spec/openapi.js");

let mock: Awaited<ReturnType<typeof startMockSite>>;
const app = new App();

before(async () => {
  mock = await startMockSite();
});
after(async () => {
  await app.shutdown();
  await mock.close();
  if (process.env.WAB_KEEP) console.log(`kept ${dir}`);
  else fs.rmSync(dir, { recursive: true, force: true });
});

const op = (id: string) => loadSpec("mock")!.ops.find((o) => o.opId === id);

test("capture, learn, review, call", async (t) => {
  await t.test("site_init + capture with login and UI clicks", async () => {
    app.siteInit({ site: "mock", startUrl: `${mock.url}/` });
    const started = await app.captureStart({ label: "orders crud" });
    assert.ok(started.loginRequired, "should land on the sign-in page");
    const page = app.browsers.current("mock")!.ctx.pages()[0];
    await page.fill("input[name=username]", "me");
    await page.fill("input[name=password]", "pw");
    await page.click("text=Sign in");
    await page.waitForSelector("#load");
    // The model drives the app through browse; settle() must wait for each click's API calls.
    let snap: any = await app.browse({ action: "snapshot" });
    assert.ok(!snap.loginRequired && snap.recording);
    for (const label of ["Load orders", "New order", "Open order", "Save order", "Release", "Show lines", "Customer", "Rename customer", "Products", "Delete order", "Load orders"]) {
      const ref = snap.elements.find((e: any) => e.label === label)?.ref;
      assert.ok(ref, `no element "${label}" in snapshot`);
      if (label === "Delete order") {
        const held: any = await app.browse({ action: "click", ref });
        assert.equal(held.notClicked, true, "destructive click must need confirm");
      }
      snap = await app.browse({ action: "click", ref, confirm: label === "Delete order" });
    }
    await assert.rejects(app.browse({ action: "goto", url: "https://example.com/" }), /not one of the site's hosts/);
    const stopped = app.captureStop({});
    assert.ok(stopped.exchanges >= 15, `recorded ${stopped.exchanges}`);
    assert.ok(stopped.endpoints.some((e) => e.endpoint.includes("/api/v1/orders/{orderId}") && e.ui.includes("Delete order")));
  });

  await t.test("no secrets at rest", () => {
    const files = fs.readdirSync(path.join(dir, "mock")).filter((f) => f.startsWith("traffic.db"));
    const bytes = files.map((f) => fs.readFileSync(path.join(dir, "mock", f)).toString("latin1")).join("");
    for (const tok of mock.state.tokens) assert.ok(!bytes.includes(tok.split(".")[2]), "JWT leaked into store");
    for (const sid of mock.state.sessions) assert.ok(!bytes.includes(sid), "session cookie leaked into store");
    for (const c of mock.state.csrf.values()) assert.ok(!bytes.includes(c), "CSRF token leaked into store");
    assert.ok(bytes.includes("redacted:jwt exp="));
  });

  await t.test("learn_analyze builds a valid spec", async () => {
    const r = await app.learnAnalyze({});
    assert.equal(r.specValidation, "valid OpenAPI 3.1", String(r.specValidation));
    const ids = loadSpec("mock")!.ops.map((o) => o.opId);
    for (const id of ["orders_list", "orders_get", "orders_create", "orders_update", "orders_delete", "orders_release", "order_lines_list", "gql_get_customer", "gql_update_customer", "products_list", "products_get", "products_discontinue"]) {
      assert.ok(ids.includes(id), `missing ${id}; have ${ids.join(", ")}`);
    }
    const list = op("orders_list")!;
    assert.equal(list.pagination?.style, "page");
    assert.equal(list.enabled, true);
    assert.ok(list.uiContext.includes("Load orders"));
    const del = op("orders_delete")!;
    assert.equal(del.destructive, true);
    assert.equal(del.enabled, false);
    assert.ok(op("orders_create")!.requestBody?.schema.properties.customer);
    assert.ok(op("orders_get")!.idFlow.some((n) => n.includes("orders_create")), JSON.stringify(op("orders_get")!.idFlow));
    assert.equal(op("products_get")!.observed.samples, 1, "metadata op keeps observed samples");
    const ap = loadSpec("mock")!.authProfiles.find((a) => a.pathPrefix === "/api")!;
    assert.equal(ap.bearer?.jwt, true);
    assert.equal(ap.csrf?.source, "handshake");
    assert.equal(ap.staticHeaders["x-tenant-id"], "acme");
    const yaml = fs.readFileSync(path.join(dir, "mock", "openapi.yaml"), "utf8");
    assert.ok(!/eyJ[A-Za-z0-9_-]{5,}\.eyJ/.test(yaml), "no token in spec");
  });

  await t.test("reads work through the logged-in session", async () => {
    const r: any = await app.callOperation({ opId: "orders_list", params: { page: 1, size: 20 } });
    assert.equal(r.status, 200);
    assert.ok(r.data.items.length >= 3);
    const p: any = await app.callOperation({ opId: "products_get", params: { ID: 2 } });
    assert.equal(p.data.name, "Gadget");
    const g: any = await app.callOperation({ opId: "gql_get_customer", body: { id: "c1" } });
    assert.equal(g.data.data.customer.email, "ops@acme.test");
  });

  await t.test("writes are guarded", async () => {
    await assert.rejects(app.callOperation({ opId: "orders_create", body: { customer: "X", amount: 1 } }), /disabled/);
    await app.specSetEnabled({ opIds: ["orders_create", "orders_delete", "orders_release"], enabled: true });
    await assert.rejects(app.callOperation({ opId: "orders_create", body: { customer: "X", amount: 1 } }), /writes are off/);
    app.siteConfigure({ writesEnabled: true });
    await assert.rejects(app.callOperation({ opId: "orders_create", body: { customer: 5 } }), /learned schema/);
    const dry: any = await app.callOperation({ opId: "orders_create", body: { customer: "X", amount: 1 }, dryRun: true });
    assert.equal(dry.request.headers.authorization, "<from live session>");

    const created: any = await app.callOperation({ opId: "orders_create", body: { customer: "From Claude", amount: 7, notes: "e2e" } });
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.ok(mock.state.orders.has(id));

    const preview: any = await app.callOperation({ opId: "orders_delete", params: { orderId: id } });
    assert.equal(preview.needsConfirm, true);
    assert.ok(mock.state.orders.has(id), "not deleted without confirm");
    const deleted: any = await app.callOperation({ opId: "orders_delete", params: { orderId: id }, confirm: true });
    assert.equal(deleted.status, 204);
    assert.ok(!mock.state.orders.has(id));
    const audit = fs.readFileSync(path.join(dir, "mock", "audit.log"), "utf8");
    assert.ok(audit.includes('"op":"orders_delete"') && !audit.includes("Bearer"));
  });

  await t.test("expired token is refreshed through the app; lost CSRF is re-fetched", async () => {
    mock.state.tokens.clear();
    await app.browsers.current("mock")!.appPage().then((p) => p.evaluate(() => localStorage.removeItem("msal.accesstoken.app")));
    app.browsers.current("mock")!.wire.clear();
    const r: any = await app.callOperation({ opId: "orders_list", params: {} });
    assert.equal(r.status, 200, JSON.stringify(r));

    mock.state.csrf.clear();
    const rel: any = await app.callOperation({ opId: "orders_release", params: { orderId: 8811 }, body: {}, confirm: true });
    assert.equal(rel.status, 200, JSON.stringify(rel));
    assert.equal(mock.state.orders.get(8811)!.status, "RELEASED");
  });

  await t.test("tools: typed per operation, session status", async () => {
    const names = buildTools(app).map((t) => t.name);
    assert.ok(names.includes("mock_orders_list") && names.includes("mock_orders_delete") && names.includes("call_operation"));
    assert.ok(!names.includes("mock_orders_update"), "disabled write has no tool");
    const s: any = await app.sessionStatus({ probe: true });
    assert.equal(s.loggedIn, true);
    assert.ok(s.bearerToken.expiresInSeconds > 0);
  });
});

test("MCP over stdio uses the persisted session", async () => {
  await app.shutdown(); // release the profile lock
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", "--import", "tsx", path.resolve("src/server.ts")],
    env: { ...process.env, WAB_SITES_DIR: dir, WAB_HEADLESS: "1" } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "e2e", version: "1" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const typed = tools.find((t) => t.name === "mock_orders_get")!;
    assert.ok(typed, "typed tool listed");
    assert.equal(typed.annotations?.readOnlyHint, true);
    assert.ok((typed.inputSchema.required as string[]).includes("orderId"));
    const res: any = await client.callTool({ name: "mock_orders_get", arguments: { orderId: 8812 } });
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.status, 200, res.content[0].text);
    assert.equal(body.data.customer, "Globex");
    const bad: any = await client.callTool({ name: "call_operation", arguments: { opId: "nope" } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});
