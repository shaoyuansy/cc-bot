import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createWebAPI } from "../src/console/web-api.ts";
import { inventory } from "../src/console/web.ts";
import { openKnowledge } from "../src/knowledge/index.ts";

test("Evolution counts indexed memory bodies and filters categories and uses only index descriptions in the list", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-evolution-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const knowledge = await openKnowledge(dataDir);
  const write = async (file: string, text: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
  };
  const memory = (file: string, text: string) => write(join(knowledge.memoryDir, file), text);
  const indexed = (label: string, target: string) => "- [" + label + "](<" + target + ">)";
  const leaf = "# Identical title\n\n> Body header that must not leak into the list.\n\nSummary: Exact original body.\n\n**Why:** Verified reason.\n\n**How to apply:** Use on demand.\n";
  const root = [
    indexed("Alpha", "entries/alpha.md"), indexed("Beta", "entries/beta.md"),
    indexed("Direct", "entries/direct.md"), indexed("Fresh index description.", "entries/fresh.md"), indexed("Outside", "../outside.md")
  ].join("\n");
  const alpha = [
    "# Alpha", indexed("A", "../categories/a/entries/item.md") + " — Independent lookup description.",
    indexed("Shared", "../categories/b/entries/item.md"), indexed("Missing", "../categories/a/entries/gone.md"),
    indexed("Outside", "../../outside.md")
  ].join("\n");
  await memory("index.md", root);
  await memory("entries/alpha.md", alpha);
  await memory("entries/beta.md", "# Beta\n\n" + indexed("B", "../categories/b/entries/item.md"));
  await memory("entries/direct.md", "# Direct\n\n" + indexed("Ordinary link", "https://example.com/ref.md"));
  await memory("entries/fresh.md", "> File lookup description, not the index link text.\n\nSummary: Full private body.\n");
  await memory("categories/a/entries/item.md", leaf);
  await memory("categories/b/entries/item.md", leaf.replace("Exact original", "Second"));
  await memory("categories/a/entries/unindexed.md", "# Not in the index");
  await write(join(dirname(knowledge.memoryDir), "outside.md"), "# Not a memory");
  await write(join(knowledge.skillsDir, "demo", "SKILL.md"), "# One skill");
  const { api } = createWebAPI({
    dataDir, workspace: dataDir, knowledge, options: {}, adapters: []
  } as Parameters<typeof createWebAPI>[0]);
  const get = async (path: string, query: Record<string, string> = {}) => {
    const out = await api({ path, query: new URLSearchParams(query), method: "GET", base: "http://127.0.0.1",
      sessionId: "fixture", body: async () => ({}) });
    assert.ok(out);
    return out.value as {
      total: number; nextOffset: number | null;
      items: {id: string; revision: string; name: string; summary?: string; categories: string[]}[];
      memory: { acceptedCount: number; categories: {id: string; name: string}[] };
      skills: { totalCount: number }; current: {text: string}
    };
  };
  const all = await get("/evolution", { kind: "memory" });
  assert.equal(all.total, 4);
  assert.equal(all.memory.acceptedCount, 4);
  assert.equal(all.skills.totalCount, 1);
  assert.deepEqual(all.memory.categories.map(c => c.name), ["Alpha", "Beta"]);
  assert.deepEqual(all.items.map(row => row.name).sort(), ["A", "Direct", "Fresh index description.", "Shared"]);
  assert.equal(all.items.find(row => row.name === "A")?.summary, "Independent lookup description.");
  assert.equal(all.items.find(row => row.name === "Shared")?.summary, undefined);
  assert.equal(new Set(all.items.map(row => row.id)).size, 4);
  assert.equal(all.items.find(row => row.name === "Fresh index description.")?.summary, "Fresh index description.");
  const category = all.memory.categories[0]!.id;
  const page = await get("/evolution", { kind: "memory", category, limit: "1" });
  assert.equal(page.total, 2);
  assert.equal(page.memory.acceptedCount, 4);
  assert.equal(page.nextOffset, 1);
  const second = await get("/evolution", { kind: "memory", category, limit: "1", offset: "1" });
  assert.notEqual(page.items[0]!.id, second.items[0]!.id);
  assert.equal(second.nextOffset, null);
  const bodies = await Promise.all([...page.items, ...second.items].map(({id, revision}) => get("/evolution/items/" + id, {revision})));
  assert.ok(bodies.some(body => body.current.text === leaf));
  await assert.rejects(get("/evolution/items/" + page.items[0]!.id, {revision: "old"}), /SESSION_PAGE_STALE/);
  const skills = await get("/evolution", { kind: "skill", category });
  assert.deepEqual(skills.items.map(row => row.name), ["One skill"]);
  assert.equal(await readFile(knowledge.memoryIndexPath, "utf8"), root);
  assert.equal(await readFile(join(knowledge.memoryEntriesDir, "alpha.md"), "utf8"), alpha);
});

test("rebuilding the index for a titleless memory keeps a single description and a stable path", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-memory-description-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const knowledge = await openKnowledge(dataDir);
  const description = "When to check this entry. What it helps decide.";
  const body = "Summary: Full conclusion.\n\n**Why:** Confirmed reason.\n\n**How to apply:** Apply in context.\n";
  await writeFile(join(knowledge.memoryEntriesDir, "stable-key.md"), "> " + description + "\n\n" + body, "utf8");
  await knowledge.refreshIndexes();
  const index = await readFile(knowledge.memoryIndexPath, "utf8");
  assert.equal(index, "# Shared memory\n\n- [" + description + "](<entries/stable-key.md>)\n");
  const { files } = await inventory(knowledge.memoryIndexPath, knowledge.skillsDir);
  assert.equal(files[0]?.data.summary, description);
  assert.equal(files[0]?.text, "> " + description + "\n\n" + body);
});
