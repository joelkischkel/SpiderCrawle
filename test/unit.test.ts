import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactBody, redactHeaders, redactUrl, storeBody } from "../src/capture/redact.js";
import { inScope } from "../src/learn/analyze.js";
import { Store } from "../src/store/db.js";
import { mapCrud, opIdFor } from "../src/learn/crud.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { scanBundle } from "../src/learn/bundle.js";
import { operationTypeOf, opsFromPublished, parseMetadata } from "../src/learn/protocols.js";
import { Runner } from "../src/runtime/runner.js";
import { sendDirect } from "../src/runtime/executor.js";
import { siteCookies } from "../src/runtime/session.js";
import { inferSchema } from "../src/learn/schema.js";
import { applyVariance, joinSegs, templatePath } from "../src/learn/template.js";
import { buildRequest, formatODataLiteral } from "../src/runtime/executor.js";
import { fitResult } from "../src/runtime/guard.js";
import type { Exchange, Operation } from "../src/types.js";

const jwt = (exp: number) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "u", exp })).toString("base64url")}.c2lnbmF0dXJl`;

test("templatePath turns id segments into named parameters", () => {
  const t = templatePath("/orders/8812/lines/3");
  assert.equal(joinSegs(t.segs), "/orders/{orderId}/lines/{lineId}");
  assert.deepEqual(
    t.params.map((p) => [p.name, p.value]),
    [
      ["orderId", "8812"],
      ["lineId", "3"],
    ],
  );
  assert.equal(joinSegs(templatePath("/api/users/3f2a9c1e-1d2b-4c3d-8e9f-0a1b2c3d4e5f").segs), "/api/users/{userId}");
  assert.equal(joinSegs(templatePath("/api/v2/categories/12").segs), "/api/v2/categories/{categoryId}");
  assert.equal(joinSegs(templatePath("/api/getAllProductionOrdersForPlant").segs), "/api/getAllProductionOrdersForPlant");
});

test("templatePath handles OData key predicates", () => {
  const single = templatePath("/odata/Orders('8812')");
  assert.equal(joinSegs(single.segs), "/odata/Orders({orderId})");
  assert.deepEqual(single.params[0], { name: "orderId", value: "8812", literal: "Edm.String" });
  const composite = templatePath("/odata/OrderItems(OrderID=1,Line='A')");
  assert.equal(joinSegs(composite.segs), "/odata/OrderItems(OrderID={OrderID},Line={Line})");
  assert.equal(composite.params[1].literal, "Edm.String");
});

test("applyVariance parameterizes varying names under a collection only", () => {
  const items = ["/users/alice", "/users/bob", "/users/carol", "/users", "/api/orders", "/api/customers", "/api/products"].map((p) => ({ host: "h", t: templatePath(p) }));
  applyVariance(items);
  const out = items.map((i) => joinSegs(i.t.segs));
  assert.deepEqual(out.slice(0, 3), ["/users/{userId}", "/users/{userId}", "/users/{userId}"]);
  assert.deepEqual(out.slice(4), ["/api/orders", "/api/customers", "/api/products"]);
});

test("inferSchema: required, enum, formats, nullable", () => {
  const s = inferSchema([
    { id: 1, status: "OPEN", at: "2026-01-01T10:00:00Z", mail: "a@b.co", note: null },
    { id: 2, status: "OPEN", at: "2026-01-02T10:00:00Z", mail: "c@d.co", note: "x" },
    { id: 3, status: "DONE", at: "2026-01-03T10:00:00Z", mail: "e@f.co" },
    { id: 4, status: "DONE", at: "2026-01-04T10:00:00Z", mail: "g@h.co" },
  ]);
  assert.deepEqual(s.required, ["id", "status", "at", "mail"]);
  assert.equal(s.properties.id.type, "integer");
  assert.deepEqual(s.properties.status.enum, ["DONE", "OPEN"]);
  assert.equal(s.properties.at.format, "date-time");
  assert.equal(s.properties.mail.format, "email");
  assert.deepEqual(s.properties.note.type, ["string", "null"]);
});

test("redaction keeps shape, drops secrets", () => {
  const token = jwt(1900000000);
  const h = redactHeaders({ Authorization: `Bearer ${token}`, Cookie: "sid=abc123; theme=dark", "X-CSRF-Token": "Fetch", "X-Api-Key": "k-123", "X-Tenant": "acme" });
  assert.equal(h.authorization, "Bearer <redacted:jwt exp=1900000000>");
  assert.equal(h.cookie, "sid=<redacted>; theme=<redacted>");
  assert.equal(h["x-csrf-token"], "Fetch");
  assert.equal(h["x-api-key"], "<redacted>");
  assert.equal(h["x-tenant"], "acme");
  const b = JSON.parse(redactBody(JSON.stringify({ user: "u", password: "hunter2", nested: { access_token: token, note: `see ${token}` } }))!);
  assert.equal(b.password, "<redacted>");
  assert.equal(b.nested.access_token, "<redacted>");
  assert.ok(!JSON.stringify(b).includes(token));
  assert.ok(!redactUrl("https://x.test/cb?code=1&token=secret").includes("secret"));
});

const ex = (method: string, path: string, req?: unknown, resp?: unknown): Exchange => ({
  captureId: 1,
  ts: 0,
  method,
  url: `https://h${path}`,
  host: "h",
  path,
  reqHeaders: {},
  reqBody: req ? JSON.stringify(req) : null,
  status: 200,
  respHeaders: {},
  respBody: resp ? JSON.stringify(resp) : null,
  respTruncated: false,
  pageUrl: null,
  uiContext: null,
  resourceType: "fetch",
});

