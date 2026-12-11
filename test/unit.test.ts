import assert from "node:assert/strict";
import { test } from "node:test";
import { redactBody, redactHeaders, redactUrl } from "../src/capture/redact.js";
import { mapCrud, opIdFor } from "../src/learn/crud.js";
import { parseMetadata } from "../src/learn/protocols.js";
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
  const search = g("POST", ["", "api", "search"]);
  assert.equal(search.readOnly, true);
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
