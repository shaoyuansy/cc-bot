import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { DingTalkChannel } from "../src/channels/dingtalk.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const image = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");
const imageMessage = "image-88", conversation = "fixture-room", textMessage = "text-90";
const request = "[图片消息] 截图中的两项旧任务直接关闭。";

for (const batch of [false, true]) test("Router can read a DingTalk screenshot before deciding existing task closure (" + (batch ? "batch" : "single") + ")", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-router-image-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const calls: string[] = [];
  const tasks = ["old-export", "old-unlock"];
  const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
    async *events() {},
    async run(args, cwd) {
      const value = (flag: string) => args[args.indexOf(flag) + 1];
      if (args[1] === "+messages-mget") {
        assert.equal(value("--msg-ids"), imageMessage);
        calls.push("lookup");
        return { ok: true, data: { contractVersion: "im.message-list.v1", messagesComplete: true, failedCount: 0,
          messages: [{ messageId: imageMessage, conversationId: conversation, senderId: "operator", msgType: "richText", text: request,
            resourceRefs: [{type:"mediaId", resourceId:"asset-wrong-room", download:{ arguments:{"open-conversation-id":"unrelated-room"}}},
              {type:"mediaId", resourceId:"asset-for-source"}] }] } };
      }
      if (args[1] === "+messages-resource-download") {
        assert.equal(value("--message-id"), imageMessage);
        assert.equal(value("--open-conversation-id"), conversation);
        assert.equal(value("--resource-id"), "asset-for-source");
        calls.push("download");
        await writeFile(join(cwd!, value("--output")!), image);
        return { ok: true, data: { messageVerified:true, messageId:imageMessage, resourceId:"asset-for-source",
          resourceType:"mediaId", localPath:value("--output") } };
      }
      assert.fail("Unexpected provider call: " + args[1]);
    }
  }});
  const channels = new ChannelGateway({ store, adapters:[adapter] });
  let routerReads = 0;
  const app = new CCApplication({ workspace: dir, dataDir: dir, ledger, channels, async run(options, turn) {
    assert.equal(options.role, "router");
    let output: Record<string, unknown> = { action: "ignore" };
    if (turn.message === request || turn.objective.startsWith("Process this numbered batch")) {
      assert.deepEqual(calls, ["lookup", "download"]);
      assert.equal(turn.attachments?.length, 1);
      const label = turn.attachments![0]!;
      if (batch) assert.match(label, /^Position 1: /);
      const path = label.match(/Use native Read on (.*?) before deciding/)?.[1];
      assert.ok(path);
      assert.deepEqual(await readFile(path), image);
      routerReads++;
      const close = { action: "close", closeTaskIds: tasks };
      output = batch ? { action: "batch", decisions: [{ position: 1, decision: close },
        { position: 2, decision: { action: "ignore" } }] } : close;
    } else {
      assert.equal(turn.message, "普通文字不必查附件");
      assert.deepEqual(turn.attachments ?? [], []);
    }
    return { sessionId: "router-test", text: "", output, durationMs: 1,
      firstOutputMs: 1, usage: { inputTokens: 1, outputTokens: 1 } };
  }});
  t.after(async () => { store.close(); ledger.close(); await rm(dir, {recursive:true, force:true}); });
  const source = { channel: adapter.id, conversationId: conversation, messageId: "original" };
  for (const taskId of [...tasks, "unrelated"]) {
    ledger.createTask({id:taskId, title:"Synthetic task " + taskId, source});
  }
  const receive = (msgId: string, content: string) => {
    const incoming = adapter.message({ type:"user_im_message_receive_group", conversation_id:conversation,
      message_id:msgId, sender_open_dingtalk_id:"operator", content });
    assert.ok(incoming);
    assert.equal(incoming.attachments, undefined);
    channels.receive({ ...incoming, origin:"live" });
  };
  receive(imageMessage, request);
  if (batch) receive(textMessage, "普通文字不必查附件");
  assert.equal(await app.poll(), batch ? 2 : 1);
  if (!batch) {
    receive(textMessage, "普通文字不必查附件");
    assert.equal(await app.poll(), 1);
  }
  assert.deepEqual(calls, ["lookup", "download"]);
  assert.equal(routerReads, 1);
  for (const id of tasks) assert.equal(ledger.task(id)?.phase, "closed");
  assert.notEqual(ledger.task("unrelated")?.phase, "closed");
  assert.equal(ledger.tasks().length, 3);
});

