import { createHash } from "node:crypto";
import { open, readdir, lstat } from "node:fs/promises";
import { join } from "node:path";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const readBytes = 2 * 1024 * 1024;
type Detail = {
  id: string; role: "user" | "assistant" | "tool"; text: string; createdAt?: string;
  kind?: string; toolName?: string; callId?: string; isError?: boolean;
  requestId?: string;
};
type NativeRow = {
  uuid?: string; type?: string; sessionId?: string; timestamp?: string; isSidechain?: boolean;
  message?: { content?: string | {type: string; text?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean}[] };
};
const entity = (s: string) => s.replace(/&(amp|lt|gt);/g, (_, key: "amp"|"lt"|"gt") => ({ amp: "&", lt: "<", gt: ">" })[key]);
const safeText = (s: string) => s
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
  .replace(/\b(?:sk-ant-|sk-|gh[pousr]_)[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
  .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [redacted]")
  .trim().slice(0, 12000);
const names = (key: string) => key.slice(0, 80).replace(/[^A-Za-z0-9_:. -]/g, "");
const marker = (session: string, position: number) => session + "." + position;
const point = (session: string, raw: string | null) => {
  const match = raw && /^(.*)\.(\d+)$/.exec(raw);
  return match && match[1] === session && Number.isSafeInteger(Number(match[2])) ? Number(match[2]) : undefined;
};

async function transcript(dataDir: string, sessionId: string) {
  const root = join(dataDir, "claude", "projects");
  const dirs = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const dir of dirs) if (dir.isDirectory()) {
    const path = join(root, dir.name, sessionId + ".jsonl");
    const f = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return;
      throw error;
    });
    if (f?.isFile()) return path;
  }
}

function project(row: NativeRow, role?: "router" | "work"): Detail[] {
  const createdAt = row.timestamp;
  if (!row.uuid || row.isSidechain || !row.message) return [];
  const content = row.message.content;
  if (row.type === "user" && typeof content === "string") {
    const payload = /^<turn>\s*[\s\S]*?<message>([\s\S]*?)<\/message>/.exec(content)?.[1];
    const objective = /^<turn>\s*(?:<role>[^<]+<\/role>\s*)?<objective>([^<]*)<\/objective>/.exec(content)?.[1] ?? "";
    if (payload !== undefined && objective.startsWith("Process this numbered batch of messages from one conversation")) {
      try {
        const batch: unknown = JSON.parse(entity(payload));
        if (Array.isArray(batch)) return batch.flatMap((entry, index) => {
          if (entry?.position !== index + 1 || typeof entry.text !== "string" || typeof entry.source?.messageId !== "string") return [];
          const text = safeText(entry.text);
          const requestId = entry.source.channel === "web" && uuid.test(entry.source.messageId) ? entry.source.messageId : undefined;
          return text ? [{ id: row.uuid + ":" + index, role: "user", text, createdAt, ...(requestId && { requestId }) }] : [];
        });
      } catch {}
      return [];
    }
    if (role === "router" && /^(Communicate the recorded Control operation result|Use the completed Control lookup|The attached work passed temporary review|Deliver the already decided supplement)/.test(objective)) return [];
    const text = payload ? safeText(entity(payload)) : "";
    const citation = /<(citation|reference)>Original channel request: ([\s\S]*?)<\/\1>/.exec(content)?.[2];
    const requestId = (() => {
      if (!citation) return;
      try { const { source } = JSON.parse(entity(citation)); return source?.channel === "web" && uuid.test(source.messageId) ? source.messageId as string : undefined; }
      catch { return undefined; }
    })();
    return text ? [{ id: row.uuid, role: "user", text, createdAt, ...(requestId && { requestId }) }] : [];
  }
  if (!Array.isArray(content)) return [];
  return content.flatMap((block, number): Detail[] => {
    const id = row.uuid + ":" + number;
    if (row.type === "assistant" && block.type === "text" && typeof block.text === "string") {
      const text = safeText(block.text);
      return text ? [{ id, role: "assistant", text, createdAt }] : [];
    }
    if (row.type === "assistant" && block.type === "tool_use" && block.name && block.id)
      return [{ id, role: "tool", kind: "tool-call", toolName: names(block.name), callId: block.id, text: names(block.name), createdAt }];
    if (row.type === "user" && block.type === "tool_result" && block.tool_use_id)
      return [{ id, role: "tool", kind: "tool-result", callId: block.tool_use_id, text: block.is_error ? "执行失败" : "执行完成",
        isError: block.is_error === true, createdAt }];
    return [];
  });
}

export async function nativeSessionPage({ dataDir, sessionId, query, active, role }: {
  dataDir: string; sessionId?: string; query: URLSearchParams; active: boolean; role?: "router" | "work";
}) {
  if (!sessionId || !uuid.test(sessionId)) return;
  const pathname = await transcript(dataDir, sessionId);
  if (!pathname) return;
  const handle = await open(pathname, "r");
  try {
    const size = (await handle.stat()).size;
    const before = point(sessionId, query.get("before"));
    const checkpoint = point(sessionId, query.get("checkpoint"));
    const forward = before === undefined && checkpoint !== undefined && checkpoint <= size;
    const end = forward ? Math.min(size, checkpoint + readBytes) : Math.min(size, before ?? size);
    const start = forward ? checkpoint : Math.max(0, end - readBytes);
    const chunk = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
    const lines = chunk.subarray(0, bytesRead);
    const first = !forward && start > 0 ? Math.max(lines.indexOf(10) + 1, 0) : 0;
    const at = lines.lastIndexOf(10);
    const readEnd = at < first ? first : at + 1;
    let consumed = first;
    const rows: { at: number; values: Detail[] }[] = [];
    for (const line of lines.subarray(first, readEnd).toString("utf8").split("\n")) {
      const rowAt = consumed;
      consumed += Buffer.byteLength(line) + 1;
      if (!line) continue;
      try {
        const row = JSON.parse(line) as NativeRow;
        if (row.sessionId !== sessionId || (row.type !== "user" && row.type !== "assistant")) continue;
        const values = project(row, role);
        if (values.length) rows.push({ at: start + rowAt, values });
      } catch {}
    }
    const limit = Math.min(80, Math.max(1, Number(query.get("limit")) || 60));
    const selected = forward ? rows.slice(0, limit) : rows.slice(-limit);
    const earliest = rows.length > limit && !forward ? selected[0]!.at : start;
    const next = forward && rows.length > limit ? rows[limit]!.at : start + readEnd;
    return { items: selected.flatMap(row => row.values), status: "ready", scope: "cc-native-session", sessionId,
      before: !forward && earliest > 0 ? marker(sessionId, earliest) : null,
      checkpoint: marker(sessionId, before === undefined ? next : checkpoint ?? size),
      hasNewer: forward && next < size && next > start && (end < size || rows.length > limit),
      revision: createHash("sha256").update(sessionId).digest("hex"),
      live: { active, items: [] } };
  } finally {
    await handle.close();
  }
}
