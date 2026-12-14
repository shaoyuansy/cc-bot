import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openKnowledge, type Knowledge } from "../src/knowledge/index.ts";
import { startSession } from "../src/runtime.ts";

type ToolCall = { tool_name: string; tool_input: Record<string, unknown>; tool_use_id: string };
const call = (name: string, id: string, file: string, input: Record<string, unknown> = {}): ToolCall => ({
  tool_name: name, tool_use_id: id, tool_input: { file_path: file, ...input }
});

async function instance(t: TestContext) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), "cc-bot-knowledge-batch-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const workspace = join(dataDir, "work");
  await mkdir(workspace);
  return { dataDir, workspace, knowledge: await openKnowledge(dataDir) };
}

function trackRefreshes(t: TestContext, knowledge: Knowledge) {
  const triggered: string[] = [];
  const rename = fs.rename;
  const mock = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    const to = String(args[1]);
    if (to === knowledge.memoryIndexPath || to === knowledge.contactsIndexPath) triggered.push(to);
    return rename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return triggered;
}

test("batch indexing ignores reads and unrelated writes, and keeps contacts Router-only", async (t) => {
  const { workspace, knowledge: k } = await instance(t);
  const memory = join(k.memoryEntriesDir, "demo.md");
  const contact = join(k.contactsEntriesDir, "person.md");
  await writeFile(memory, "# Memory demo\n\n> Lookup only.\n");
  await writeFile(contact, "# Contact demo\n\n> Lookup only.\n");
  const refreshed = trackRefreshes(t, k);
  const argv = { session_id: "fixture", transcript_path: join(workspace, "fixture.jsonl"), cwd: workspace };
  const submit = async (role: "work" | "router", tool_calls: ToolCall[]) => {
    const hook = k.session(role).hooks.PostToolBatch?.[0].hooks[0];
    assert.ok(hook);
    await hook({ ...argv, hook_event_name: "PostToolBatch", tool_calls }, undefined, { signal: new AbortController().signal });
  };
  await submit("work", [call("Read", "read", memory), call("Write", "unrelated", join(workspace, "draft.md"))]);
  assert.deepEqual(refreshed, []);
  await submit("work", [call("Write", "memory", memory), call("Edit", "same-memory", memory), call("Write", "private-contact", contact)]);
  assert.deepEqual(refreshed, [k.memoryIndexPath]);
  await submit("router", [call("Write", "contact", contact), call("Edit", "same-contact", contact)]);
  assert.deepEqual(refreshed, [k.memoryIndexPath, k.contactsIndexPath]);
});

test("native Router indexes four writes in one assistant tool batch before the next model request", { timeout: 45000 }, async (t) => {
  const { dataDir, workspace, knowledge: k } = await instance(t);
  const refreshed = trackRefreshes(t, k);
  const markers = ["Memory A", "Memory B", "Contact A", "Contact B"];
  const tools = markers.map((marker, i) => call("Write", "toolu_batch_" + i,
    join(i < 2 ? k.memoryEntriesDir : k.contactsEntriesDir, "fixture-" + i + ".md"),
    { content: "# " + marker + "\n\n> Lookup label.\n\nPRIVATE_BODY_" + i }));
  let requests = 0;
  let snapshot: { memory: string; contacts: string; refreshed: string[] } | undefined;
  let returnedResults = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.url?.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":30}');
        return;
      }
      if (!req.url?.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const n = ++requests;
      if (n === 2) {
        snapshot = {
          memory: await readFile(k.memoryIndexPath, "utf8"),
          contacts: await readFile(k.contactsIndexPath, "utf8"),
          refreshed: [...refreshed]
        };
        const blocks = body.messages.flatMap((item: { content: unknown }) => Array.isArray(item.content) ? item.content : []);
        returnedResults = blocks.filter((item: { type: string; tool_use_id?: string; is_error?: boolean }) =>
          item.type === "tool_result" && item.tool_use_id?.startsWith("toolu_batch_") && !item.is_error).length;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sse = (type: string, event: Record<string, unknown> = {}) =>
        res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...event }) + "\n\n");
      sse("message_start", { message: {
        id: "msg_batch_" + n, type: "message", role: "assistant", content: [],
        model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 }
      } });
      if (n === 1) {
        tools.forEach(({ tool_name, tool_input, tool_use_id }, index) => {
          sse("content_block_start", { index, content_block: { type: "tool_use", id: tool_use_id, name: tool_name, input: {} } });
          sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool_input) } });
          sse("content_block_stop", { index });
        });
      } else {
        sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Batch complete." } });
        sse("content_block_stop", { index: 0 });
      }
      sse("message_delta", { delta: { stop_reason: n === 1 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } });
      sse("message_stop");
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_CONFIG_DIR|CC_BOT_)/i.test(key)
    && !/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)));
  Object.assign(env, {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    ANTHROPIC_API_KEY: "sk-ant-local-fixture",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    NO_PROXY: "127.0.0.1"
  });
  const { hooks, additionalDirectories, plugins, skills } = k.session("router");
  let result: string | undefined;
  for await (const event of startSession({
    role: "router", workspace, dataDir, env, hooks,
    resources: { additionalDirectories, plugins, skills },
    input: "Write the four fixture entries as one batch.", model: "claude-sonnet-4-6", maxTurns: 4
  })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Batch complete.");
  assert.equal(requests, 2);
  assert.equal(returnedResults, 4);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.refreshed.sort(), [k.memoryIndexPath, k.contactsIndexPath].sort());
  assert.deepEqual(refreshed.sort(), [k.memoryIndexPath, k.contactsIndexPath].sort());
  assert.match(snapshot.memory, /Memory A[\s\S]*Memory B/);
  assert.match(snapshot.contacts, /Contact A[\s\S]*Contact B/);
  assert.doesNotMatch(snapshot.memory + snapshot.contacts, /PRIVATE_BODY_/);
});
