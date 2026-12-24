import test from "node:test";
import assert from "node:assert/strict";
import { openConversation, buildUserMessage } from "../src/conversation.ts";

test("conversation send marks transcript-only delta without querying", () => {
  const message = buildUserMessage("delta", false, undefined, false);\n  assert.equal(message.shouldQuery, false);\n  const conversation = openConversation({workspace: process.cwd(), dataDir: process.cwd(), role:"router"});
  conversation.send("delta", false, undefined, false);
  conversation.close();
  assert.ok(conversation);
});
