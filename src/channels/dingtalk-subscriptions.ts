import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DingTalkConfigError, type DingTalkChannel, type DingTalkSubscription, type ScopedDingTalkSubscription } from "./dingtalk.ts";

type Selection = {
  channelId: string;
  conversationType: "chat" | "chat-room";
  targetKind: "id" | "name";
  target: string;
  name?: string;
  writesAuthorized: false;
};

type Saved = Selection & {
  account: string;
  subscription: ScopedDingTalkSubscription;
  resolvedName?: string;
  savedAt: string;
};

const idPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const valid = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function request(input: Record<string, unknown>): Selection {
  const {channelId, conversationType, targetKind, target, name, writesAuthorized} = input;
  if (typeof channelId !== "string" || !idPattern.test(channelId) || ["web","dingtalk","feishu"].includes(channelId.toLowerCase()) ||
      (conversationType !== "chat" && conversationType !== "chat-room") || (targetKind !== "id" && targetKind !== "name") ||
      typeof target !== "string" || !target.trim() || target.trim().length > 512 || target.includes("\0") ||
      (name !== undefined && (typeof name !== "string" || name.trim().length > 80 || name.includes("\0"))) ||
      (writesAuthorized !== undefined && typeof writesAuthorized !== "boolean"))
    throw new DingTalkConfigError(400, "DINGTALK_CHANNEL_REQUEST_INVALID");
  if (writesAuthorized) throw new DingTalkConfigError(400, "DINGTALK_CHANNEL_RECEIVE_ONLY");
  return { channelId, conversationType, targetKind, target: target.trim(), name: (name as string | undefined)?.trim() || undefined, writesAuthorized: false };
}

function readRow(value: unknown): Saved {
  if (!valid(value) || typeof value.account !== "string" || typeof value.savedAt !== "string" ||
    !Number.isFinite(Date.parse(value.savedAt)) || !valid(value.subscription)) throw Error("Invalid saved DingTalk subscription");
  const s = value.subscription;
  if ((s.kind !== "direct" && s.kind !== "group") || typeof s.conversationId !== "string" || !s.conversationId ||
      (s.kind === "direct" && (typeof s.peerId !== "string" || !s.peerId)))
    throw Error("Invalid saved DingTalk subscription");
  const selected = request(value);
  if ((selected.conversationType === "chat") !== (s.kind === "direct")) throw Error("Invalid saved DingTalk subscription");
  return { ...selected, account: value.account, savedAt: value.savedAt, subscription: s as ScopedDingTalkSubscription,
    resolvedName: typeof value.resolvedName === "string" ? value.resolvedName : undefined };
}

export type DingTalkSubscriptionConfig = Awaited<ReturnType<typeof openDingTalkSubscriptions>>;

export async function openDingTalkSubscriptions(directory: string, account: string, adapter: Pick<DingTalkChannel,"resolveSubscription"|"registerReceiveOnly">,
  existing: readonly DingTalkSubscription[]) {
  await mkdir(directory, {recursive: true});
  const path = join(directory, "dingtalk-web-subscriptions.json");
  const existingRooms = new Set(existing.flatMap(row => "conversationId" in row ? [row.conversationId] : []));
  const isOverlapping = (row: ScopedDingTalkSubscription) => existingRooms.has(row.conversationId) ||
    existing.some(other => (other.kind === "all-group" && row.kind === "group") || (other.kind === "all-direct" && row.kind === "direct"));
  const current = (row: Saved) => row.account === account && !isOverlapping(row.subscription);
  let stored: Saved[];
  try {
    const contents: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(contents)) throw Error("Invalid saved DingTalk subscriptions");
    stored = contents.map(readRow);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    stored = [];
  }
  const active = new Set<string>();
  let listener: ((row: Saved) => void) | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  // Enforce receive-only before the app or the Web console can process messages.
  for (const row of stored.filter(current)) adapter.registerReceiveOnly(row.subscription);
  const start = (row: Saved) => {
    if (listener && !active.has(row.channelId)) {
      listener(row);
      active.add(row.channelId);
    }
  };
  return {
    rows: () => stored.filter(current),
    isLive: (row: Saved) => active.has(row.channelId),
    start(listen: (row: Saved) => void) {
      if (listener) return;
      listener = listen;
      for (const row of stored.filter(current)) start(row);
    },
    add(input: Record<string, unknown>, signal?: AbortSignal) {
      const action = queue.then(async () => {
        const selection = request(input);
        const prior = stored.find(row => row.channelId === selection.channelId);
        if (prior) {
          if (!current(prior) || JSON.stringify(selection) !== JSON.stringify(request(prior)))
            throw new DingTalkConfigError(409, "DINGTALK_CHANNEL_EXISTS");
          start(prior);
          return { row: prior, changed: false, liveApplied: active.has(prior.channelId) };
        }
        const {subscription, name: resolvedName} = await adapter.resolveSubscription(selection.conversationType, selection.targetKind, selection.target, signal);
        if (isOverlapping(subscription) || stored.some(row => row.account === account && row.subscription.conversationId === subscription.conversationId))
          throw new DingTalkConfigError(409, "DINGTALK_TARGET_ALREADY_SUBSCRIBED");
        const row = { ...selection, subscription, account, resolvedName, savedAt: new Date().toISOString() };
        // Atomic one-file update; a resolver or disk failure never changes the running set.
        const temp = path + "." + randomUUID() + ".tmp";
        const next = [...stored, row];
        try {
          await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
          await rename(temp, path);
        } catch {
          throw new DingTalkConfigError(503, "DINGTALK_CHANNEL_STORE_UNAVAILABLE");
        } finally { await unlink(temp).catch(() => {}); }
        adapter.registerReceiveOnly(subscription);
        stored = next;
        start(row);
        return { row, changed: true, liveApplied: active.has(row.channelId) };
      });
      queue = action.catch(() => {});
      return action;
    }
  };
}
