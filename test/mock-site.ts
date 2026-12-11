/**
 * A small logged-in web app for end-to-end tests: cookie login, a JWT the SPA keeps in
 * localStorage, a required tenant header, a SAP-style x-csrf-token handshake, REST CRUD with
 * an RPC action and a sub-collection, GraphQL, and an OData v4 service with $metadata.
 * Run standalone with `npm run mock-site` to try the server by hand.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

export interface MockState {
  sessions: Set<string>;
  tokens: Set<string>;
  csrf: Map<string, string>;
  orders: Map<number, { id: number; customer: string; amount: number; status: string; createdAt: string }>;
  customer: { id: string; name: string; email: string };
  products: { ID: number; name: string; price: number; discontinued: boolean }[];
  nextId: number;
  calls: string[];
}

export function newState(): MockState {
  const orders = new Map<number, any>();
  for (const [id, customer, amount, status] of [
    [8811, "Acme", 120.5, "OPEN"],
    [8812, "Globex", 99, "OPEN"],
    [8813, "Initech", 15, "RELEASED"],
  ] as const)
    orders.set(id, { id, customer, amount, status, createdAt: "2026-12-01T10:00:00Z" });
  return {
    sessions: new Set(),
    tokens: new Set(),
    csrf: new Map(),
    orders,
    customer: { id: "c1", name: "Acme Corp", email: "ops@acme.test" },
    products: [
      { ID: 1, name: "Widget", price: 9.5, discontinued: false },
      { ID: 2, name: "Gadget", price: 19, discontinued: false },
    ],
    nextId: 9000,
    calls: [],
  };
}

export function issueToken(state: MockState, ttlSeconds = 3600) {
  const t = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "user1", scp: "orders.rw", exp: Math.floor(Date.now() / 1000) + ttlSeconds })}.${randomBytes(16).toString("base64url")}`;
  state.tokens.add(t);
  return t;
}

const METADATA = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="CatalogService" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Product">
        <Key><PropertyRef Name="ID"/></Key>
        <Property Name="ID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="name" Type="Edm.String" MaxLength="100"/>
        <Property Name="price" Type="Edm.Decimal"/>
        <Property Name="discontinued" Type="Edm.Boolean"/>
      </EntityType>
      <Action Name="discontinue" IsBound="true">
        <Parameter Name="in" Type="CatalogService.Product"/>
        <Parameter Name="reason" Type="Edm.String"/>
      </Action>
      <EntityContainer Name="EntityContainer">
        <EntitySet Name="Products" EntityType="CatalogService.Product"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

/** The app's bundle: names endpoints and GraphQL documents the UI never calls during the test. */
const APP_JS = `window.API = {
  invoicePdf: (id) => \`/api/v1/invoices/\${id}/pdf\`,
  orders: "/api/v1/orders",
  orderLines: (id) => "/api/v1/orders/" + id + "/lines",
};
const err = "query timeout {" + "see logs }";
window.STATS = "query DashboardStats { stats { orders revenue } }";
window.ARCHIVE = "mutation ArchiveCustomer($id: ID!) {\\n  archiveCustomer(id: $id) { id ...CustomerBits }\\n}\\nfragment CustomerBits on Customer { name email }";
`;

