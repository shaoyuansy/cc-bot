import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { nativeSessionPage } from "../src/console/web-sessions.ts";

test("native tool details preserve matching outputs across page refresh and protect credentials", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-native-detail-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionId = "17b397d1-eda5-44ba-912c-e231f2fa678a";
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const file = join(dir, sessionId + ".jsonl");
  let entry = 0;
  const row = (type: "assistant" | "user", ...content: unknown[]) =>
    JSON.stringify({ sessionId, uuid: "entry-" + ++entry, type, message: { content } }) + "\n";
  const call = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
  const result = (id: string, content?: unknown, isError?: boolean) => ({ type: "tool_result", tool_use_id: id, content, is_error: isError });
  await writeFile(file, row("assistant",
    call("a", "Read", { file_path: "sample.txt" }), call("b", "StructuredOutput", { decision: "look up" }),
    call("c", "Read", { file_path: ".env" }), call("d", "Grep", { pattern: "something" }),
    call("e", "Bash", { command: "example" })));
  const params = { dataDir, sessionId, active: true, role: "router" as const, secrets: ["fixture-sensitive-value"] };
  const initial = await nativeSessionPage({ ...params, query: new URLSearchParams() });
  assert.equal(initial?.items[0]?.toolName, "Read");
  assert.match(initial?.items[0]?.text ?? "", /sample\.txt/);
  assert.ok(initial?.checkpoint);
  await appendFile(file, row("user",
    result("a", "line 1\nline 2\n"),
    result("b", [{ type: "text", text: "first" }, { type: "text", text: "second" }]),
    result("c", "unstructured-private-content"),
    result("d"),
    result("e", "failed fixture-sensitive-value", true),
    result("from-another-page", "not attributable")));
  const page = await nativeSessionPage({ ...params, query: new URLSearchParams({ checkpoint: initial!.checkpoint }) });
  assert.deepEqual(page?.items.map(x => [x.toolName, x.text, x.detailState, x.isError]), [
    ["Read", "line 1\nline 2\n", undefined, false],
    ["StructuredOutput", "first\nsecond", undefined, false],
    ["Read", "", "withheld", false],
    ["Grep", "", "not-recorded", false],
    ["Bash", "failed [已隐藏凭据]", undefined, true],
    [undefined, "", "withheld", false]
  ]);
  assert.ok(initial?.items.every(x => x.nativeTool === true));
  assert.ok(page?.items.every(x => x.nativeTool === true));
  assert.equal(page?.items[0]?.source?.sessionId, sessionId);
  assert.equal(page?.items[0]?.source?.callId, "a");
});