test("mapCrud maps verbs, resources, actions and risk", () => {
  const siblings = new Set(["h /api/orders/{}", "h /api/orders"]);
  const g = (method: string, segs: string[], exs: Exchange[] = []) => mapCrud({ host: "h", method, segs, exchanges: exs }, siblings, 2);
  const list = g("GET", ["", "api", "orders"], [ex("GET", "/api/orders", undefined, { items: [{ id: 1 }] })]);
  assert.equal(opIdFor(list), "orders_list");
  assert.equal(opIdFor(g("POST", ["", "api", "orders"])), "orders_create");
  assert.equal(opIdFor(g("GET", ["", "api", "orders", "{orderId}"])), "orders_get");
  const del = g("DELETE", ["", "api", "orders", "{orderId}"]);
  assert.equal(opIdFor(del), "orders_delete");
  assert.equal(del.destructive, true);
  const rel = g("POST", ["", "api", "orders", "{orderId}", "release"]);
  assert.equal(opIdFor(rel), "orders_release");
  assert.equal(rel.destructive, true);
  // only GET/HEAD are reads: read-sounding POSTs need the write switch, but not confirm
  const search = g("POST", ["", "api", "search"]);
  assert.deepEqual([search.readOnly, search.destructive], [false, false]);
  for (const verb of ["resolve", "checkOut", "loadAndApprove"]) assert.equal(g("POST", ["", "api", "tickets", "{ticketId}", verb]).readOnly, false, verb);
  assert.equal(opIdFor(g("GET", ["", "api", "orders", "{orderId}", "lines"], [ex("GET", "/x", undefined, [{ a: 1 }])])), "order_lines_list");
  assert.equal(opIdFor(g("POST", ["", "api", "posts"])), "posts_create");
});

test("OData literals and request building", () => {
  assert.equal(formatODataLiteral("O'Neil", "Edm.String"), "'O''Neil'");
  assert.equal(formatODataLiteral("abc", "Edm.Guid", "2"), "guid'abc'");
  const op = {
    opId: "orders_get",
    method: "GET",
    server: "https://h",
    path: "/odata/Orders({OrderID})",
    params: [
      { name: "OrderID", in: "path", required: true, schema: {}, odataLiteral: "Edm.String" },
      { name: "$select", in: "query", required: false, schema: {} },
    ],
    odata: { version: "2" },
  } as unknown as Operation;
  const r = buildRequest(op, { params: { OrderID: "A 1", $select: "ID" } });
  assert.equal(r.url, "https://h/odata/Orders('A%201')?%24select=ID");
  assert.equal(r.headers.accept, "application/json");
  assert.throws(() => buildRequest(op, { params: { OrderID: "1", nope: 1 } }), /Unknown parameter/);
});

test("fitResult keeps as many items as fit", () => {
  const data = { items: Array.from({ length: 500 }, (_, i) => ({ id: i, text: "x".repeat(100) })), total: 500 };
  const r = fitResult(data, 10_000);
  assert.ok(JSON.stringify(r.data).length <= 10_000);
  assert.equal((r.truncated as any).totalItems, 500);
  assert.ok((r.data as any).items.length > 10);
});

