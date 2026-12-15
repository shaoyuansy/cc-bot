import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { AuthorizationHandoff } from "./ledger/types.ts";

type Client = { taskId: string; commands: string[]; executable: string; args: string[]; origin: string; output: string; validitySeconds: number };
const key = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function configuredDeviceClient(raw: string | undefined): Client | undefined {
  if (!raw) return;
  const c = JSON.parse(raw) as Client;
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(c?.taskId) ||
    !Array.isArray(c.commands) || !c.commands.length || c.commands.some(x => typeof x !== "string" || !key(x)) ||
    typeof c.executable !== "string" || !isAbsolute(c.executable) || !Array.isArray(c.args) || c.args.some(x => typeof x !== "string") ||
    typeof c.output !== "string" || !c.output.includes("(?<url>") || !c.output.includes("(?<code>") ||
    !Number.isInteger(c.validitySeconds) || c.validitySeconds < 30 || c.validitySeconds > 900)
    throw new Error("Invalid registered device client");
  const u = new URL(c.origin);
  if (u.protocol !== "https:" || u.origin !== c.origin) throw new Error("Invalid registered device client origin");
  new RegExp(c.output, "u");
  return c;
}

export function requestsDeviceStart(client: Client | undefined, taskId: string, text: string): boolean {
  return client?.taskId === taskId && client.commands.some(command => key(command) === key(text));
}

type Started = { id: string; observedAt: string; authorization: AuthorizationHandoff; stop(): void };
type StartResult = Started | { reason: "client-not-found" | "client-exited" | "invalid-challenge" | "no-challenge" };

export async function startDeviceClient(client: Client, signal?: AbortSignal): Promise<StartResult> {
  if (signal?.aborted) return { reason:"client-exited" };
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:HOME|PATH|USERPROFILE|SYSTEMROOT|WINDIR|LOCALAPPDATA|APPDATA|TMPDIR|TMP|TEMP|LANG|LC_[A-Z_]+|https?_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE)$/iu.test(name)));
  return new Promise(resolve => {
    const child = spawn(client.executable, client.args, { shell:false, windowsHide:true, stdio:["ignore","pipe","pipe"],env });
    const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
    let buffer = "", settled = false;
    const expiration = setTimeout(stop, client.validitySeconds * 1000 + 2000);
    expiration.unref();
    const readyBy = setTimeout(() => fail("no-challenge"), 20_000);
    const clear = () => {clearTimeout(expiration); signal?.removeEventListener("abort", stop);};
    function fail(reason: Exclude<StartResult, Started>["reason"]) {
      if (settled) return;
      settled = true;
      buffer = "";
      clearTimeout(readyBy);
      stop();
      clear();
      resolve({reason});
    }
    function receive(chunk: string) {
      if (settled) return;
      buffer = (buffer + chunk).slice(-8192);
      const groups = new RegExp(client.output, "u").exec(buffer)?.groups;
      if (!groups?.url || !groups.code) return;
      const {url,code} = groups;
      try {
        const parsed = new URL(url);
        if (parsed.origin !== client.origin || parsed.username || parsed.password ||
          /[\s<>]/u.test(url) || !/^[A-Za-z0-9-]{4,32}$/u.test(code)) return fail("invalid-challenge");
      } catch { return fail("invalid-challenge"); }
      settled = true;
      buffer = "";
      clearTimeout(readyBy);
      const observedAt=Date.now();
      resolve({id:randomUUID(),observedAt:new Date(observedAt).toISOString(),authorization:{verificationUrl:url,userCode:code,
        expiresAt:new Date(observedAt + client.validitySeconds * 1000).toISOString(),presentation:"originating-client"},stop});
    }
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", receive);
    child.once("error", error => fail((error as NodeJS.ErrnoException).code === "ENOENT" ? "client-not-found" : "client-exited"));
    child.once("close", () => {fail("client-exited");clear();});
    signal?.addEventListener("abort", stop, {once:true});
  });
}
