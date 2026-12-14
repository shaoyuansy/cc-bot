import assert from "node:assert/strict";
import test from "node:test";
import { DingTalkChannel } from "../src/channels/dingtalk.ts";

test("DingTalk can resolve an old quote without downloading or storing history", async () => {
  const calls: (readonly string[])[] = [];
  const row = {messageId:"old", conversationId:"room", senderId:"owner", text:"Original old status",
    createTime:"2026-12-12 05:00:22"};
  const channel = new DingTalkChannel({selfSenderId:"owner", transport:{
    async run(args) {
      calls.push(args);
      return {contractVersion:"im.message-list.v1",messagesComplete:true,failedCount:0,data:{messages:[row]}};
    },
    async *events() {}
  }});
  const source = {channel:"dingtalk",conversationId:"room",messageId:"old"};
  const read = await channel.readMessage(source);
  assert.equal(read?.text,row.text);
  assert.equal(read?.origin,"history");
  assert.equal(calls[0]?.[1],"+messages-mget");
  assert.equal(await channel.readMessage({...source, conversationId:"other"}),undefined);
  assert.equal(await channel.readMessage({...source, messageId:"unrelated"}),undefined);
});
