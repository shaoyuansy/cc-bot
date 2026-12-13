
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CCApplication } from "../application.ts";
import type { ChannelGateway } from "../channels/gateway.ts";
import type { ChannelStore } from "../channels/store.ts";
import type { ChannelAdapter, InboxEntry } from "../channels/types.ts";
import type { Knowledge } from "../knowledge/index.ts";
import { OperatorPrinciplesError } from "../knowledge/operator-principles.ts";
import type { TaskLedger } from "../ledger/index.ts";
import type { Task } from "../ledger/types.ts";
import type { ConsoleEvent } from "./index.ts";
import type { ConsoleHistory } from "./history.ts";
import { createAppearance, inventory, revisionOf, type WebAPI, webError } from "./web.ts";

export const webRoom = "primary";
const webChannel = "web";
const roomKey = (channel: string, conversationId: string) => JSON.stringify([channel, conversationId]);
const webKey = roomKey(webChannel, webRoom);

const writtenBody = (e: InboxEntry) => ({
  id: e.message.messageId, role: e.message.own ? "assistant" : "user", text: e.message.text,
  senderName: e.message.senderName, createdAt: new Date(e.message.occurredAt).toISOString(),
  ...(!e.message.own && e.message.channel === webChannel && { requestId: e.message.messageId }),
  ...(e.disposition && { status: "failed", failure: { reason: e.disposition } })
});

export function createWebChannel(store: ChannelStore): ChannelAdapter {
  return {
    id: webChannel,
    async send(intent) {
      const { id, channel, conversationId, text, replyTo } = intent;
      if (conversationId !== webRoom || intent.file) return { id, channel, conversationId, state: "failed" };
      const messageId = "reply:" + id;
      if (!store.message(channel, conversationId, messageId)) {
        store.receive({ messageId, channel, conversationId, text, replyTo, occurredAt: Date.now(),
          own: true, senderId: "cc-bot", senderName: "CC Bot", kind: "message", revision: "original" });
      }
      return { id, channel, conversationId, state: "sent", messageId };
    }
  };
}

const taskFilter = (task: Task) => task.phase === "closed" ? "closed" : task.phase === "delivered" ? "delivered"
  : task.followUp || task.interruption ? "follow-up" : "progressing";

function projectTask(task: Task) {
  const waiting = task.followUp?.plan;
  const end = task.delivery?.at ?? task.closure?.at;
  const status = task.phase === "closed" ? "closed" : task.phase === "delivered" ? "delivered"
    : task.interruption ? "interrupted" : task.phase === "completed" ? "completed" : task.phase;
  const lifecycleStage = task.interruption ? "attention" : task.phase === "queued" ? "queued"
    : task.phase === "running" && !waiting ? "executing" : undefined;
  return {
    taskId: task.id, title: task.title, state: status, lifecycleStage, createdAt: task.createdAt, updatedAt: task.updatedAt,
    pendingReview: task.phase === "completed" && !task.review?.accepted,
    pendingFollowUp: !!waiting,
    followUpPlan: waiting && { action: waiting.nextStep, owner: waiting.assignee, expectedAt: waiting.checkAt,
      ...(waiting.kind === "prerequisite" && { waitKind: "prerequisite", waitingFor: waiting.taskId }) },
    closeReason: task.closure?.reason, closedAt: task.closure?.at,
    result: task.work && { summary: task.work.result },
    session: task.sessions.work && { sessionId: task.sessions.work, role: "execution", status: task.phase === "running" ? "running" : "idle" },
    durations: {
      observedAt: new Date().toISOString(),
      total: { milliseconds: end ? Date.parse(end) - Date.parse(task.createdAt) : 0, activeSince: end ? null : task.createdAt },
      execution: { milliseconds: null, activeSince: null }
    }
  };
}

