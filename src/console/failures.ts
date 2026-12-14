import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { protectedToolPath, visibleToolBody } from "./web-sessions.ts";

type Diagnostic = { reason: string; code?: string };
type ToolDiagnostic = Diagnostic & { toolName: string; durationMs?: number };
const identifier = (value: string) => /^[\w.:-]{1,80}$/u.test(value) ? value : undefined;
export const nativeToolResultId = (session: string, call: string) => "result:" + session + ":" + call;

export function createSdkFailureDiagnostics(env: NodeJS.ProcessEnv) {
  const secrets = Object.entries(env).flatMap(([key, value]) => /token|password|secret|api[_-]?key/i.test(key) && value ? [value] : []);
  const toolFailures = new Map<string, ToolDiagnostic>();
  const modelFailures = new Map<string, Diagnostic>();
  const stash = <T>(store: Map<string, T>, key: string, value: T) => {
    if (store.size >= 256) store.delete(store.keys().next().value!);
    store.set(key, value);
  };
  const take = <T>(store: Map<string, T>, key: string) => {
    const value = store.get(key);
    store.delete(key);
    return value;
  };
  const reason = (error: string) => visibleToolBody(error, secrets).trim().slice(0, 500);
  const hooks = {
    PostToolUseFailure: [{ hooks: [async event => {
      if (event.hook_event_name !== "PostToolUseFailure" || event.is_interrupt) return {};
      const name = identifier(event.tool_name);
      if (!name) return {};
      const detail = protectedToolPath(event.tool_input) ? "" : reason(event.error);
      const duration = event.duration_ms;
      stash(toolFailures, nativeToolResultId(event.session_id, event.tool_use_id), {
        toolName: name, reason: detail,
        ...(typeof duration === "number" && Number.isFinite(duration) && duration >= 0 && { durationMs: duration })
      });
      return {};
    }] }],
    StopFailure: [{ hooks: [async event => {
      if (event.hook_event_name !== "StopFailure") return {};
      const code = identifier(event.error);
      const detail = event.error_details ? reason(event.error_details) : "";
      if (code) stash(modelFailures, event.session_id, { code, reason: detail || code });
      return {};
    }] }]
  } satisfies NonNullable<Options["hooks"]>;
  return {
    hooks,
    takeTool: (session: string, call: string) => take(toolFailures, nativeToolResultId(session, call)),
    takeModel: (session: string) => take(modelFailures, session)
  };
}
