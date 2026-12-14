import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type { ConsoleEvent } from "./index.ts";

const labels: Record<string, string> = {
  messages: "messages", skills: "skills", memory_files: "memory", system_prompt: "system",
  system_tools: "systemTools", mcp_tools: "tools"
};
const positive = (n?: number): n is number => Number.isSafeInteger(n) && n! > 0;
export function windowCategories(usage: SDKControlGetContextUsageResponse) {
  const counts = new Map<string, number>();
  for (const row of usage.categories ?? []) {
    if (row.kind !== "used" || !positive(row.tokens)) continue;
    const key = labels[row.id ?? ""];
    if (key) counts.set(key, (counts.get(key) ?? 0) + row.tokens);
  }
  // SDK estimates can disagree. Keep the total, but don't draw misleading slices.
  const sum = [...counts.values()].reduce((a, b) => a + b, 0);
  return sum <= usage.totalTokens ? [...counts].map(([key, tokens]) => ({key, tokens})) : [];
}

export function projectContextWindow(events: readonly ConsoleEvent[], reason?: "task-not-started", configuredLimit?: string) {
  const limit = Number(configuredLimit);
  const sample = events.find(event => positive(event.contextWindow?.estimatedTokens) && positive(event.contextWindow?.maxTokens));
  const input = events.flatMap(event => {
    const u = event.usage;
    if (u?.source !== "provider" || !event.requestId ||
      ![u.inputTokens, u.cacheReadTokens, u.cacheWriteTokens].every(n => Number.isSafeInteger(n) && n! >= 0)) return [];
    const tokens = u.inputTokens! + u.cacheReadTokens! + u.cacheWriteTokens!;
    return positive(tokens) ? [{tokens, at: event.at}] : [];
  })[0];
  const compact = events.find(event => event.compact?.trigger === "auto" && positive(event.compact.beforeTokens));
  const diagnostics = {
    ...(positive(limit) && {configuredSdkWindow: limit}),
    ...(sample?.contextWindow && {sdkWindow: sample.contextWindow.maxTokens,
      ...(positive(sample.contextWindow.thresholdTokens) && {sdkCompactThreshold: sample.contextWindow.thresholdTokens})}),
    ...(compact?.compact && {lastAutoCompact: {at: compact.at, beforeTokens: compact.compact.beforeTokens,
      ...(positive(compact.compact.afterTokens) && {afterTokens: compact.compact.afterTokens})}})
  };
  if (sample?.contextWindow) return {
    status: "ready", basis: "sdk-session-estimate", tokens: sample.contextWindow.estimatedTokens,
    ...diagnostics,
    requestAt: sample.at, categories: sample.contextWindow.categories,
    ...(input && {providerInput: {...input, sameRequest: false}})
  };
  if (input) return {status: "ready", basis: "last-provider-input", tokens: input.tokens, requestAt: input.at,
    ...diagnostics};
  return {status: "unavailable", reason, ...diagnostics};
}