function projectEvent(event: ConsoleEvent) {
  const compaction = event.compact;
  return { id: event.id, createdAt: event.at, text: event.label, role: "assistant", kind: compaction ? "compaction" : "sdk-event",
    ...(compaction ? { compaction: { mode: "foreground", tokensBefore: compaction.beforeTokens, tokensAfter: compaction.afterTokens } } : {}),
    ...(event.callId ? { callId: event.callId } : {}) };
}

const number = (input: string | null, fallback: number) => input !== null && /^\d{1,9}$/.test(input) ? Number(input) : fallback;
const page = <T>(items: readonly T[], offset: number, limit: number) =>
  ({ items: items.slice(offset, offset + limit), total: items.length, offset, nextOffset: offset + limit < items.length ? offset + limit : null });

export function createWebAPI({ app, channels, ledger, knowledge, history, options, adapters, dataDir }:
  { app: CCApplication; channels: ChannelGateway; ledger: TaskLedger; knowledge: Knowledge; history: ConsoleHistory;
    options: { env?: NodeJS.ProcessEnv; model?: string }; adapters: readonly ChannelAdapter[]; dataDir: string }) {
  const appearance = createAppearance(join(dataDir, "console-appearance.json"));
  const namesFile = join(dataDir, "console-conversation-names.json");
  const names = async () => readFile(namesFile, "utf8").then(x => JSON.parse(x) as Record<string, string>)
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return {} as Record<string, string>;
      throw err;
    });
  let renamePending: Promise<unknown> = Promise.resolve();
  const roomType = (channel: string, id: string) => channel === webChannel ? "chat"
    : id.startsWith("cid") ? "chat-room" : "chat";
  const decodeRoom = (value: string) => {
    try {
      const r: unknown = JSON.parse(value);
      if (Array.isArray(r) && r.length === 2 && r.every(item => typeof item === "string" && item.length > 0)) {
        return r as [string, string];
      }
    } catch {}
    return undefined;
  };
  const listRooms = async () => {
    const aliases = await names();
    return channels.store.conversationSummaries().filter(r => r.channel !== webChannel)
      .map(({ channel, conversationId, updatedAt }) => {
        const id = roomKey(channel, conversationId);
        return { id, channelId: channel, type: roomType(channel, conversationId), name: aliases[id] || conversationId,
          customName: aliases[id] ?? null, updatedAt: new Date(updatedAt).toISOString() };
      });
  };
  const knownChannels = adapters.map(adapter => adapter.id);
  const listChannels = async () => {
    const custom = await names();
    return knownChannels.map(channelId => {
      const intake = channels.store.intake(channelId);
      const adapter = adapters.find(x => x.id === channelId)!;
      const web = channelId === webChannel;
      return { channelId, type: web ? "web-console" : channelId === "dingtalk" ? "dingtalk-dws" : channelId,
        name: web ? custom[webKey] || "Web" : channelId === "dingtalk" ? "DingTalk" : channelId === "feishu" ? "Feishu" : channelId,
        enabled: true, connected: web || undefined, connectionState: intake.paused ? "paused" : web ? "ready" : "unknown",
        ingress: { supported: !web, available: !web, backfill: adapter.history ? "history" : "none",
          requestedPaused: intake.paused, state: intake.paused ? "paused" : web ? "unavailable" : "receiving", errorCode: null } };
    });
  };
  const operator = options.env?.CC_BOT_CONSOLE_OPERATOR || "Operator";
  const taskAt = (id: string) => ledger.task(decodeURIComponent(id)) ?? webError(404, "TASK_NOT_FOUND");
  const contexts = (scope: "router" | "work", task?: Task) => {
    const h = history.page();
    const e = h.events.find(x => x.role === scope && (!task || x.taskId === task.id) && x.contextWindow);
    const provider = h.events.find(x => x.role === scope && (!task || x.taskId === task.id) && x.usage?.source === "provider" && x.usage.inputTokens);
    const token = e?.contextWindow;
    return token ? { status: "ready", basis: scope === "router" ? "router-request-estimate" : "work-request-estimate",
      tokens: token.estimatedTokens, contextWindow: token.maxTokens, requestAt: e.at,
      ...(provider && { providerInput: { tokens: provider.usage!.inputTokens, at: provider.at,
        sameRequest: !!provider.requestId && provider.requestId === e.requestId } }) }
      : { status: "unavailable", reason: task && !task.sessions.work ? "task-not-started" : "awaiting-model-usage" };
  };
  const webapi: WebAPI = async ({ path, query, method, body }) => {
    const get = method === "GET" || method === "HEAD", ok = (value: unknown, status?: number) => ({value, status});
    const offset = number(query.get("offset"), 0), limit = Math.min(Math.max(number(query.get("limit"), 20), 1), 500);
    const principles = /^\/settings\/(router|execution)-principles$/.exec(path);
    if (principles && (get || method === "PUT")) {
      const role = principles[1] as "router" | "execution";
      try {
        return ok(get ? await knowledge.operatorPrinciples.read(role)
          : await knowledge.operatorPrinciples.save(role, await body()));
      } catch (error) {
        if (error instanceof OperatorPrinciplesError) return webError(error.status, error.code);
        throw error;
      }
    }
    if (get && path === "/settings") {
      const model = options.model || options.env?.CC_BOT_MODEL || "";
      return ok({ appearance: await appearance.get(), version: revisionOf(model), model: { provider: "claude", model, api: "sdk", baseURL: "" },
        roleModels: { catalog: [], roles: [] }, secrets: {
          model: { configured: !!(options.env?.ANTHROPIC_API_KEY || options.env?.ANTHROPIC_AUTH_TOKEN), writable: false, source: "environment" },
          github: { configured: false, writable: false, source: "not-configured" }
        }, restartRequired: false, githubScope: "" });
    }
    if (path === "/settings/appearance" && method === "PUT") return ok(await appearance.save(await body()));
    if (get && path === "/overview") {
      const tasks = ledger.tasks();
      return ok({ tasks: page(tasks.map(projectTask), 0, 10), running: page(tasks.filter(t => t.phase === "running" && !t.interruption && !t.followUp).map(projectTask), 0, 30),
        interrupted: page(tasks.filter(x => x.interruption).map(projectTask), 0, 30), channels: await listChannels(),
        conversations: await listRooms(), timestamp: new Date().toISOString() });
    }
    if (get && path === "/tasks") {
      const state = query.get("state");
      return ok(page(ledger.tasks().filter(t => !state || (state === "not-running" ? t.phase === "queued" : taskFilter(t) === state)).map(projectTask), offset, limit));
    }
    const taskRow = /^\/tasks\/([^/]+)(?:\/(session|context-window|learning|dialogue|executions))?$/.exec(path);
    if (get && taskRow) {
      const task = taskAt(taskRow[1]!);
      switch (taskRow[2]) {
        case undefined: return ok(projectTask(task));
        case "context-window": return ok(contexts("work", task));
        case "learning": return ok({ status: "unavailable", reason: "CC_SDK_LEARNING_PROVENANCE_UNAVAILABLE", reviews: null, changes: null });
        case "session": return ok(session(task));
      }
    }
    if (get && path === "/router/context-window") return ok(contexts("router"));
    if (get && path === "/router/session") return ok(session());
    if (get && path === "/router/inbox-summary") {
      const { items, counts, total } = channels.store.consoleInbox(offset, limit, query.get("status"));
      return ok({ counts, total, nextOffset: offset + limit < total ? offset + limit : null,
        items: items.map(x => ({ id: String(x.sequence), title: x.message.text.slice(0, 200), kind: "message",
          status: x.handedOffAt ? "processing" : "waiting", createdAt: new Date(x.receivedAt).toISOString() })) });
    }
    if (get && path === "/schedules") {
      const state = query.get("state");
      const rows = ledger.schedules().filter(x => !state || (x.enabled && !x.acknowledgedAt ? "active" : "inactive") === state)
        .map(x => ({ id: x.id, title: x.instruction, state: x.enabled && !x.acknowledgedAt ? "active" : "inactive",
          kind: "once", scheduledAt: x.checkAt, scheduleSummary: "单次" }));
      return ok(page(rows, Math.min(offset, Math.floor(Math.max(rows.length - 1, 0) / limit) * limit), limit));
    }
    if (get && path === "/channels") return ok({ items: await listChannels() });
    if (get && path === "/conversations") return ok({ items: await listRooms() });
    const conversation = /^\/conversations\/([^/]+)\/(messages|name|tasks)(?:\/([^/]+))?$/.exec(path);
    if (conversation) {
      const id = decodeURIComponent(conversation[1]!);
      const room = decodeRoom(id);
      if (!room || !knownChannels.includes(room[0]) || !(room[0] === webChannel && room[1] === webRoom ||
        channels.store.conversationSummaries().some(x => x.channel === room[0] && x.conversationId === room[1])))
        return webError(404, "CONVERSATION_NOT_FOUND");
      const [channel, conversationId] = room;
      if (get && conversation[2] === "messages") {
        const index = number(query.get("messageOffset"), 0);
        const result = channels.store.conversationMessages(channel, conversationId, index, limit);
        const revision = String(result.revision);
        const ask = query.get("messageRevision");
        if (ask !== null && ask !== revision) return webError(409, "SESSION_PAGE_STALE");
        return ok({ items: result.items.map(writtenBody).reverse(), pages: {
          messages: { total: result.total, nextOffset: index + limit < result.total ? index + limit : null, revision },
          outbox: { total: 0, nextOffset: null }
        } });
      }
      if (get && conversation[2] === "tasks") {
        const tasks = ledger.tasksInScope({channel, conversationId});
        if (!conversation[3]) return ok(page(tasks.map(projectTask), offset, limit));
        const task = tasks.find(x => x.id === decodeURIComponent(conversation[3]!));
        return task ? ok(projectTask(task)) : webError(404, "TASK_NOT_FOUND");
      }
      if (method === "PATCH" && conversation[2] === "name") {
        const next = await body();
        const action = renamePending.then(async () => {
          const prior = await names();
          if ((prior[id] ?? null) !== next.expectedName) return webError(409, "SETTINGS_VERSION_CONFLICT");
          if (typeof next.name !== "string" || next.name.length > 80) return webError(400, "SETTINGS_INPUT_INVALID");
          if (next.name.trim()) prior[id] = next.name.trim();
          else delete prior[id];
          await writeFile(namesFile, JSON.stringify(prior), { mode: 0o600 });
          return ok({ id, name: prior[id] || conversationId });
        });
        renamePending = action.catch(() => {});
        return action;
      }
    }
    if (get && path === "/chat-current") return ok({ conversationId: webRoom, groupId: webKey, channelId: webChannel, customName: (await names())[webKey] ?? null });
    if (get && (path === "/chat" || path === "/recent-conversations")) {
      const rooms = path === "/recent-conversations" ? (await listRooms()).map(x => ({
        id: x.id, title: x.name, updatedAt: x.updatedAt, kind: "channel"
      })) : [];
      const web = channels.store.conversationSummaries().find(x => x.channel === webChannel && x.conversationId === webRoom);
      if (web) rooms.push({ id: webRoom, title: (await names())[webKey] || "Web", updatedAt: new Date(web.updatedAt).toISOString(), kind: "web" });
      return ok(page(rooms.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)), offset, limit));
    }
    if (get && path === "/chat/" + webRoom) {
      const { items, total } = channels.store.conversationMessages(webChannel, webRoom, 0, 500);
      const taskSummaries = ledger.tasksInScope({ channel: webChannel, conversationId: webRoom }).map(projectTask);
      return ok({ conversationId: webRoom, messages: items.map(writtenBody).reverse(),
        status: items.some(x => !x.message.own && !x.disposition && !x.handedOffAt) ? "pending" : "ready",
        truncated: total > items.length, taskIds: taskSummaries.map(x => x.taskId), taskSummaries, taskHistoryStatus: "ready" });
    }
    const receipt = /^\/requests\/([^/]+)$/.exec(path);
    if (get && receipt) {
      const record = channels.store.message(webChannel, webRoom, decodeURIComponent(receipt[1]!));
      return record ? ok({ conversationId: webRoom, status: "accepted" }) : webError(404, "REQUEST_NOT_FOUND");
    }
    if (method === "POST" && path === "/chat") {
      const input = await body();
      if (input.conversationId !== webRoom) return webError(400, "WEB_CHAT_SINGLETON");
      if (input.attachments !== undefined) return webError(400, "CHAT_ATTACHMENTS_UNAVAILABLE");
      if (typeof input.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(input.requestId) ||
          typeof input.text !== "string" || !input.text.trim() || Buffer.byteLength(input.text) > 64 * 1024)
        return webError(400, "INVALID_REQUEST");
      const stored = channels.store.message(webChannel, webRoom, input.requestId);
      if (stored && stored.message.text !== input.text) return webError(409, "ROUTER_OPERATOR_REQUEST_CONFLICT");
      channels.receive({ channel: webChannel, conversationId: webRoom, messageId: input.requestId, senderId: "console-operator",
        senderName: operator, text: input.text, occurredAt: Date.now(), revision: "original", kind: "message", origin: "live" });
      return ok({ conversationId: webRoom, accepted: true, status: "accepted" }, 202);
    }
    if (get && (path === "/evolution" || path.startsWith("/evolution/items/"))) {
      const files = await inventory(knowledge.memoryEntriesDir, knowledge.skillsDir);
      if (path !== "/evolution") {
        const row = files.find(x => x.data.id === path.split("/").at(-1));
        if (!row) return webError(404, "EVOLUTION_CONTENT_UNAVAILABLE");
        if (row.data.revision !== query.get("revision")) return webError(409, "SESSION_PAGE_STALE");
        return ok({ ...row.data, current: { text: row.text, updatedAt: row.data.updatedAt, revision: row.data.revision }, previous: null,
          comparison: { status: "no_previous", reason: "not_recorded", added: 0, removed: 0, lines: [] }, redacted: false });
      }
      const kind = query.get("kind");
      const search = (query.get("q") ?? "").toLowerCase();
      const rows = files.map(x => x.data).filter(x => (kind !== "memory" && kind !== "skill" || x.kind === kind)
        && (!search || (x.name + " " + (x.summary ?? "")).toLowerCase().includes(search)));
      const memories = files.filter(x => x.data.kind === "memory").length;
      const skills = files.length - memories;
      return ok({ ...page(rows, offset, limit), limit, status: "ready", coverage: "bot-shared-current-state",
        memory: { acceptedCount: memories, candidateCount: 0, readCount: null, searchCount: null, lastUsedAt: null, trackingSince: null },
        skills: { activeCount: skills, candidateCount: 0, loadCount: null, lastUsedAt: null, trackingSince: null,
          coverage: "bot-installed-and-learned", totalCount: skills, installedCount: skills, inventoryComplete: true } });
    }
    function session(task?: Task) {
      const scope = task ? "work" : "router";
      const rows = history.page(query.get("before") ?? undefined).events.filter(x => x.role === scope && (!task || task.id === x.taskId));
      const active = app.snapshot().roles?.some(x => x.role === scope && x.status === "running") ?? false;
      return { items: [...rows].reverse().map(projectEvent), total: rows.length, before: undefined, status: "ready", scope: "cc-sdk-observations",
        sessionId: task?.sessions.work ?? null, live: { active, items: [] } };
    }
    return undefined;
  };
  return { api: webapi, appearance: appearance.get, operatorName: operator };
}
