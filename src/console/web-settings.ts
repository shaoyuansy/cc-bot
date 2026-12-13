import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { revisionOf, type WebAPI, webError } from "./web.ts";
import type { WorkLog } from "./work-log.ts";

function displayEndpoint(value: string | undefined): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:")
      && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/"
      ? url.origin : "";
  } catch {
    return "";
  }
}

export function createWebSettings({ dataDir, workspace, skillsDir, env = process.env, model, workLog }:
  { dataDir: string; workspace?: string; skillsDir?: string; env?: NodeJS.ProcessEnv; model?: string; workLog?: WorkLog }) {
  const effectiveModel = model || env.CC_BOT_MODEL || "";
  const modelConfigured = !!effectiveModel;
  const modelSource = env.CC_BOT_MODEL ? [{ name: "CC_BOT_MODEL", source: "environment" }] : [];
  const connection = {
    provider: "claude", model: effectiveModel, api: "anthropic-messages",
    baseURL: displayEndpoint(env.ANTHROPIC_BASE_URL)
  };
  const secret = {
    configured: !!(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY),
    writable: false,
    source: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY ? "environment" : "not-observed"
  };
  const selection = { provider: connection.provider, model: effectiveModel };
  const name = "Claude Agent SDK";
  const catalog = [{
    provider: connection.provider, name,
    models: modelConfigured ? [{ id: effectiveModel, name: effectiveModel, reasoningEfforts: [] }] : []
  }];
  const roleModels = {
    catalog,
    roles: ["router", "task"].map(role => ({
      role, editable: false, saved: selection, savedExplicit: false, running: selection,
      nextStart: selection, environmentOverrides: modelSource, restartRequired: false
    }))
  };
  const providers = [{
    ...connection, name, baseURLConfigured: !!env.ANTHROPIC_BASE_URL, secret,
    models: modelConfigured ? [{
      id: effectiveModel, name: effectiveModel, configuredName: null,
      configuredReasoningEfforts: null, input: [], configuredInput: null, reasoningEfforts: [],
      references: ["default", "role:router", "role:task"]
    }] : []
  }];
  const modelCatalog = {
    editable: false,
    version: revisionOf(JSON.stringify(providers)),
    providers
  };
  const project = () => ({
    model: connection, roleModels, secrets: {
      model: secret, github: { configured: false, writable: false, source: "not-configured" }
    }, restartRequired: false, githubScope: "", ...(workLog && { workLog: workLog.view() })
  });
  const deployment = async () => {
    const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    const root = resolve(dataDir);
    return {
      version: manifest.version,
      runtime: "Node.js " + process.version + " · " + process.platform + "/" + process.arch,
      mode: workspace && resolve(workspace) !== resolve(root, "workspace") ? "legacy" : "portable",
      pathScope: "instance",
      directories: [
        { id: "data", label: "数据目录", path: root },
        { id: "workspace", label: "任务工作区", path: workspace ? resolve(workspace) : null },
        { id: "sdk", label: "Claude Agent SDK 会话目录", path: join(root, "claude") },
        { id: "knowledge", label: "知识目录", path: join(root, "knowledge") }
      ],
      skillDirectories: skillsDir ? [{ kind: "custom", path: resolve(skillsDir) }] : null
    };
  };
  const api: WebAPI = async ({ path, method, body }) => {
    const read = method === "GET" || method === "HEAD";
    if (read && path === "/settings/model-catalog") return { value: modelCatalog };
    if (read && path === "/settings/deployment") return { value: await deployment() };
    if (path === "/settings/work-log" && workLog) {
      if (read) return { value: workLog.view() };
      if (method === "PUT") return { value: await workLog.save(await body()) };
    }
    if (!read && ["/settings/model-catalog", "/settings/provider", "/settings/role-model"].includes(path))
      return webError(405, "SETTINGS_MANAGED_BY_ENVIRONMENT");
    if (path === "/settings/work-log") return webError(503, "SETTINGS_UNAVAILABLE");
  };
  return { project, api };
}