test("parseMetadata reads OData v2 SAP annotations", () => {
  const xml = `<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:sap="http://www.sap.com/Protocols/SAPData"><edmx:DataServices><Schema Namespace="Z_SRV" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
    <EntityType Name="Order"><Key><PropertyRef Name="OrderID"/></Key><Property Name="OrderID" Type="Edm.String" Nullable="false"/></EntityType>
    <EntityContainer Name="C"><EntitySet Name="Orders" EntityType="Z_SRV.Order" sap:deletable="false"/>
    <FunctionImport Name="ReleaseOrder" m:HttpMethod="POST" xmlns:m="x"><Parameter Name="OrderID" Type="Edm.String"/></FunctionImport></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`;
  const m = parseMetadata(xml)!;
  assert.equal(m.version, "2");
  assert.equal(m.sets[0].deletable, false);
  assert.equal(m.functions[0].httpMethod, "POST");
});

test("storeBody keeps binary bytes as base64 with JWTs blanked in place", () => {
  const tok = jwt(1_900_000_000);
  const bin = Buffer.concat([Buffer.from([0x0a, 0x7f]), Buffer.from(tok), Buffer.from([0x10, 0x00, 0xff])]);
  const b = storeBody(bin, "application/x-protobuf");
  assert.equal(b.binary, true);
  const out = Buffer.from(b.body!, "base64");
  assert.equal(out.length, bin.length, "same length, so length prefixes still parse");
  assert.ok(out.subarray(-3).equals(Buffer.from([0x10, 0x00, 0xff])));
  assert.ok(out.toString("latin1").startsWith("\x0a\x7f<redacted:jwt") && !out.toString("latin1").includes("c2lnbmF0dXJl"));
  const text = storeBody(Buffer.from(JSON.stringify({ token: "abc", name: "ü" })), "application/json");
  assert.deepEqual(text, { body: '{"token":"<redacted>","name":"ü"}', binary: false });
  assert.equal(storeBody(Buffer.from("héllo").subarray(0, 2)).binary, false, "a cut-off UTF-8 char is still text");
  assert.deepEqual(storeBody(null), { body: null, binary: false });
});

test("inScope: learning keeps API hosts and drops noise unless asked", () => {
  const hosts = ["app.example.com"];
  assert.equal(inScope({ host: "app.example.com", path: "/api/orders" }, hosts), true);
  assert.equal(inScope({ host: "api.stripe.com", path: "/v1/charges" }, hosts), false);
  assert.equal(inScope({ host: "app.example.com", path: "/api/v1/events" }, hosts), false);
  assert.equal(inScope({ host: "app.example.com", path: "/api/v1/events" }, hosts, true), true);
  assert.equal(inScope({ host: "api.stripe.com", path: "/v1/charges" }, [...hosts, "api.stripe.com"]), true);
});

