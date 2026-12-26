import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import type { Attachment, ChannelAdapter, DeliveryReceipt, InboundMessage, ReceiveResource, SendIntent } from "./types.ts";
import { fields, record, text, timestamp } from "./values.ts";
import type { feishuRooms } from "./feishu-subscriptions.ts";

interface FeishuOptions {
  rooms?: ReturnType<typeof feishuRooms>;
  deployedRooms?: readonly string[];
  id?: string;
  appId: string;
  appSecret: string;
  verificationToken?: string;
  encryptKey?: string;
  botOpenId?: string;
  fetch?: typeof fetch;
  api?: string;
}

class FeishuError extends Error {
  readonly status: number;
  readonly code?: number;

  constructor(status: number, code?: number, detail?: string) {
    super(`Feishu HTTP ${status}${code === undefined ? "" : ` / API ${code}`}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.code = code;
  }
}

function equal(a: string | undefined, b: string): boolean {
  return a !== undefined && Buffer.byteLength(a) === Buffer.byteLength(b)
    && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function providerId(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 48);
}

function escapeMarkup(value: string): string {
  return value.replace(/[&<">]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]!);
}

function contentValue(content: unknown): unknown {
  if (typeof content !== "string") return content;
  try { return JSON.parse(content) as unknown; } catch { return content; }
}

function parseContent(body: unknown): { text: string; attachments: Attachment[] } {
  const attachments = new Map<string, Attachment>();
  const parts: string[] = [];
  function walk(value: unknown): void {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const object = record(value);
    if (!object) { if (typeof value === "string") parts.push(value); return; }
    if (typeof object.text === "string") parts.push(object.text);
    if (typeof object.image_key === "string") attachments.set(object.image_key, { id: object.image_key, kind: "image" });
    if (typeof object.file_key === "string") attachments.set(object.file_key, {
      id: object.file_key, kind: "file", ...(text(object.file_name) ? { name: text(object.file_name) } : {})
    });
    for (const [key, child] of Object.entries(object)) {
      if (key !== "text" && child && typeof child === "object") walk(child);
    }
  }
  walk(contentValue(body));
  return { text: parts.join("\n"), attachments: [...attachments.values()] };
}

// Only descendants of this envelope are evidence. Never dispatch quoted senders or mentions.
function expandForward(root: InboundMessage, items: unknown[], chatId: string): InboundMessage {
  const rows = items.map(fields);
  const parent = rows.find(row => row.message_id === root.messageId && row.chat_id === chatId);
  if (!parent || parent.deleted || parent.msg_type !== "merge_forward") return root;
  const children = new Map<string, typeof rows>();
  for (const row of rows) {
    const upper = text(row.upper_message_id);
    if (!upper || !text(row.message_id)) continue;
    if (!children.has(upper)) children.set(upper, []);
    children.get(upper)!.push(row);
  }
  const visited = new Set([root.messageId]);
  const lines: string[] = [];
  function append(id: string, depth: number) {
    if (depth > 20) return;
    for (const row of children.get(id) ?? []) {
      const child = text(row.message_id)!;
      if (visited.has(child)) continue;
      visited.add(child);
      const body = parseContent(fields(row.body).content);
      const value = row.deleted ? "[已撤回]" : row.msg_type === "merge_forward" ? "[合并转发]" :
        body.text || "[" + (text(row.msg_type) ?? "消息") + "]";
      lines.push("  ".repeat(depth) + JSON.stringify({sender: text(fields(row.sender).id), time: text(row.create_time), text:value}));
      if (!row.deleted && row.msg_type === "merge_forward") append(child, depth + 1);
    }
  }
  append(root.messageId, 0);
  if (!lines.length) return root;
  return {...root, forwardedChatCount: lines.length, text: "[合并转发 · 引用消息 " + lines.length + " 条]\n" + lines.join("\n")};
}

export class FeishuChannel implements ChannelAdapter {
  readonly id: string;
  readonly #options: FeishuOptions;
  readonly #fetch: typeof fetch;
  readonly #api: string;
  #auth?: { token: string; until: number };

  constructor(options: FeishuOptions) {
    this.id = options.id ?? "feishu";
    this.#options = options;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#api = options.api ?? "https://open.feishu.cn/open-apis";
  }

  readonly #peers = new Map<string, string>();
  observePeer(chatId: string, peerId: string) {
    if (!/^oc_[\w-]+$/.test(chatId) || !/^ou_[\w-]+$/.test(peerId) || peerId === this.#options.botOpenId) return;
    const prior = this.#peers.get(chatId);
    this.#peers.set(chatId, prior === undefined || prior === peerId ? peerId : "");
  }

  #chatId(id: string) {
    return this.rooms?.rows().find(row => row.conversationId === id)?.chatId ?? id;
  }

  #localId(chatId: string) {
    return this.rooms?.rows().find(row => row.chatId === chatId)?.conversationId ?? chatId;
  }

  // Learn the remote chat address from the real send result or an authenticated p2p event.
  #bindChat(peerId: string, chatId: string) {
    const rooms = this.rooms;
    if (!rooms) return;
    const room = rooms.rows().find(row => row.conversationId === peerId);
    if (this.#peers.has(chatId) && this.#peers.get(chatId) !== peerId) return;
    if (!room || !/^oc_[\w-]+$/.test(chatId) || this.#options.deployedRooms?.includes(chatId)) return;
    if (room.chatId) return room.chatId === chatId;
    if (rooms.rows().some(row => (row.chatId ?? row.conversationId) === chatId)) return;
    rooms.save({...room, chatId});
    return true;
  }

  peerConversation(peerId: string) {
    const saved = this.rooms?.rows().find(row => row.peerId === peerId);
    if (saved) return saved.conversationId;
    const known = [...this.#peers].filter(([,id]) => id === peerId);
    if (known.length > 1) throw Error("Ambiguous Feishu peer");
    return known[0]?.[0];
  }

  privateRecipient(recipientId: string, _preferredConversationId: string) {
    if (!/^ou_[\w-]+$/.test(recipientId) || recipientId === this.#options.botOpenId) return;
    const matches = this.rooms?.rows().filter(row => row.conversationType === "chat" &&
      (row.peerId ?? this.#peers.get(row.conversationId)) === recipientId);
    if (matches?.length !== 1) return;
    const conversationId = matches[0]!.conversationId;
    if (!this.allowsOutboundConversation(conversationId)) return;
    const observed = this.#peers.get(this.#chatId(conversationId));
    if (observed !== undefined && observed !== recipientId) return;
    return {channel:this.id, conversationId, recipientId};
  }

  async resolveDirectAssistanceRecipient(name: string, signal?: AbortSignal, observedPeerId?: string) {
    if (!this.rooms?.rows().some(room => room.conversationType === "chat" && room.writesAuthorized)) return;
    const matches = await this.searchEmployees(name, signal);
    const exact = matches.filter(person => !observedPeerId || person.id === observedPeerId);
    if (exact.length === 1) return this.privateRecipient(exact[0]!.id, "");
  }

  async searchEmployees(value: string, signal?: AbortSignal) {
    const query = value.normalize("NFKC").trim();
    if (!query || query.length > 128) return [];
    const timeout = AbortSignal.timeout(10000);
    const deadline = signal ? AbortSignal.any([signal,timeout]) : timeout;
    const matches = new Set<string>(), seen = new Set<string>();
    let cursor = "";
    do {
      const page = await this.#json("/directory/v1/employees/search?employee_id_type=open_id", {
        method:"POST", signal:deadline, headers:{"content-type":"application/json"},
        body: JSON.stringify({query, page_request:{page_size:100,page_token:cursor},
          required_fields:["base_info.employee_id","base_info.name.name"]})
      });
      const pagination = fields(page.page_response);
      if (!Array.isArray(page.employees) || typeof pagination.has_more !== "boolean") throw Error("Incomplete Feishu directory");
      for (const employee of page.employees) {
        const info = fields(employee?.base_info), id = text(info.employee_id);
        const name = fields(fields(info.name).name);
        const names = [name.default_value,...Object.values(fields(name.i18n_value))].filter((n):n is string => typeof n === "string" && !!n.trim());
        if (!id || !/^ou_[\w-]+$/.test(id) || !names.length) throw Error("Incomplete Feishu employee");
        if (id !== this.#options.botOpenId && names.some(n => n.normalize("NFKC").trim() === query)) matches.add(id);
      }
      if (!pagination.has_more) break;
      cursor = text(pagination.page_token) ?? "";
      if (!cursor || seen.has(cursor)) throw Error("Invalid Feishu employee pagination");
      seen.add(cursor);
    } while (cursor);
    return [...matches].map(id => ({id,name:query}));
  }

  readonly recoveryFailures = new Set<string>();
  get rooms() { return this.#options.rooms; }
  get roomIds() {
    return [...new Set([...(this.#options.deployedRooms ?? []), ...(this.rooms?.rows().filter(r => r.chatId || r.conversationId.startsWith("oc_")).map(r => r.conversationId) ?? [])])];
  }

  configuredConversationType(id: string) {
    return this.rooms?.rows().find(row => row.conversationId === id)?.conversationType;
  }

  // One application transport delivers events for every chat. Match subscriptions by chat ID only.
  subscribed(id: string, occurredAt?: number) {
    if (!this.rooms || this.#options.deployedRooms?.includes(id)) return true;
    const room = this.rooms.rows().find(r => r.conversationId === id);
    return !!room && (occurredAt === undefined || room.subscribedAt === undefined || occurredAt >= room.subscribedAt);
  }

  allowsOutboundConversation(id: string) {
    const room = this.rooms?.rows().find(row => row.conversationId === id);
    if (id.startsWith("ou_")) {
      if (!room?.writesAuthorized || room.peerId !== id || room.conversationType !== "chat" || id === this.#options.botOpenId) return false;
      if (room.chatId && this.#peers.has(room.chatId) && this.#peers.get(room.chatId) !== id) return false;
      if (this.rooms?.rows().some(r => r !== room && this.#peers.get(r.conversationId) === id)) return false;
    }
    return room?.writesAuthorized ?? this.subscribed(id);
  }

  async chatInfo(id: string) {
    const chat = await this.#json("/im/v1/chats/" + encodeURIComponent(id), {signal: AbortSignal.timeout(10000)});
    if (chat.chat_id !== undefined && chat.chat_id !== id || chat.chat_status && chat.chat_status !== "normal") return;
    const type = chat.chat_mode === "p2p" ? "chat" : chat.chat_mode === "group" || chat.chat_mode === "topic" ? "chat-room" : undefined;
    return { type, name: text(chat.name)?.trim() };
  }

  async searchGroups(name: string) {
    const matches = new Map<string, string>(), seen = new Set<string>();
    const signal = AbortSignal.timeout(12000);
    let cursor = "";
    do {
      const query = new URLSearchParams({query:name, page_size:"50", ...(cursor && {page_token:cursor})});
      const page = await this.#json("/im/v1/chats/search?" + query, {signal});
      if (!Array.isArray(page.items) || (page.has_more !== undefined && typeof page.has_more !== "boolean")) throw Error("Incomplete Feishu chat list");
      for (const item of page.items) {
        if (item.chat_mode === "p2p" || (item.chat_status && item.chat_status !== "normal")) continue;
        if (typeof item.name === "string" && typeof item.chat_id === "string" && /^oc_[\w-]+$/.test(item.chat_id))
          matches.set(item.chat_id, item.name);
      }
      if (!page.has_more) break;
      cursor = text(page.page_token) ?? "";
      if (!cursor || seen.has(cursor)) throw Error("Invalid Feishu pagination");
      seen.add(cursor);
    } while (cursor);
    return [...matches].map(([id, name]) => ({id, name}));
  }

  #normalize(message: unknown, senderValue?: unknown): InboundMessage | undefined {
    const m = fields(message), sender = fields(senderValue ?? m.sender), actor = fields(sender.sender_id);
    const chatId = text(m.chat_id), messageId = text(m.message_id);
    if (!chatId || !messageId) return undefined;
    if (chatId.startsWith("ou_")) return;
    const conversationId = this.#localId(chatId);
    const senderId = text(actor.open_id, actor.user_id, actor.union_id, sender.id, m.sender_id) ?? "";
    if (conversationId !== chatId && (m.chat_type === "group" ||
        m.chat_type === "p2p" && sender.sender_type === "user" && senderId !== conversationId)) return;
    const sentAt = timestamp(m.create_time);
    if (m.deleted === true) return {
      channel: this.id, conversationId, messageId, senderId: "", kind: "recall",
      revision: "recalled", text: "", occurredAt: sentAt
    };
    const body = parseContent(fields(m.body).content ?? m.content);
    const replyTo = text(m.parent_id);
    const mentions = (Array.isArray(m.mentions) ? m.mentions : []).flatMap(tag => {
      const id = fields(fields(tag).id);
      const value = text(id.open_id, id.user_id, id.union_id, fields(tag).id);
      return value ? [value] : [];
    });
    const media = text(m.message_type, m.msg_type);
    if (media === "audio" || media === "media") {
      for (const attachment of body.attachments) {
        if (attachment.kind === "file") attachment.kind = media === "audio" ? "audio" : "video";
      }
    }
    const own = (sender.sender_type === "app" || sender.sender_type === "bot")
      && (senderId === this.#options.appId || senderId === this.#options.botOpenId);
    return {
      channel: this.id, conversationId, messageId, senderId,
      ...(m.chat_type === "group" ? { conversationType: "chat-room" as const }
        : m.chat_type === "p2p" ? { conversationType: "chat" as const } : {}),
      kind: "message", revision: m.updated === true ? String(m.update_time ?? "edited") : "original",
      ...(media === "merge_forward" ? {forwardedChat:true as const, forwardedChatCount:0, text:"[合并转发 · 暂未获取明细]"} : {text:body.text}),
      occurredAt: sentAt, ...(replyTo ? { replyTo } : {}),
      ...(body.attachments.length ? { attachments: body.attachments } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(own ? { own: true } : {})
    };
  }

  // Pass the raw HTTP body so signature verification covers exactly what Feishu sent.
  async webhook(raw: string, headers: Headers, receive: (message: InboundMessage) => void | Promise<void>): Promise<Response> {
    if (!this.#options.verificationToken) return new Response(null, { status: 401 });
    let envelope: Record<string, unknown>;
    try {
      envelope = fields(JSON.parse(raw));
      const encryptionKey = this.#options.encryptKey;
      if (encryptionKey) {
        const encrypted = text(envelope.encrypt);
        if (!encrypted) return new Response(null, { status: 401 });
        const bytes = Buffer.from(encrypted, "base64");
        const key = createHash("sha256").update(encryptionKey).digest();
        const cipher = createDecipheriv("aes-256-cbc", key, bytes.subarray(0, 16));
        envelope = fields(JSON.parse(Buffer.concat([cipher.update(bytes.subarray(16)), cipher.final()]).toString("utf8")));
        if (envelope.type !== "url_verification") {
          const stamp = headers.get("x-lark-request-timestamp"), nonce = headers.get("x-lark-request-nonce");
          const signature = headers.get("x-lark-signature") ?? undefined;
          if (!stamp || !nonce || !equal(signature, createHash("sha256").update(stamp + nonce + encryptionKey + raw).digest("hex"))) {
            return new Response(null, { status: 401 });
          }
        }
      }
    } catch { return new Response(null, { status: 400 }); }

    const header = fields(envelope.header);
    if (!equal(text(header.token, envelope.token), this.#options.verificationToken)) return new Response(null, { status: 401 });
    if (envelope.type === "url_verification") return Response.json({ challenge: envelope.challenge });
    return this.handleEvent(header, fields(envelope.event), receive);
  }

  // Only called after webhook verification or by the authenticated WebSocket dispatcher.
  async handleEvent(header: Record<string, unknown>, event: Record<string, unknown>,
    receive: (message: InboundMessage) => void | Promise<void>): Promise<Response> {
    const type = header.event_type;
    if (type === "im.message.reaction.created_v1" || type === "im.message.reaction.deleted_v1") {
      const messageId = text(event.message_id), revision = text(header.event_id);
      const name = text(fields(event.reaction_type).emoji_type);
      const actor = fields(event.user_id);
      const senderId = event.operator_type === "app" ? text(event.app_id) : text(actor.open_id, actor.user_id, actor.union_id);
      if (!messageId || !revision || !name || !senderId) return new Response(null, { status: 400 });
      const result = await this.#json("/im/v1/messages/" + encodeURIComponent(messageId));
      const hit = (Array.isArray(result.items) ? result.items : []).map(fields).find(item => item.message_id === messageId);
      const conversationId = text(hit?.chat_id);
      if (!conversationId) return new Response(null, { status: 502 });
      await receive({ channel: this.id, conversationId:this.#localId(conversationId), messageId, senderId, kind: "reaction", revision,
        text: "", occurredAt: timestamp(event.action_time, header.create_time), origin: "live",
        reaction: { name, operation: type === "im.message.reaction.created_v1" ? "add" : "remove" },
        ...(event.operator_type === "app" && senderId === this.#options.appId ? { own: true } : {}) });
    } else if (type === "im.message.receive_v1" || type === "im.message.recalled_v1") {
      const message = type === "im.message.receive_v1"
        ? this.#normalize(event.message, event.sender)
        : this.#normalize({ ...event, deleted: true, create_time: event.recall_time });
      if (!message) return new Response(null, { status: 400 });
      if (message.conversationType === "chat" && !message.own && fields(event.sender).sender_type === "user") {
        const chatId = text(fields(event.message).chat_id)!, peerId = text(fields(fields(event.sender).sender_id).open_id);
        if (peerId) {
          this.observePeer(chatId, peerId);
          if (this.#bindChat(peerId,chatId)) message.conversationId = peerId;
        }
      }
      const expanded = message.forwardedChat && this.subscribed(message.conversationId, message.occurredAt)
        ? await this.#expand(message, AbortSignal.timeout(1600)) : message;
      await receive({ ...expanded, origin: "live" });
    }
    return Response.json({});
  }

  async #authToken(signal?: AbortSignal | null): Promise<string> {
    if (this.#auth && this.#auth.until > Date.now()) return this.#auth.token;
    const response = await this.#fetch(this.#api + "/auth/v3/tenant_access_token/internal", {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: this.#options.appId, app_secret: this.#options.appSecret })
    });
    const value = fields(await response.json());
    const token = text(value.tenant_access_token);
    if (!response.ok || value.code !== 0 || !token) throw new FeishuError(response.status, typeof value.code === "number" ? value.code : undefined);
    const expires = typeof value.expire === "number" ? value.expire : 0;
    this.#auth = { token, until: Date.now() + Math.max(0, expires - 60) * 1000 };
    return token;
  }

  async #request(path: string, init?: RequestInit, destination?: string): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${await this.#authToken(init?.signal)}`);
    if (destination && !this.allowsOutboundConversation(destination)) throw new FeishuError(403);
    return this.#fetch(this.#api + path, { ...init, headers });
  }

