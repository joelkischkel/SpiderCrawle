import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Exchange } from "../types.js";

export interface ExchangeFilter {
  captureId?: number;
  hosts?: string[];
  method?: string;
  ids?: number[];
  /** Only the JavaScript bundles kept for the bundle scan (default: everything else). */
  scripts?: boolean;
}

export type ExchangeRef = Pick<Exchange, "method" | "host" | "path" | "url" | "status" | "uiContext"> & { id: number };

/** One SQLite database per site holding captured (already redacted) exchanges. */
export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS captures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT,
        source TEXT NOT NULL DEFAULT 'browser',
        started INTEGER NOT NULL,
        stopped INTEGER
      );
      CREATE TABLE IF NOT EXISTS exchanges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        capture_id INTEGER REFERENCES captures(id),
        ts INTEGER NOT NULL,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL,
        req_headers TEXT NOT NULL,
        req_body TEXT,
        status INTEGER NOT NULL,
        resp_headers TEXT NOT NULL,
        resp_body TEXT,
        resp_truncated INTEGER NOT NULL DEFAULT 0,
        req_binary INTEGER NOT NULL DEFAULT 0,
        resp_binary INTEGER NOT NULL DEFAULT 0,
        page_url TEXT,
        ui_context TEXT,
        resource_type TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS exchanges_capture ON exchanges(capture_id);
    `);
    // databases from before binary bodies were kept
    const cols = new Set((this.db.prepare("PRAGMA table_info(exchanges)").all() as any[]).map((c) => c.name));
    for (const c of ["req_binary", "resp_binary"]) if (!cols.has(c)) this.db.exec(`ALTER TABLE exchanges ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  }

  startCapture(label: string | null, source = "browser"): number {
    const r = this.db.prepare("INSERT INTO captures(label, source, started) VALUES (?, ?, ?)").run(label, source, Date.now());
    return Number(r.lastInsertRowid);
  }

  stopCapture(id: number) {
    this.db.prepare("UPDATE captures SET stopped = ? WHERE id = ?").run(Date.now(), id);
  }

  insertExchange(e: Exchange): number {
    const r = this.db
      .prepare(
        `INSERT INTO exchanges(capture_id, ts, method, url, host, path, req_headers, req_body, status, resp_headers,
          resp_body, resp_truncated, req_binary, resp_binary, page_url, ui_context, resource_type) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        e.captureId,
        e.ts,
        e.method,
        e.url,
        e.host,
        e.path,
        JSON.stringify(e.reqHeaders),
        e.reqBody,
        e.status,
        JSON.stringify(e.respHeaders),
        e.respBody,
        e.respTruncated ? 1 : 0,
        e.reqBinary ? 1 : 0,
        e.respBinary ? 1 : 0,
        e.pageUrl,
        e.uiContext,
        e.resourceType,
      );
    return Number(r.lastInsertRowid);
  }

  /** WHERE clause for a filter. Scripts (kept for the bundle scan) are left out unless asked for. */
  private where(f: ExchangeFilter): { sql: string; args: SQLInputValue[] } {
    const cond: string[] = [f.scripts ? "resource_type = 'script'" : "resource_type != 'script'"];
    const args: SQLInputValue[] = [];
    const inList = (col: string, vals: SQLInputValue[]) => {
      cond.push(vals.length ? `${col} IN (${vals.map(() => "?").join(",")})` : "0");
      args.push(...vals);
    };
    if (f.captureId != null) inList("capture_id", [f.captureId]);
    if (f.hosts) inList("host", f.hosts);
    if (f.method) inList("method", [f.method]);
    if (f.ids) inList("id", f.ids);
    return { sql: cond.join(" AND "), args };
  }

  exchanges(f: ExchangeFilter = {}): Exchange[] {
    const w = this.where(f);
    const rows = this.db.prepare(`SELECT * FROM exchanges WHERE ${w.sql} ORDER BY ts, id`).all(...w.args) as any[];
    return rows.map((r) => ({
      id: r.id,
      captureId: r.capture_id,
      ts: r.ts,
      method: r.method,
      url: r.url,
      host: r.host,
      path: r.path,
      reqHeaders: JSON.parse(r.req_headers),
      reqBody: r.req_body,
      status: r.status,
      respHeaders: JSON.parse(r.resp_headers),
      respBody: r.resp_body,
      respTruncated: !!r.resp_truncated,
      reqBinary: !!r.req_binary,
      respBinary: !!r.resp_binary,
      pageUrl: r.page_url,
      uiContext: r.ui_context,
      resourceType: r.resource_type,
    }));
  }

  /** The same rows without headers and bodies: cheap enough to scan the whole store. */
  index(f: ExchangeFilter = {}): ExchangeRef[] {
    const w = this.where(f);
    return this.db.prepare(`SELECT id, method, host, path, url, status, ui_context AS uiContext FROM exchanges WHERE ${w.sql} ORDER BY ts, id`).all(...w.args) as any[];
  }

  hosts(): string[] {
    return (this.db.prepare("SELECT DISTINCT host FROM exchanges").all() as any[]).map((r) => r.host);
  }

  hasScript(url: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM exchanges WHERE resource_type = 'script' AND url = ? LIMIT 1").get(url);
  }

  captures(): { id: number; label: string | null; source: string; started: number; stopped: number | null; exchanges: number }[] {
    return this.db
      .prepare("SELECT c.id, c.label, c.source, c.started, c.stopped, COUNT(e.id) AS exchanges FROM captures c LEFT JOIN exchanges e ON e.capture_id = c.id GROUP BY c.id ORDER BY c.id")
      .all() as any[];
  }

  /** Delete captures and their exchanges; returns how many exchanges went. */
  dropCaptures(ids: number[]): number {
    const marks = ids.map(() => "?").join(",");
    const n = Number(this.db.prepare(`DELETE FROM exchanges WHERE capture_id IN (${marks})`).run(...ids).changes);
    this.db.prepare(`DELETE FROM captures WHERE id IN (${marks})`).run(...ids);
    try {
      this.db.exec("VACUUM");
    } catch {
      /* busy (a capture is writing): the space is reused later anyway */
    }
    return n;
  }

  count(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM exchanges").get() as any).n);
  }

  close() {
    this.db.close();
  }
}