test("Store upgrades a traffic.db from before binary bodies", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wab-db-")), "traffic.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE exchanges (id INTEGER PRIMARY KEY AUTOINCREMENT, capture_id INTEGER, ts INTEGER NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL,
    host TEXT NOT NULL, path TEXT NOT NULL, req_headers TEXT NOT NULL, req_body TEXT, status INTEGER NOT NULL, resp_headers TEXT NOT NULL, resp_body TEXT,
    resp_truncated INTEGER NOT NULL DEFAULT 0, page_url TEXT, ui_context TEXT, resource_type TEXT NOT NULL);
    INSERT INTO exchanges(ts, method, url, host, path, req_headers, status, resp_headers, resource_type) VALUES (1, 'GET', 'http://h/a', 'h', '/a', '{}', 200, '{}', 'xhr');`);
  old.close();
  const store = new Store(file);
  const base = { captureId: null, ts: 2, method: "POST", url: "http://h/b", host: "h", path: "/b", reqHeaders: {}, status: 200, respHeaders: {}, respTruncated: false, pageUrl: null, uiContext: null, resourceType: "fetch" };
  store.insertExchange({ ...base, reqBody: "AAE=", respBody: null, reqBinary: true });
  const [a, b] = store.exchanges();
  store.close();
  assert.equal(a.reqBinary, false);
  assert.equal(b.reqBinary, true);
  assert.equal(b.respBinary, false);
});

test("operationTypeOf: persisted queries of unknown type count as mutations", () => {
  assert.equal(operationTypeOf(null, "DashboardStats"), "mutation");
  assert.equal(operationTypeOf(null, "PublishPost"), "mutation");
  assert.equal(operationTypeOf(null, "GetStats"), "query");
  assert.equal(operationTypeOf(null, "listOrders"), "query");
  assert.equal(operationTypeOf(null, "PublishPost", "GET"), "query", "servers refuse mutations over GET");
  assert.equal(operationTypeOf("query A { a }", "PublishPost"), "query", "text wins");
});

test("scanBundle finds API paths and GraphQL documents with their fragments", () => {
  const src = [
    'const a = `/api/v2/invoices/${id}/pdf`, b = "/api/v2/orders/", c = "/settings/profile", d = "/api/logo.png";',
    'fetch("https://app.example.com/api/v2/users?x=1");',
    'const q = "query Me { me { ...U } }", f = "fragment U on User { id ...V }", g = "fragment V on User { name }";',
    'throw new Error("query timeout {" + x + "}");',
  ].join("\n");
  const r = scanBundle(src, new Set(["/api"]));
  assert.deepEqual([...r.paths].sort(), ["/api/v2/invoices/{param}/pdf", "/api/v2/orders", "/api/v2/users"]);
  assert.deepEqual([...r.graphql.keys()], ["Me"]);
  const me = r.graphql.get("Me")!.text;
  assert.ok(me.includes("fragment U on User") && me.includes("fragment V on User"), me);
});

test("opsFromPublished reads Swagger 2 (basePath, body and form parameters)", () => {
  const doc = {
    swagger: "2.0",
    host: "api.example.com",
    basePath: "/v1",
    paths: {
      "/pets": { get: { summary: "List pets", parameters: [{ name: "limit", in: "query", type: "integer" }], responses: { "200": { description: "ok", schema: { type: "array", items: { type: "object" } } } } }, post: { parameters: [{ name: "pet", in: "body", required: true, schema: { type: "object", properties: { name: { type: "string" } } } }], responses: { "201": { description: "made" } } } },
      "/pets/{petId}/photo": { post: { consumes: ["multipart/form-data"], parameters: [{ name: "file", in: "formData", type: "file", required: true }], responses: { "200": { description: "ok" } } } },
    },
  };
  const ops = opsFromPublished(doc, "https://app.example.com/v2/api-docs", () => "ap");
  const byId = Object.fromEntries(ops.map((o) => [o.opId, o]));
  assert.equal(byId.pets_list.server, "https://api.example.com");
  assert.equal(byId.pets_list.path, "/v1/pets");
  assert.equal(byId.pets_list.params[0].schema.type, "integer");
  assert.equal(byId.pets_list.enabled, true);
  assert.equal(byId.pets_create.requestBody?.schema.properties.name.type, "string");
  const photo = ops.find((o) => o.path === "/v1/pets/{petId}/photo")!;
  assert.equal(photo.requestBody?.contentType, "multipart/form-data");
  assert.deepEqual(photo.params.map((p) => p.name), ["petId"], "undeclared path parameter added");
  assert.equal(photo.enabled, false);
});

test("validators are compiled once per schema and Ajv keeps none of them", () => {
  const r: any = new Runner(null as any, null as any);
  const op: any = { opId: "x", observed: { samples: 1 }, responses: { "200": { schema: { type: "object", properties: { a: { type: "string" } } } } } };
  const before = r.ajv._cache.size;
  for (let i = 0; i < 50; i++) r.shape({ name: "unit", maxResultChars: 40_000 }, op, { method: "GET", url: "http://h/x" }, { status: 200, headers: { "content-type": "application/json" }, text: '{"a":"b"}' }, 0);
  assert.equal(r.ajv._cache.size - before, 0);
});

test("sendDirect gives up after its timeout", async () => {
  const server = http.createServer(() => {}); // never answers
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slow`;
  const sb: any = { ctx: { cookies: async () => [] }, appPage: async () => ({ evaluate: async () => "ua" }) };
  try {
    const t0 = Date.now();
    await assert.rejects(sendDirect(sb, { startUrl: url } as any, { method: "GET", url, headers: {} }, { credentials: "omit", timeoutMs: 200 }), (e: any) => e.code === "timeout");
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("siteCookies keeps only the site's own cookies", async () => {
  const cookies = ["app.example.com", ".example.com", "api.example.com", "login.microsoftonline.com", ".google.com", "example.com.evil.net"].map((domain) => ({ name: domain, value: "v", domain }));
  const sb: any = { profile: { startUrl: "https://app.example.com/", apiHosts: ["app.example.com", "api.example.com"] }, ctx: { cookies: async () => cookies } };
  assert.deepEqual((await siteCookies(sb)).map((c) => c.domain), ["app.example.com", ".example.com", "api.example.com"]);
});
