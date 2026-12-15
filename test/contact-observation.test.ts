import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { ChannelStore } from "../src/channels/store.ts";
import type { InboundMessage } from "../src/channels/types.ts";
import { openKnowledge } from "../src/knowledge/index.ts";
import { startService } from "../src/service.ts";

function incoming(messageId: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId, channel: "dingtalk", conversationId: "fixture", senderId: "known-actor", senderName: "翠丝",
    kind: "message", revision: "original", occurredAt: Date.now(), text: "MESSAGE_BODY_NOT_FOR_CONTACTS",
    ...overrides
  };
}

async function waitFor(check: () => Promise<void>) {
  for (let i = 0; i < 130; i++) {
    try { return await check(); } catch (error) { if (i === 129) throw error; }
    await sleep(100);
  }
}

test("Bot backfills the contact behind 20 past messages and learns live senders without talking to them", {timeout: 25000}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-contact-observations-"));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const knowledge = await openKnowledge(dataDir);
    const curated = "# 手工档案\n\n> 已确认职责。\n\nPRESERVE_THIS_BODY\n";
    const existing = join(knowledge.contactsEntriesDir, "curated.md");
    await writeFile(existing, curated);
    const inbox = new ChannelStore(join(dataDir, "channels.sqlite"));
    try {
      for (let i = 0; i < 20; i++) inbox.receive(incoming("history-" + i, {origin:"history"}));
      inbox.receive(incoming("same-name", {senderName:"手工档案",senderId:"unbound-name-match"}));
      inbox.receive(incoming("own", {own:true,senderName:"不应建档：自身"}));
      inbox.receive(incoming("local-account", {fromChannelAccount:true,senderName:"不应建档：渠道账号"}));
      inbox.receive(incoming("web", {channel:"web",senderName:"不应建档：控制台"}));
      inbox.receive(incoming("reaction", {kind:"reaction",senderName:"不应建档：表情"}));
      inbox.receive(incoming("body-only", {senderName:undefined}));
      for (let batch = inbox.nextBatch(100); batch.length; batch = inbox.nextBatch(100)) {
        inbox.acknowledge(batch.map(x => x.sequence));
      }
    } finally { inbox.close(); }

    let turns = 0, sends = 0;
    const start = () => startService({
      dataDir, workspace: join(dataDir,"work"),
      adapters:[{ id:"dingtalk", async send(intent) { sends++; return {...intent,state:"sent",messageId:"fixture"}; } }],
      run: withReplyReview(async () => { turns++; return { sessionId:"fixture",text:"",structured:{action:"ignore"},events:[] }; })
    });
    service = await start();
    await waitFor(async () => {
      const idx = await service!.knowledge.readContactsIndex();
      assert.match(idx, /\[翠丝\]/u);
      assert.doesNotMatch(idx, /不应建档|known-actor|MESSAGE_BODY_NOT_FOR_CONTACTS/u);
      assert.equal((await readdir(knowledge.contactsEntriesDir)).length, 2);
    });
    assert.equal(turns, 0, "the historical messages must not be routed back to the model");
    const profile = (await readdir(knowledge.contactsEntriesDir)).find(x=>x.startsWith("observed-"))!;
    const profileText = await readFile(join(knowledge.contactsEntriesDir,profile),"utf8");
    assert.match(profileText, /"channel":"dingtalk","senderId":"known-actor"/);
    assert.doesNotMatch(profileText, /MESSAGE_BODY_NOT_FOR_CONTACTS/);
    assert.equal(await readFile(existing,"utf8"), curated);

    service.channels.receive(incoming("live", {senderId:"live-actor",senderName:"另一位联系人",origin:"live"}));
    await waitFor(async () => assert.match(await service!.knowledge.readContactsIndex(), /\[另一位联系人\]/u));
    await service.close();
    service = await start();
    await waitFor(async () => assert.equal((await readdir(knowledge.contactsEntriesDir)).length, 3));
    assert.equal((await service.knowledge.readContactsIndex()).match(/\[翠丝\]/gu)?.length,1);
    assert.equal(sends, 0);
  } finally {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
