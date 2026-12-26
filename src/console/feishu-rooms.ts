import type { FeishuChannel } from "../channels/feishu.ts";
import { validRoom, type FeishuRoom } from "../channels/feishu-subscriptions.ts";
import { revisionOf, webError, type WebRequest } from "./web.ts";

const version = (room: FeishuRoom) => revisionOf(JSON.stringify(room));
const detail = (room: FeishuRoom) => ({...room, version: version(room), writesEditable: true});
const lookupFailed = () => webError(400, "FEISHU_CHAT_LOOKUP_FAILED");

export async function configureFeishu(request: WebRequest, adapter: FeishuChannel | undefined,
  reserved: string[]) {
  if (!adapter?.rooms) return webError(409, "FEISHU_UNAVAILABLE");
  const config = adapter.rooms;
  const id = request.path.split("/")[3];
  if (id === "groups" && request.method === "POST") {
    const {query} = await request.body();
    if (typeof query !== "string" || !query.trim() || query.length > 128) return webError(400, "FEISHU_INVALID");
    const results = await adapter.searchGroups(query.trim()).catch(lookupFailed);
    return {value:{items:results.map(group => ({...group, bound:adapter.subscribed(group.id)}))}};
  }
  const current = () => config.rows().find(row => row.channelId === id);
  if (id && request.method === "GET") return {value: detail(current() ?? webError(404, "FEISHU_NOT_FOUND"))};
  const create = !id && request.method === "POST";
  if (!create && !(id && request.method === "PATCH")) return webError(400, "INVALID_REQUEST");
  const input = await request.body();
  const { target, targetKind, conversationType, writesAuthorized = false, name = "" } = input;
  if (typeof name !== "string" || typeof writesAuthorized !== "boolean" || typeof target !== "string" ||
      !target.trim() || target.length > 512 || (targetKind !== "id" && targetKind !== "name") ||
      (conversationType !== "chat-room" && conversationType !== "chat")) return webError(400, "FEISHU_INVALID");
  let row: FeishuRoom;
  if (create) {
    if (writesAuthorized) return webError(400, "FEISHU_INVALID");
    let conversationId = target.trim();
    if (targetKind === "name") {
      if (conversationType !== "chat-room") return webError(400, "FEISHU_INVALID");
      const matches = (await adapter.searchGroups(conversationId).catch(lookupFailed)).filter(g => g.name === conversationId);
      if (matches.length !== 1) return webError(400, "FEISHU_NAME_AMBIGUOUS");
      conversationId = matches[0]!.id;
    }
    if (!/^oc_[\w-]+$/.test(conversationId)) return webError(400, "FEISHU_CHAT_ID_INVALID");
    const channelId = input.channelId ?? "feishu-" + conversationId;
    if (typeof channelId !== "string") return webError(400, "FEISHU_INVALID");
    row = {channelId, conversationId, target:target.trim(), targetKind, conversationType, name:name.trim(), writesAuthorized:false};
    if (!validRoom(row)) return webError(400, "FEISHU_INVALID");
    const actual = await adapter.chatType(conversationId).catch(lookupFailed);
    if (!actual || actual !== conversationType) return webError(400, "FEISHU_TYPE_MISMATCH");
    if (adapter.subscribed(conversationId)) return webError(409, "FEISHU_TARGET_EXISTS");
    if (reserved.includes(channelId) || config.rows().some(r => r.channelId === channelId))
      return webError(409, "FEISHU_EXISTS");
  } else {
    const prior = current() ?? webError(404, "FEISHU_NOT_FOUND");
    if (input.expectedVersion !== version(prior)) return webError(409, "FEISHU_VERSION_CONFLICT");
    if (target !== prior.target || targetKind !== prior.targetKind || conversationType !== prior.conversationType)
      return webError(400, "FEISHU_INVALID");
    row = {...prior, name:name.trim(), writesAuthorized};
    if (!validRoom(row)) return webError(400, "FEISHU_INVALID");
  }
  const savedVersion = version(row);
  const changed = create || savedVersion !== input.expectedVersion;
  if (changed) config.save(row);
  return {status:create ? 201 : 200, value:{ok:true, changed, liveApplied:true, restartRequired:false, detail:detail(row),
    channel:{channelId:row.channelId, type:"feishu", enabled:true, savedVersion, runningVersion:savedVersion,
      liveApplied:true, restartRequired:false}}};
}
