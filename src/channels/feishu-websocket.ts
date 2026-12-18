import { EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { FeishuChannel } from "./feishu.ts";
import type { InboundMessage } from "./types.ts";

type Receive = (message: InboundMessage) => void | Promise<void>;

export function feishuDispatcher(adapter: FeishuChannel, receive: Receive) {
  // The SDK flattens the v2 header and event into a single object.
  const dispatch = async (data: Record<string, unknown>) => {
    const result = await adapter.handleEvent(data, data, receive);
    if (!result.ok) throw new Error("Feishu event failed with status " + result.status);
  };
  return new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
    "im.message.receive_v1": dispatch,
    "im.message.recalled_v1": dispatch,
    "im.message.reaction.created_v1": dispatch,
    "im.message.reaction.deleted_v1": dispatch
  });
}

export function listenFeishu(credentials: { appId: string; appSecret: string }, adapter: FeishuChannel,
  receive: Receive, signal: AbortSignal) {
  const ready = () => console.log("Feishu WebSocket connected");
  const client = new WSClient({
    ...credentials, loggerLevel: LoggerLevel.error, onReady: ready, onReconnected: ready,
    onReconnecting: () => console.warn("Feishu WebSocket reconnecting"),
    onError: () => console.error("Feishu WebSocket connection failed")
  });
  signal.addEventListener("abort", () => client.close({ force: true }), { once: true });
  if (!signal.aborted) void client.start({ eventDispatcher: feishuDispatcher(adapter, receive) })
    .catch(() => console.error("Feishu WebSocket startup failed"));
  return () => {
    const { state } = client.getConnectionStatus();
    return { connected: state === "connected", degraded: state === "failed" || state === "reconnecting" };
  };
}
