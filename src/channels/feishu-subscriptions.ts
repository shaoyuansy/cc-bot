import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type FeishuRoom = {
  channelId: string;
  conversationId: string;
  conversationType: "chat" | "chat-room";
  targetKind: "id" | "name";
  target: string;
  name: string;
  writesAuthorized: boolean;
};

export function validRoom(row: FeishuRoom) {
  return row && typeof row.channelId === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(row.channelId)
    && !["web", "dingtalk", "feishu"].includes(row.channelId.toLowerCase())
    && typeof row.conversationId === "string" && /^oc_[\w-]+$/.test(row.conversationId)
    && ["chat", "chat-room"].includes(row.conversationType) && ["id", "name"].includes(row.targetKind)
    && typeof row.target === "string" && !!row.target.trim() && row.target.length <= 512
    && typeof row.name === "string" && row.name.length <= 80 && !(row.target + row.name).includes("\0")
    && typeof row.writesAuthorized === "boolean";
}

// One application owns the transport. A web configuration binds only one verified chat.
export function feishuRooms(directory: string, account: string) {
  const path = join(directory, "feishu-web-subscriptions.json");
  let rows: FeishuRoom[] = [];
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved.account !== account || !Array.isArray(saved.rows) || !saved.rows.every(validRoom) ||
        new Set(saved.rows.map((r: FeishuRoom) => r.conversationId)).size !== saved.rows.length ||
        new Set(saved.rows.map((r: FeishuRoom) => r.channelId)).size !== saved.rows.length)
      throw Error("Invalid Feishu subscriptions or changed application");
    rows = saved.rows;
  }
  return {
    rows: (): readonly FeishuRoom[] => rows,
    save(row: FeishuRoom) {
      const next = [...rows.filter(r => r.channelId !== row.channelId), row];
      mkdirSync(directory, {recursive:true});
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, JSON.stringify({account, rows:next}), {mode:0o600, flag:"wx"});
        renameSync(temp, path);
      } catch (error) {
        try { unlinkSync(temp); } catch {}
        throw error;
      }
      rows = next;
    }
  };
}
