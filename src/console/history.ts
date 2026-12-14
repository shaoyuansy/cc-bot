import { DatabaseSync, type StatementSync } from "node:sqlite";
import { eventPageSize, projectEvent, type ConsoleEvent, type ConsoleHistoryPage, type ConsoleSnapshot } from "./index.ts";

export const consoleHistoryLimit = 2_000;

export class ConsoleHistory {
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #trim: StatementSync;
  readonly #recent: StatementSync;
  readonly #cursor: StatementSync;
  readonly #older: StatementSync;
  readonly #trace: StatementSync;
  readonly #event: StatementSync;
  readonly #receiptEvents: StatementSync;
  readonly #scope: StatementSync;
  readonly #scopeTask: StatementSync;
  readonly #contextScope: StatementSync;
  readonly #contextTask: StatementSync;
  readonly #compactScope: StatementSync;
  readonly #compactTask: StatementSync;
  #writeFailed = false;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS console_events (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        event TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS console_events_trace ON console_events (json_extract(event, '$.traceId'), seq);
      CREATE INDEX IF NOT EXISTS console_events_role ON console_events (json_extract(event, '$.role'), seq);
      CREATE INDEX IF NOT EXISTS console_events_task ON console_events (json_extract(event, '$.taskId'), json_extract(event, '$.role'), seq);
    `);
    this.#insert = this.#db.prepare("INSERT INTO console_events(id, event) VALUES (?, ?) ON CONFLICT(id) DO NOTHING");
    this.#trim = this.#db.prepare("DELETE FROM console_events WHERE seq <= ?");
    this.#recent = this.#db.prepare("SELECT event FROM console_events ORDER BY seq DESC LIMIT ?");
    this.#cursor = this.#db.prepare("SELECT seq FROM console_events WHERE id = ?");
    this.#older = this.#db.prepare("SELECT event FROM console_events WHERE seq < ? ORDER BY seq DESC LIMIT ?");
    this.#trace = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.traceId') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    this.#scope = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.role') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    this.#scopeTask = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.taskId') = ? AND json_extract(event, '$.role') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    const context = `(json_extract(event, '$.contextWindow') IS NOT NULL OR
      (json_extract(event, '$.usage.source') = 'provider' AND
        (json_extract(event, '$.usage.inputTokens') > 0 OR json_extract(event, '$.usage.cacheReadTokens') > 0 OR
         json_extract(event, '$.usage.cacheWriteTokens') > 0)))`;
    this.#contextScope = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.role') = ? AND ${context} ORDER BY seq DESC LIMIT 60`);
    this.#contextTask = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.taskId') = ? AND json_extract(event, '$.role') = ? AND ${context} ORDER BY seq DESC LIMIT 60`);
    const autoCompact = "json_extract(event, '$.compact.trigger') = 'auto' AND json_extract(event, '$.compact.beforeTokens') > 0";
    this.#compactScope = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.role') = ? AND ${autoCompact} ORDER BY seq DESC LIMIT 1`);
    this.#compactTask = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.taskId') = ? AND json_extract(event, '$.role') = ? AND ${autoCompact} ORDER BY seq DESC LIMIT 1`);
    this.#event = this.#db.prepare("SELECT event FROM console_events WHERE id = ?");
    this.#receiptEvents = this.#db.prepare(`SELECT id, json_extract(event, '$.kind') AS kind, json_extract(event, '$.at') AS at
      FROM console_events WHERE id GLOB 'receipt:*' ORDER BY seq DESC LIMIT 400`);
  }

  append(events: readonly ConsoleEvent[]) {
    if (!events.length) return;
    try {
      this.#db.exec("BEGIN");
      let newest = 0;
      for (const event of events) {
        const row = this.#insert.run(event.id, JSON.stringify(projectEvent(event)));
        if (row.changes) newest = Number(row.lastInsertRowid);
      }
      if (newest > consoleHistoryLimit) this.#trim.run(newest - consoleHistoryLimit);
      this.#db.exec("COMMIT");
      this.#writeFailed = false;
    } catch {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      if (!this.#writeFailed) console.error("Console event history write failed");
      this.#writeFailed = true;
    }
  }

  event(id: string): ConsoleEvent | undefined {
    const row = this.#event.get(id);
    return row ? JSON.parse(row.event as string) as ConsoleEvent : undefined;
  }

  page(before?: string, traceId?: string): ConsoleHistoryPage {
    const cursor = before === undefined ? undefined : this.#cursor.get(before);
    if (before !== undefined && !cursor) return { events: [], cursorUnavailable: true };
    const rows = traceId
      ? this.#trace.all(traceId, cursor?.seq ?? Number.MAX_SAFE_INTEGER, eventPageSize + 1)
      : cursor ? this.#older.all(cursor.seq, eventPageSize + 1) : this.#recent.all(eventPageSize + 1);
    const events = rows.slice(0, eventPageSize).map(row => JSON.parse(row.event as string) as ConsoleEvent);
    return { events, nextCursor: rows.length > eventPageSize ? events.at(-1)?.id : undefined };
  }

  pageScope(role: NonNullable<ConsoleEvent["role"]>, { taskId, before, limit }: { taskId?: string; before?: string; limit: number }): ConsoleHistoryPage {
    const cursor = before === undefined ? undefined : this.#cursor.get(before);
    if (before !== undefined && !cursor) return { events: [], cursorUnavailable: true };
    const args = [role, cursor?.seq ?? Number.MAX_SAFE_INTEGER, limit + 1] as const;
    const rows = taskId ? this.#scopeTask.all(taskId, ...args) : this.#scope.all(...args);
    const events = rows.slice(0, limit).map(row => JSON.parse(row.event as string) as ConsoleEvent);
    return { events, nextCursor: rows.length > limit ? events.at(-1)?.id : undefined };
  }

  contextEvents(role: "router" | "work", taskId?: string): ConsoleEvent[] {
    const rows = taskId ? this.#contextTask.all(taskId, role) : this.#contextScope.all(role);
    const compact = taskId ? this.#compactTask.get(taskId, role) : this.#compactScope.get(role);
    if (compact) rows.push(compact);
    return rows.map(row => JSON.parse(row.event as string) as ConsoleEvent);
  }

  recentReceipts(): NonNullable<ConsoleSnapshot["receipts"]> {
    type Receipt = NonNullable<ConsoleSnapshot["receipts"]>[number];
    const latest = new Map<string, Receipt>();
    for (const row of this.#receiptEvents.all() as { id: string; kind: string; at: string }[]) {
      const match = /^receipt:(.+):(prepared|sent|failed|unknown)$/.exec(row.id);
      const kind = row.kind === "channel.reply" || row.kind === "channel.ack" ? "reply"
        : row.kind === "channel.delivery" ? "delivery" : row.kind === "channel.assistance" ? "assistance" : undefined;
      if (!match || !kind || latest.has(match[1]!)) continue;
      latest.set(match[1]!, { id: match[1]!, kind, state: match[2] as Receipt["state"], at: row.at });
      if (latest.size === 100) break;
    }
    return [...latest.values()];
  }

  close() { this.#db.close(); }
}
