import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type WebAPI, webError } from "./web.ts";
import { openModelSettings } from "./model-settings.ts";
import type { WorkLog } from "./work-log.ts";

export function createWebSettings({ dataDir, workspace, skillsDir, env, model, workLog, modelSettings }:
  { dataDir: string; workspace?: string; skillsDir?: string; env?: NodeJS.ProcessEnv; model?: string; workLog?: WorkLog;
    modelSettings?: ReturnType<typeof openModelSettings> }) {
  const settings = modelSettings ?? openModelSettings(dataDir, env, model);
  const project = () => ({ ...settings.project(), githubScope: "", ...(workLog && { workLog: workLog.view() }) });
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
    if (path === "/settings/model-catalog") {
      if (read) return {value:settings.catalog()};
      if (method === "PUT") return {value:await settings.saveCatalog(await body())};
    }
    if (method === "PUT") {
      if (path === "/settings/provider") return {value:await settings.saveProvider(await body())};
      if (path === "/settings/role-model") return {value:await settings.saveRole(await body())};
      if (path === "/settings/secrets/model") return {value:await settings.saveSecret(await body())};
    }
    if (read && path === "/settings/deployment") return { value: await deployment() };
    if (path === "/settings/work-log" && workLog) {
      if (read) return { value: workLog.view() };
      if (method === "PUT") return { value: await workLog.save(await body()) };
    }
    if (path === "/settings/work-log") return webError(503, "SETTINGS_UNAVAILABLE");
  };
  return { project, api };
}