  async #json(path: string, init?: RequestInit, destination?: string): Promise<Record<string, unknown>> {
    const response = await this.#request(path, init, destination);
    const result = fields(await response.json());
    if (!response.ok || result.code !== 0) throw new FeishuError(response.status,
      typeof result.code === "number" ? result.code : undefined, text(result.msg, result.message));
    return fields(result.data);
  }

  async send({ id, channel, conversationId, text: body, replyTo, file, mentions }: SendIntent): Promise<DeliveryReceipt> {
    const receipt = { id, channel, conversationId };
    if (!this.allowsOutboundConversation(conversationId))
      return { ...receipt, state: "failed", reason: "channel-receive-only" };
    let value: { msg_type: string; content: string };
    let sentText: string | undefined;
    if (file) {
      try {
        const form = new FormData();
        const key = file.kind === "image" ? "image_key" : "file_key";
        const isImage = file.kind === "image";
        const blob = await openAsBlob(file.path);
        form.set(isImage ? "image_type" : "file_type", isImage ? "message" : "stream");
        if (!isImage) form.set("file_name", basename(file.path));
        form.set(isImage ? "image" : "file", blob, basename(file.path));
        const upload = await this.#json(`/im/v1/${isImage ? "images" : "files"}`, { method: "POST", body: form }, conversationId);
        if (!text(upload[key])) return { ...receipt, state: "failed", reason: "Upload did not return a resource key" };
        if (isImage && body) {
          value = { msg_type: "post", content: JSON.stringify({ zh_cn: { content: [
            [{ tag: "text", text: body }], [{ tag: "img", image_key: upload[key] }]
          ] } }) };
          sentText = body;
        } else value = { msg_type: file.kind, content: JSON.stringify({ [key]: upload[key] }) };
      } catch { return { ...receipt, state: "failed", reason: "Attachment upload did not complete" }; }
    } else {
      const tags = this.configuredConversationType(conversationId) === "chat" ? [] : mentions?.map(id => '<at user_id="' + escapeMarkup(id) + '">' + escapeMarkup(id) + '</at>') ?? [];
      value = { msg_type: "text", content: JSON.stringify({ text: [...tags, body].join(" ") }) };
      sentText = body;
    }

    const firstContact = conversationId.startsWith("ou_");
    const sendPath = "/im/v1/messages?receive_id_type=" + (firstContact ? "open_id" : "chat_id");
    const json = (url: string, data: object) => this.#json(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data)
    }, conversationId);
    try {
      let result: Record<string, unknown>;
      try {
        result = replyTo
          ? await json(`/im/v1/messages/${encodeURIComponent(replyTo)}/reply`, { ...value, uuid: providerId(id) })
          : await json(sendPath, { ...value, uuid: providerId(id), receive_id: conversationId });
      } catch (error) {
        // These are the reply endpoint's explicit missing/recalled-message codes, not timeout.
        if (!(error instanceof FeishuError) || !replyTo || ![230011, 231003].includes(error.code ?? -1)) throw error;
        result = await json(sendPath, { ...value, uuid: providerId(id), receive_id: conversationId });
      }
      const messageId = text(result.message_id);
      // A known message without its first chat address can be checked by ID. Never repeat the send.
      if (!messageId) return {...receipt,state:"unknown"};
      if (firstContact && !result.chat_id)
        return {...receipt, state:"pending", providerId:messageId, sentText};
      if (firstContact ? !this.#bindChat(conversationId, text(result.chat_id) ?? "")
        : result.chat_id !== undefined && result.chat_id !== conversationId) return { ...receipt, state: "unknown" };
      return { ...receipt, state: "sent", messageId, sentText };
    } catch (error) {
      if (error instanceof FeishuError && (error.status < 500 && error.status !== 408 && error.status !== 429)) {
        return { ...receipt, state: "failed", reason: error.message };
      }
      return { ...receipt, state: "unknown" };
    }
  }

  async status(receipt: DeliveryReceipt, signal?: AbortSignal): Promise<DeliveryReceipt> {
    const messageId = receipt.messageId ?? receipt.providerId;
    if (!messageId || receipt.channel !== this.id || !this.subscribed(receipt.conversationId) ||
        !["pending","unknown","sent","recall-unknown"].includes(receipt.state)) return receipt;
    const deadline = AbortSignal.timeout(5000);
    const result = await this.#json("/im/v1/messages/" + encodeURIComponent(messageId),
      {signal:signal ? AbortSignal.any([signal,deadline]) : deadline});
    const row = Array.isArray(result.items) && result.items.find(item => item?.message_id === messageId && !item.upper_message_id);
    if (!row || !text(row.chat_id)) throw Error("Unconfirmed Feishu message");
    if (!receipt.messageId && !this.#normalize(row)?.own) return receipt;
    const address = this.#chatId(receipt.conversationId);
    if (address.startsWith("ou_")) {
      if (!/^oc_[\w-]+$/.test(row.chat_id) || receipt.messageId || (await this.chatInfo(row.chat_id))?.type !== "chat" ||
          signal?.aborted || !this.#bindChat(address,row.chat_id)) return receipt;
    } else if (row.chat_id !== address) throw Error("Mismatched Feishu chat");
    if (row.deleted === true) return {...receipt, messageId, state:"recalled"};
    if (receipt.state === "recall-unknown") return receipt;
    return {...receipt, messageId, state:"sent"};
  }

  async readCount(receipt: DeliveryReceipt) {
    if (receipt.state !== "sent" || !receipt.messageId || receipt.channel !== this.id || !this.subscribed(receipt.conversationId)) return;
    const readers = new Set<string>(), seen = new Set<string>();
    const signal = AbortSignal.timeout(6000);
    const query = new URLSearchParams({user_id_type:"open_id",page_size:"100"});
    for (;;) {
      const page = await this.#json("/im/v1/messages/" + encodeURIComponent(receipt.messageId) + "/read_users?" + query, {signal});
      if (!Array.isArray(page.items) || typeof page.has_more !== "boolean") throw Error("Incomplete Feishu read status");
      for (const item of page.items) {
        if (!text(item?.user_id)) throw Error("Invalid Feishu reader");
        readers.add(item.user_id);
      }
      if (!page.has_more) return readers.size;
      const cursor = text(page.page_token);
      if (!cursor || seen.has(cursor)) throw Error("Invalid Feishu read pagination");
      seen.add(cursor);
      query.set("page_token", cursor);
    }
  }

  async recall(receipt: DeliveryReceipt): Promise<DeliveryReceipt> {
    if (!receipt.messageId || !this.allowsOutboundConversation(receipt.conversationId)) return receipt;
    await this.#json(`/im/v1/messages/${encodeURIComponent(receipt.messageId)}`, { method: "DELETE" }, receipt.conversationId);
    return { ...receipt, state: "recalled" };
  }

  async #expand(message: InboundMessage, signal: AbortSignal) {
    try {
      const result = await this.#json("/im/v1/messages/" + encodeURIComponent(message.messageId), {signal});
      if (Array.isArray(result.items)) return expandForward(message, result.items, this.#chatId(message.conversationId));
    } catch { /* Keep the original envelope. Recovery can complete it without replaying it. */ }
    return message;
  }

  async readMessage({conversationId, messageId}: Omit<ReceiveResource, "attachment">, signal?: AbortSignal) {
    if (!this.subscribed(conversationId)) return;
    const timeout = AbortSignal.timeout(5000);
    const result = await this.#json("/im/v1/messages/" + encodeURIComponent(messageId),
      {signal: signal ? AbortSignal.any([signal,timeout]) : timeout});
    if (!Array.isArray(result.items)) return;
    const row = result.items.find(m => m?.message_id === messageId && !m.upper_message_id && m.chat_id === this.#chatId(conversationId));
    const message = this.#normalize(row);
    if (message?.kind === "message") return {
      ...(message.forwardedChat ? expandForward(message, result.items, this.#chatId(conversationId)) : message), origin: "history" as const
    };
  }

  async history(conversationId: string, from: number, to: number, signal?: AbortSignal): Promise<InboundMessage[]> {
    if (!this.subscribed(conversationId) || this.#chatId(conversationId).startsWith("ou_")) return [];
    const output: InboundMessage[] = [];
    const seen = new Set<string>();
    const timeout = AbortSignal.timeout(15000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({
        container_id_type: "chat", container_id: this.#chatId(conversationId), start_time: String(Math.floor(from / 1000)),
        end_time: String(Math.ceil(to / 1000)), sort_type: "ByCreateTimeAsc", page_size: "50"
      });
      if (cursor) params.set("page_token", cursor);
      const result = await this.#json(`/im/v1/messages?${params}`, {signal:deadline});
      if (!Array.isArray(result.items) || (result.has_more !== undefined && typeof result.has_more !== "boolean"))
        throw new Error("Incomplete Feishu history");
      for (const source of result.items) {
        if (source?.upper_message_id) continue;
        const m = this.#normalize(source);
        if (!m || !Number.isSafeInteger(Number(source.create_time)) || Number(source.create_time) <= 0) throw new Error("Invalid Feishu history row");
        if (m.conversationId === conversationId && m.occurredAt >= from && m.occurredAt < to && this.subscribed(conversationId, m.occurredAt))
          output.push({ ...(m.forwardedChat ? await this.#expand(m, deadline) : m), origin: "history" });
        deadline.throwIfAborted();
      }
      if (!result.has_more) break;
      cursor = text(result.page_token);
      if (!cursor || seen.has(cursor)) throw new Error("Feishu history did not advance");
      seen.add(cursor);
    } while (cursor);
    return output;
  }

  async receiveResource({ messageId, attachment }: ReceiveResource): Promise<Uint8Array> {
    const type = attachment.kind === "image" ? "image" : "file";
    const response = await this.#request(`/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(attachment.id)}?type=${type}`);
    if (!response.ok || response.headers.get("content-type")?.includes("application/json")) {
      const result = fields(await response.json().catch(() => undefined));
      throw new FeishuError(response.status, typeof result.code === "number" ? result.code : undefined,
        text(result.msg, result.message));
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}