/** Published like springdoc does, unauthenticated, with a circular schema (Note.replies). */
const PUBLISHED = {
  openapi: "3.0.3",
  info: { title: "Mock orders", version: "1" },
  servers: [{ url: "/api/v1" }],
  paths: {
    "/orders": { get: { operationId: "listOrders", summary: "List orders, newest first", responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/OrderPage" } } } } } } },
    "/orders/{id}/notes": {
      get: {
        operationId: "listOrderNotes",
        summary: "Notes on an order",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Note" } } } } } },
      },
    },
    "/orders/{id}/archive": { post: { operationId: "archiveOrder", summary: "Archive an order", parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { "204": { description: "archived" } } } },
  },
  components: {
    schemas: {
      Order: { type: "object", properties: { id: { type: "integer" }, customer: { type: "string" } } },
      OrderPage: { type: "object", properties: { items: { type: "array", items: { $ref: "#/components/schemas/Order" } }, total: { type: "integer" } } },
      Note: { type: "object", properties: { text: { type: "string" }, replies: { type: "array", items: { $ref: "#/components/schemas/Note" } } } },
    },
  },
};

const APP_HTML = `<!doctype html><html><head><title>Mock Orders</title><meta name="csrf-hint" content="none"><script src="/static/app.js"></script></head><body>
<h1>Orders</h1>
<button id="load">Load orders</button>
<button id="create">New order</button>
<button id="open">Open order</button>
<button id="edit">Save order</button>
<button id="release">Release</button>
<button id="lines">Show lines</button>
<button id="del">Delete order</button>
<button id="customer">Customer</button>
<button id="rename">Rename customer</button>
<button id="products">Products</button>
<pre id="out"></pre>
<script>
window.__pending = 0;
let last = 8812;
async function token() {
  let t = JSON.parse(localStorage.getItem('msal.accesstoken.app') || 'null');
  if (!t || t.expiresOn < Date.now() / 1000 + 30) {
    const r = await fetch('/auth/token', { credentials: 'include' });
    if (!r.ok) { location.href = '/login'; return null; }
    t = await r.json();
    localStorage.setItem('msal.accesstoken.app', JSON.stringify({ secret: t.access_token, expiresOn: t.expires_at }));
    t = { secret: t.access_token };
  }
  return t.secret;
}
let csrf = null;
async function api(method, path, body) {
  window.__pending++;
  try {
    const h = { Authorization: 'Bearer ' + await token(), 'X-Tenant-Id': 'acme', Accept: 'application/json' };
    if (method !== 'GET') {
      if (!csrf) { const r = await fetch('/api/v1/orders?page=1&size=1', { headers: { ...h, 'X-CSRF-Token': 'Fetch' } }); csrf = r.headers.get('x-csrf-token'); }
      h['X-CSRF-Token'] = csrf;
    }
    if (body) h['Content-Type'] = 'application/json';
    const r = await fetch(path, { method, headers: h, body: body ? JSON.stringify(body) : undefined, credentials: 'include' });
    const txt = await r.text();
    document.getElementById('out').textContent = r.status + ' ' + txt;
    return txt ? JSON.parse(txt) : null;
  } finally { window.__pending--; }
}
async function gql(operationName, query, variables) {
  window.__pending++;
  try {
    const r = await fetch('/graphql', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await token() }, body: JSON.stringify({ operationName, query, variables }) });
    document.getElementById('out').textContent = await r.text();
  } finally { window.__pending--; }
}
async function odata(path) {
  window.__pending++;
  try { const r = await fetch('/odata/v4/catalog' + path, { credentials: 'include' }); document.getElementById('out').textContent = await r.text(); }
  finally { window.__pending--; }
}
const on = (id, fn) => document.getElementById(id).addEventListener('click', fn);
on('load', () => api('GET', '/api/v1/orders?page=1&size=20'));
on('create', async () => { const o = await api('POST', '/api/v1/orders', { customer: 'Test Co', amount: 42, notes: 'created in capture' }); last = o.id; });
on('open', () => api('GET', '/api/v1/orders/' + last));
on('edit', () => api('PATCH', '/api/v1/orders/' + last, { amount: 43 }));
on('release', () => api('POST', '/api/v1/orders/' + last + '/release', {}));
on('lines', () => api('GET', '/api/v1/orders/' + last + '/lines'));
on('del', () => api('DELETE', '/api/v1/orders/' + last));
on('customer', () => gql('GetCustomer', 'query GetCustomer($id: ID!) { customer(id: $id) { id name email } }', { id: 'c1' }));
on('rename', () => gql('UpdateCustomer', 'mutation UpdateCustomer($id: ID!, $name: String!) { updateCustomer(id: $id, name: $name) { id name } }', { id: 'c1', name: 'Acme Corp' }));
on('products', async () => { await odata('/$metadata'); await odata('/Products?$top=10'); await odata('/Products(1)'); });
token();
// on load, like real apps: a protobuf call, telemetry, and a call to another host
fetch('/bin/feed', { method: 'POST', headers: { 'Content-Type': 'application/x-protobuf' }, body: new Uint8Array([0x0a, 0x02, 0x08, 0x01, 0x00, 0xff]) });
fetch('/t/events', { method: 'POST', body: '{"e":"view"}' });
// a persisted query: only the hash goes over the wire, its text is in app.js
token().then((t) => fetch('/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ operationName: 'DashboardStats', variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash: '5e1f00d' } } }) }));
fetch('http://localhost:' + location.port + '/t/ping', { mode: 'no-cors' });
</script></body></html>`;

function cookies(req: http.IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? "").split(/;\s*/).filter(Boolean).map((c) => c.split("=") as [string, string]));
}

