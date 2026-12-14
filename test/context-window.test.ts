import assert from "node:assert/strict";
import test from "node:test";
import type { ConsoleEvent } from "../src/console/index.ts";
import { ConsoleHistory } from "../src/console/history.ts";
import { projectContextWindow, windowCategories } from "../src/console/context-window.ts";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";

test("Context uses SDK session estimates, or actual provider input without inventing a limit", () => {
  const store = new ConsoleHistory(":memory:");
  try {
    const base = { at: "2026-12-14T00:00:00Z", role: "router" as const };
    const provider: ConsoleEvent = {...base, id: "p", kind: "model.output", label: "Input", requestId: "request",
      usage: { source: "provider", inputTokens: 0, cacheReadTokens: 24, cacheWriteTokens: 3 } };
    store.append([provider, ...Array.from({length: 80}, (_, i): ConsoleEvent => ({
      ...base, id: "event" + i, kind: "tool.call", label: "Unrelated" }))]);
    assert.deepEqual(projectContextWindow(store.contextEvents("router")), {
      status: "ready", basis: "last-provider-input", tokens: 27, requestAt: base.at
    });
    const window = { compactId: "sample", estimatedTokens: 30, maxTokens: 100, autoCompactEnabled: true,
      categories: [{key: "messages", tokens: 11}] };
    store.append([
      {...base, id: "auto", kind: "session.compact", label: "Automatic", compact: {trigger: "auto", beforeTokens: 68, afterTokens: 14}},
      {...base, id: "manual", kind: "session.compact", label: "Manual", compact: {trigger: "manual", beforeTokens: 20}},
      { ...base, id: "w", kind: "session.context", label: "SDK", contextWindow: window }
    ]);
    assert.deepEqual(projectContextWindow(store.contextEvents("router")), {
      status: "ready", basis: "sdk-session-estimate", tokens: 30, sdkWindow: 100, categories: window.categories,
      lastAutoCompact: {at: base.at, beforeTokens: 68, afterTokens: 14},
      requestAt: base.at, providerInput: {tokens: 27, at: base.at, sameRequest: false}
    });
    assert.equal(projectContextWindow(store.contextEvents("router"), undefined, "70").configuredSdkWindow, 70);
    const withoutSample = projectContextWindow([provider], undefined, "472000");
    assert.equal(withoutSample.configuredSdkWindow, 472000);
    assert.equal("contextWindow" in withoutSample, false);
    store.append(Array.from({length: 70}, (_, i) => ({ ...provider, id: "usage-" + i })));
    assert.equal(projectContextWindow(store.contextEvents("router")).lastAutoCompact?.beforeTokens, 68);
    store.append([{ ...provider, id: "work-provider", role: "work", taskId: "task-a" }]);
    assert.equal(projectContextWindow(store.contextEvents("work", "task-a")).status, "ready");
    assert.equal(projectContextWindow(store.contextEvents("work", "task-b")).status, "unavailable");
  } finally { store.close(); }
});

test("SDK window sections exclude reserves, free space and deferred tools", () => {
  const usage = { totalTokens: 17, categories: [
    { id: "messages", kind: "used", tokens: 11 },
    { id: "system_tools", kind: "used", tokens: 5 },
    { id: "free_space", kind: "free", tokens: 110 },
    { id: "compact_buffer", kind: "buffer", tokens: 7 },
    { id: "mcp_tools", kind: "deferred", tokens: 20 }
  ] } as SDKControlGetContextUsageResponse;
  assert.deepEqual(windowCategories(usage), [{ key: "messages", tokens: 11 }, { key: "systemTools", tokens: 5 }]);
  assert.deepEqual(windowCategories({...usage, totalTokens: 12}), []);
});
