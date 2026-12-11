# Web API Bridge (SpiderCrawle)

An MCP server that turns a website you are logged into into tools. It records the XHR and fetch calls the site's own front-end makes while you use it. From those it learns the endpoints, schemas and auth, writes a reviewable OpenAPI 3.1 spec, and exposes the operations as guarded tools that run with your existing browser session.

**Before you use it on a site:** you must be allowed to automate that site with your account. Many terms of service forbid automated use of internal APIs. On a client system, get written approval from its owner. The server does not get around auth, MFA, CAPTCHA or rate limits, and it never handles passwords.

## Setup

Requires Node 22.13 or later (it uses the built-in `node:sqlite`).

```sh
npm install
npx playwright install chromium
npm run build
npm test            # unit tests + an end-to-end run against a local mock site
```

Register it with Claude Code:

```sh
claude mcp add web-api-bridge -- node /absolute/path/to/SpiderCrawle/dist/server.js
```

Or with Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "web-api-bridge": { "command": "node", "args": ["/absolute/path/to/SpiderCrawle/dist/server.js"] } } }
```

Options:

- `--sites-dir DIR` (or `WAB_SITES_DIR`) sets where site folders live. The default is `./sites` in this repo.
- `--http PORT` serves Streamable HTTP at `/mcp` on 127.0.0.1. To bind another address, set `WAB_HTTP_HOST` and `WAB_HTTP_TOKEN` (clients then send `Authorization: Bearer <token>`).
- `WAB_HEADLESS=1` never opens a visible window (CI, hosting).

## Using it

Ask Claude something like "learn the API of https://app.example.com". It goes through:

1. **`site_init`**: give the site a name, the app URL and any extra API hosts.
2. **`capture_start`**: a Chromium window opens with a persistent profile for the site. Sign in yourself; recording keeps going while you do. Then click through the app, or let Claude do it with **`browse`** (snapshot the page, then click/fill/select by element ref; it never types passwords and wants `confirm: true` before clicking delete- or pay-like controls). To see every verb, create, edit and delete one test object per resource.
3. **`capture_stop`**: returns call counts per endpoint.
4. **`learn_analyze`**: builds `sites/<site>/openapi.yaml`. It also looks for a published OpenAPI/Swagger document on each API origin and scans the recorded JavaScript bundles for endpoints and GraphQL documents that were never called. `capture_list` / `capture_drop` manage recorded traffic.
5. **`spec_review`**: lists every operation with its risk, samples and the UI action that triggered it. Claude can rename operations and rewrite descriptions with `spec_update_operation` (the naming pass).
6. **Use it.** Small APIs (up to `typedToolsMax`, default 30) get one typed tool per operation, such as `crm_orders_list`. Larger ones use `list_operations` → `describe_operation` → `call_operation`. For anything never captured, use `api_request`.

Writes are off until you turn them on in two places: `site_configure(writesEnabled: true)` for the site, and `spec_set_enabled` for each operation. Destructive operations (deletes, bulk calls, state-changing actions) return the exact request instead of sending it unless the call passes `confirm: true`. Any call accepts `dryRun`.

If the session is gone, tools return `login_required`. `session_login` then opens a visible window for you to sign in (MFA included).

### No browser to attach?

Export a HAR from DevTools (Network → Save all as HAR) and load it with `capture_import_har`.

### SSO only works in your everyday Chrome?

Start Chrome with `--remote-debugging-port=9222` on a dedicated profile, then call `site_init(..., browserMode: "cdp", cdpUrl: "http://127.0.0.1:9222")`.

## How it works

| Phase | What happens | Code |
| --- | --- | --- |
| Capture | Playwright persistent profile (or CDP attach) records every call on any host except static assets and page loads (form POSTs are kept). Binary bodies (protobuf, msgpack) are stored as base64. Scripts are kept once per URL for the bundle scan. Scope is chosen at learn time, so you can widen it without capturing again: `learn_analyze` uses `apiHosts` and skips analytics/telemetry unless `includeNoise: true`. An injected listener logs the last clicked element. Authorization headers, cookies, CSRF tokens, JWTs and secret-named fields are redacted before they reach SQLite. In binary bodies only JWTs are found; they are blanked in place so the bytes still parse. | `src/capture/` |
| Learn | Path templating: id-like segments, segments that vary under a collection, and OData key predicates become parameters. Then grouping, CRUD mapping, merge-based JSON Schema inference (required, enums, formats), pagination detection, and auth profiles per host and API base (bearer/JWT, cookies, CSRF handshake, tenant headers). Also: links between operations where one returns an id another takes, a published OpenAPI/Swagger spec when one is found (it wins over inference; traffic adds samples, UI context and pagination), a bundle scan (API paths and GraphQL documents in the app's JavaScript: unseen paths go to `bundle-endpoints.json`, unseen GraphQL operations become disabled operations, persisted queries get their text back), OData `$metadata` (exact, replaces inference), GraphQL split by `operationName`, optional introspection, and optional header minimisation. | `src/learn/` |
| Generate | OpenAPI 3.1 with `x-crud`, `x-auth-profile`, `x-destructive`, `x-enabled`, `x-observed`, `x-ui-context`, `x-id-flow`, `x-pagination`. GraphQL operations live under the root `x-graphql-operations`. Re-learning keeps review decisions and hand-set names. Tools are built from the spec at runtime, and clients get `tools/list_changed` whenever it changes, including hand edits. | `src/spec/`, `src/tools/` |
| Runtime | Each call passes the guard (enabled, write switch, confirm, host allowlist, per-host token bucket, 429 backoff). It gets credentials from the live session: bearer from the wire or local/session storage, CSRF via the site's own handshake, static headers. It runs as `fetch()` inside the app's own tab by default, or as direct HTTP. A 401 triggers a reload of the app so the SPA refreshes its own token, then one retry. A `403 x-csrf-token: Required` triggers a fresh handshake. Results are scrubbed and truncated with a summary of their shape, and checked for drift against the learned schema. Every call is written to `audit.log` without secrets. | `src/runtime/` |

### Site folder

```text
sites/<site>/
  profile.json       start URL, API hosts, execution mode, write switch   (commit)
  openapi.yaml       the reviewed contract                                 (commit)
  traffic.db         redacted captured exchanges                           (ignored)
  browser-profile/   the logged-in Chromium profile: treat as a secret     (ignored)
  audit.log          one line per call, no secrets                         (ignored)
  published-*.json   published OpenAPI/Swagger docs found by learn_analyze (ignored)
  bundle-endpoints.json  paths and GraphQL documents from the bundle scan  (ignored)
```

## Differences from the design doc

- **Store:** built-in `node:sqlite` instead of `better-sqlite3`, so there is no native build step.
- **Secrets:** harvested tokens are kept only in memory. The real session stays in the browser profile, so nothing goes to a keychain or encrypted file. Protect `browser-profile/` as you would a password.
- **Tool validation:** tool inputs are plain JSON Schema checked with `ajv`; zod is not used. This lets typed tools take schemas straight from the spec.
- **Tool names:** typed tools are prefixed with the site name (`<site>_<opId>`) so that two sites cannot collide.
- **Naming pass:** done by Claude in the conversation with `spec_review` + `spec_update_operation`. The server makes no LLM calls itself.

## Known limits

- Traffic only covers calls you trigger. The bundle scan, a published spec, OData `$metadata` and GraphQL introspection fill gaps; bundle paths have no method or schema until you call them.
- Only GET/HEAD (and GraphQL queries) count as reads. POST actions such as `search` need the write switch, but not `confirm`.
- OData `$batch` and multipart bodies are not split into operations. For SAP UI5 apps this is covered by `$metadata`, which the learner reads.
- WebSocket frames are not recorded.
- Header minimisation only tests explicit headers. In-page calls always send the browser's cookies.