export async function startMockSite(state = newState()) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const sid = cookies(req).sid;
    const loggedIn = !!sid && state.sessions.has(sid);
    state.calls.push(`${req.method} ${url.pathname}`);

    if (url.pathname === "/login" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<form method="post" action="/login"><input name="username"><input name="password" type="password"><button type="submit">Sign in</button></form>`);
    }
    if (url.pathname === "/login" && req.method === "POST") {
      const s = randomBytes(12).toString("hex");
      state.sessions.add(s);
      res.writeHead(302, { location: "/", "set-cookie": `sid=${s}; Path=/; HttpOnly; Max-Age=86400; SameSite=Lax` });
      return res.end();
    }
    if (url.pathname === "/") {
      if (!loggedIn) return void res.writeHead(302, { location: "/login" }).end();
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(APP_HTML);
    }
    if (url.pathname === "/auth/token") {
      if (!loggedIn) return json(401, { error: "no session" });
      const t = issueToken(state);
      return json(200, { access_token: t, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (url.pathname === "/favicon.ico") return void res.writeHead(404).end();
    if (url.pathname.startsWith("/t/")) return void res.writeHead(204).end();
    if (url.pathname === "/static/app.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end(APP_JS);
    }
    if (url.pathname === "/v3/api-docs") return json(200, PUBLISHED);
    if (url.pathname === "/bin/feed") {
      // protobuf-like bytes with a token inside: binary bodies must be stored as bytes, the JWT blanked
      res.writeHead(200, { "content-type": "application/x-protobuf" });
      return res.end(Buffer.concat([Buffer.from([0x0a, 0x7f]), Buffer.from(issueToken(state)), Buffer.from([0x10, 0x00, 0xff])]));
    }

    // ---- OData (cookie auth only)
    if (url.pathname.startsWith("/odata/v4/catalog")) {
      if (!loggedIn) return json(401, { error: { message: "unauthorized" } });
      const p = url.pathname.slice("/odata/v4/catalog".length);
      if (p === "/$metadata") {
        res.writeHead(200, { "content-type": "application/xml", "odata-version": "4.0" });
        return res.end(METADATA);
      }
      const ctx = { "@odata.context": "$metadata#Products" };
      if (p === "/Products" && req.method === "GET") {
        const top = Number(url.searchParams.get("$top") ?? 100);
        return json(200, { ...ctx, value: state.products.slice(0, top) }, { "odata-version": "4.0" });
      }
      const m = p.match(/^\/Products\((\d+)\)(\/CatalogService\.discontinue)?$/);
      if (m) {
        const prod = state.products.find((x) => x.ID === Number(m[1]));
        if (!prod) return json(404, { error: { message: "not found" } });
        if (m[2] && req.method === "POST") {
          prod.discontinued = true;
          return json(204, undefined);
        }
        if (req.method === "GET") return json(200, { "@odata.context": "$metadata#Products/$entity", ...prod }, { "odata-version": "4.0" });
      }
      return json(404, { error: { message: "no route" } });
    }

    // ---- GraphQL (bearer)
    if (url.pathname === "/graphql") {
      const auth = req.headers.authorization?.replace(/^Bearer /, "");
      if (!auth || !state.tokens.has(auth)) return json(401, { errors: [{ message: "unauthorized" }] });
      const b = JSON.parse(raw || "{}");
      if (b.operationName === "GetCustomer") return json(200, { data: { customer: state.customer } });
      if (b.operationName === "DashboardStats") return json(200, { data: { stats: { orders: state.orders.size, revenue: 234.5 } } });
      if (b.operationName === "UpdateCustomer") {
        state.customer.name = b.variables.name;
        return json(200, { data: { updateCustomer: { id: state.customer.id, name: state.customer.name } } });
      }
      return json(200, { errors: [{ message: "unknown operation" }] });
    }

    // ---- REST (cookie + bearer + tenant header + CSRF on writes)
    if (url.pathname.startsWith("/api/v1/")) {
      const auth = req.headers.authorization?.replace(/^Bearer /, "");
      if (!loggedIn || !auth || !state.tokens.has(auth)) return json(401, { error: "unauthorized" });
      if (req.headers["x-tenant-id"] !== "acme") return json(400, { error: "missing tenant" });
      const extra: Record<string, string> = {};
      if ((req.headers["x-csrf-token"] as string | undefined)?.toLowerCase() === "fetch") {
        const tok = state.csrf.get(sid) ?? randomBytes(10).toString("hex");
        state.csrf.set(sid, tok);
        extra["x-csrf-token"] = tok;
      }
      if (req.method !== "GET" && req.headers["x-csrf-token"] !== state.csrf.get(sid)) return json(403, { error: "CSRF token validation failed" }, { "x-csrf-token": "Required" });
      const body = raw ? JSON.parse(raw) : undefined;
      const p = url.pathname.slice("/api/v1".length);
      if (p === "/orders" && req.method === "GET") {
        const size = Number(url.searchParams.get("size") ?? 20);
        const page = Number(url.searchParams.get("page") ?? 1);
        const all = [...state.orders.values()];
        return json(200, { items: all.slice((page - 1) * size, page * size), total: all.length, page, next: page * size < all.length ? page + 1 : null }, extra);
      }
      if (p === "/orders" && req.method === "POST") {
        if (typeof body?.customer !== "string") return json(422, { error: "customer required" });
        const o = { id: state.nextId++, customer: body.customer, amount: body.amount ?? 0, status: "OPEN", createdAt: new Date().toISOString() };
        state.orders.set(o.id, o);
        return json(201, o);
      }
      const m = p.match(/^\/orders\/(\d+)(\/(release|lines))?$/);
      if (m) {
        const o = state.orders.get(Number(m[1]));
        if (!o) return json(404, { error: "not found" });
        if (m[3] === "release" && req.method === "POST") {
          o.status = "RELEASED";
          return json(200, o);
        }
        if (m[3] === "lines" && req.method === "GET") return json(200, [{ lineId: 1, sku: "W-1", qty: 2 }, { lineId: 2, sku: "G-7", qty: 1 }]);
        if (!m[2] && req.method === "GET") return json(200, o, extra);
        if (!m[2] && req.method === "PATCH") {
          Object.assign(o, body);
          return json(200, o);
        }
        if (!m[2] && req.method === "DELETE") {
          state.orders.delete(o.id);
          return json(204, undefined);
        }
      }
      return json(404, { error: "no route" });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}

if (process.argv[1]?.endsWith("mock-site.ts")) {
  startMockSite().then((m) => console.log(`mock site on ${m.url} (any username/password)`));
}
