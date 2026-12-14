import assert from "node:assert/strict";
import test from "node:test";
import { createWebAPI } from "../src/console/web-api.ts";

test("task list sorts the filtered ledger by updated time before paginating", async () => {
  const stamp = (s: string) => "2026-12-14T" + s + ":00.000Z";
  const task = (id: string, time: string, phase = "closed") => ({
    id, title: id, phase, createdAt: stamp("02:00"), updatedAt: stamp(time), sessions: {}, sources: []
  });
  const unordered = [
    task("old", "03:00"), task("tie-b", "06:00"), task("newest", "07:00", "running"),
    task("tie-a", "06:00"), task("mid", "04:00")
  ];
  const { api } = createWebAPI({
    dataDir: ".", workspace: ".", knowledge: { skillsDir: "." }, adapters: [], options: {},
    ledger: { tasks: () => [...unordered] }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const page = async (query: string) => {
    const out = await api({ path: "/tasks", query: new URLSearchParams(query), method: "GET",
      base: "http://127.0.0.1", sessionId: "test", body: async () => ({}) });
    const data = out?.value as { items: {taskId: string}[]; nextOffset: number | null };
    return { ids: data.items.map(x => x.taskId), next: data.nextOffset };
  };
  assert.deepEqual(await page("limit=2"), { ids: ["newest", "tie-a"], next: 2 });
  assert.deepEqual(await page("state=finished&limit=2"), { ids: ["tie-a", "tie-b"], next: 2 });
  assert.deepEqual(await page("state=finished&limit=2&offset=2"), { ids: ["mid", "old"], next: null });
});

