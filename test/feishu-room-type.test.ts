import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChannelStore, FeishuChannel } from "../src/channels/index.ts";
import { createWebAPI } from "../src/console/web-api.ts";

test("Feishu room types survive untyped messages, duplicate delivery and restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-type-"));
  const db = join(dir, "channels.sqlite");
  let store = new ChannelStore(db);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const adapter = new FeishuChannel({ appId: "cli_0123456789abcdef", appSecret: "unused" });
  const receive = async (chat_id: string, message_id: string, chat_type?: string) => {
    let inserted;
    await adapter.handleEvent({ event_type: "im.message.receive_v1" }, {
      message: { chat_id, message_id, chat_type, content: '{"text":"test"}' },
      sender: { sender_id: { open_id: "ou_test" } }
    }, message => { inserted = store.receive(message); });
    return inserted;
  };
  assert.equal(await receive("oc_group", "one", "group"), true);
  assert.equal(await receive("oc_group", "one", "group"), false);
  await receive("oc_group", "two");
  await receive("oc_direct", "three", "p2p");
  await receive("oc_history", "four");
  assert.equal(await receive("oc_history", "four", "group"), false);
  store.close();
  store = new ChannelStore(db);
  const { api } = createWebAPI({
    dataDir: dir, workspace: dir, knowledge: { skillsDir: dir },
    options: { env: { CC_FEISHU_RECOVERY_ROOMS: "oc_group,oc_direct,oc_history" } },
    adapters: [adapter], channels: { store }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const result = await api({ method: "GET", path: "/conversations", query: new URLSearchParams(),
    base: "http://127.0.0.1", sessionId: "test", body: async () => null });
  const { items } = result?.value as { items: { type: string; name: string }[] };
  assert.deepEqual(items.map(i => [i.type, i.name]), [
    ["chat-room", "未命名群聊"], ["chat", "未命名单聊"], ["chat-room", "未命名群聊"]
  ]);
});
