import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Exchange } from "../types.js";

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

  exchanges(captureId?: number): Exchange[] {
    const rows = (
      captureId == null
        ? this.db.prepare("SELECT * FROM exchanges ORDER BY ts, id").all()
        : this.db.prepare("SELECT * FROM exchanges WHERE capture_id = ? ORDER BY ts, id").all(captureId)
    ) as any[];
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

  count(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM exchanges").get() as any).n);
  }

  close() {
    this.db.close();
  }
}
