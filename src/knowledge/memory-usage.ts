import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

export type MemoryUsage = { readCount: number; searchCount: number; trackingSince: string; lastUsedAt: string | null };

const beijingDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

export function countMemoryUpdatesToday(updatedAt: readonly string[], now = new Date()): number {
  const today = beijingDate.format(now);
  return updatedAt.filter(at => beijingDate.format(new Date(at)) === today).length;
}

function inside(root: string, target: string) {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

/** Incremental totals and hashed deduplication markers, never tool paths, queries or results. */
export class MemoryUsageStore {
  readonly #db: DatabaseSync;
  #degraded = false;

  constructor(path: string, startedAt = new Date().toISOString()) {
    const db = this.#db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 1000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS usage_totals (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), since TEXT NOT NULL, reads INTEGER NOT NULL DEFAULT 0,
          searches INTEGER NOT NULL DEFAULT 0, last_used TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS usage_markers (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('read','search')), at TEXT NOT NULL
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS increment_usage AFTER INSERT ON usage_markers BEGIN
          UPDATE usage_totals SET reads = reads + (NEW.kind='read'), searches = searches + (NEW.kind='search'),
            last_used = max(coalesce(last_used, NEW.at), NEW.at) WHERE singleton=1;
        END;
      `);
      db.prepare("INSERT OR IGNORE INTO usage_totals(singleton,since) VALUES (1,?)").run(startedAt);
    } catch (error) { db.close(); throw error; }
  }

  /** Called only by the successful native-result hook, not on dispatch or index injection. */
  async observe(root: string, event: PostToolUseHookInput) {
    const kind = event.tool_name === "Read" ? "read" : event.tool_name === "Grep" ? "search" : undefined;
    const { file_path, path } = (event.tool_input ?? {}) as {file_path?: unknown; path?: unknown};
    const target = kind === "read" ? file_path : path;
    if (!kind || typeof target !== "string" || !target || !event.session_id || !event.tool_use_id) return;
    const candidate = resolve(event.cwd, target);
    if (!inside(root, candidate) || (kind === "read" && !candidate.endsWith(".md"))) return;
    try {
      const [actualRoot, actualTarget] = await Promise.all([realpath(root), realpath(candidate)]);
      if (!inside(actualRoot, actualTarget)) return;
      if (kind === "read") {
        const key = relative(actualRoot, actualTarget).split(sep).join("/");
        if (!/^(?:entries\/|categories\/[^/]+\/entries\/)[^/]+\.md$/.test(key)) return;
        // A flat-library entry can be a secondary category index, not a body.
        if (key.startsWith("entries/") && /^- \[[^\r\n]+\]\(<\.\.\/categories\/[^/]+\/entries\/[^/]+\.md>\)/m
          .test(await readFile(actualTarget, "utf8"))) return;
      }
      const id = createHash("sha256").update(JSON.stringify([event.session_id, event.tool_use_id])).digest("hex");
      this.#db.prepare("INSERT OR IGNORE INTO usage_markers(id,kind,at) VALUES (?,?,?)").run(id, kind, new Date().toISOString());
    } catch (error) {
      // The tool may have read a file just before removal. Do not guess its resolved path.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (!this.#degraded) console.error("Memory usage recording failed");
      this.#degraded = true;
    }
  }

  snapshot(): MemoryUsage | undefined {
    return !this.#degraded ? this.#db.prepare("SELECT reads readCount, searches searchCount, since trackingSince, last_used lastUsedAt FROM usage_totals WHERE singleton=1")
      .get() as MemoryUsage | undefined : undefined;
  }

  close() { this.#db.close(); }
}
