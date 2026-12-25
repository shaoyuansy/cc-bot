import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChannelGateway, ChannelStore, FeishuChannel } from "../src/channels/index.ts";
import { feishuRooms } from "../src/channels/feishu-subscriptions.ts";
import { createWebAPI } from "../src/console/web-api.ts";

const input = {channelId:"team", targetKind:"id", target:"oc_group", conversationType:"chat-room", name:"Team"};
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-config-"));
  const store = new ChannelStore(":memory:");
  t.after(async () => { store.close(); await rm(dir, {recursive:true, force:true}); });
  const writes: string[] = [];
  const adapter = new FeishuChannel({appId:"fixture", appSecret:"unused", rooms:feishuRooms(dir, "fixture"),
    fetch: async url => {
      const path = new URL(String(url)).pathname;
      if (path.includes("/auth/")) return Response.json({code:0, tenant_access_token:"test", expire:3600});
      if (path.endsWith("/chats")) return Response.json({code:0,data:{items:[
        {name:"Team",chat_id:"oc_group"}, {name:"Other",chat_id:"oc_a"}, {name:"Other",chat_id:"oc_b"}
      ]}});
      if (path.includes("/chats/")) return Response.json({code:0, data:{chat_mode:path.endsWith("oc_dm")?"p2p":"group"}});
      writes.push(path);
      return Response.json({code:0, data:{message_id:"out"}});
    }});
  const adapters = [adapter], channels = new ChannelGateway({store, adapters});
  const {api} = createWebAPI({dataDir:dir, workspace:dir, adapters, channels, knowledge:{skillsDir:dir}, options:{}} as unknown as Parameters<typeof createWebAPI>[0]);
  const request = async (method:string, path:string, body:Record<string, unknown> = {}) => (await api({
    method, path, body:async()=>body, query:new URLSearchParams(), base:"http://localhost", sessionId:"test"
  }))?.value;
  return {request, adapter, channels, writes, dir};
}

test("Feishu console binds a verified chat, persists consent and rejects stale or changed targets", async t => {
  const {request,adapter,channels,writes,dir} = await fixture(t);
  const path = "/channels/feishu/team";
  await assert.rejects(request("POST","/channels/feishu",{...input,writesAuthorized:true}), /FEISHU_INVALID/);
  await request("POST","/channels/feishu",input);
  const intent = {id:"item",channel:"feishu",conversationId:"oc_group",text:"hello"};
  assert.equal(channels.allowsOutboundConversation("feishu","oc_group"),false);
  assert.equal(channels.allowsOutboundConversation("feishu","oc_other"),true);
  assert.equal((await adapter.send(intent)).state,"failed");
  assert.equal((await adapter.send({...intent,replyTo:"old"})).state,"failed");
  assert.deepEqual(writes,[]);
  const current = await request("GET",path) as {version:string};
  const edit = {...input,expectedVersion:current.version,writesAuthorized:true};
  await assert.rejects(request("PATCH",path,{...edit,target:"oc_new"}), /FEISHU_INVALID/);
  await request("PATCH",path,edit);
  await assert.rejects(request("PATCH",path,edit), /FEISHU_VERSION_CONFLICT/);
  assert.equal(feishuRooms(dir,"fixture").rows()[0].writesAuthorized,true);
  assert.throws(()=>feishuRooms(dir,"another"), /changed application/);
  assert.equal((await adapter.send(intent)).state,"sent");
  const updated = await request("GET",path) as {version:string};
  await request("PATCH",path,{...edit,expectedVersion:updated.version,writesAuthorized:false});
  assert.equal((await adapter.send({...intent,id:"new"})).state,"failed");
  assert.equal(writes.length,1);
  const rooms = await request("GET","/conversations") as {items:{name:string,type:string}[]};
  assert.deepEqual(rooms.items.map(r=>[r.name,r.type]),[["Team","chat-room"]]);
});

test("Feishu name lookup rejects ambiguity, wrong types and duplicate chat bindings", async t => {
  const {request,channels,dir} = await fixture(t);
  const add = (fields:Record<string,unknown>)=>request("POST","/channels/feishu",{...input,targetKind:"name",...fields});
  await assert.rejects(add({target:"Other"}), /FEISHU_NAME_AMBIGUOUS/);
  await assert.rejects(add({targetKind:"id",target:"oc_dm"}), /FEISHU_TYPE_MISMATCH/);
  await add({target:"Team"});
  await assert.rejects(add({target:"Team",channelId:"another"}),/FEISHU_EXISTS/);
  await writeFile(join(dir,"console-conversation-names.json"),JSON.stringify({[JSON.stringify(["feishu","oc_dm"])]:"Alice"}));
  await add({channelId:"direct",conversationType:"chat",target:"Alice"});
  assert.equal(channels.conversationType("feishu","oc_dm"),"chat");
  assert.equal(channels.conversationType("feishu","oc_group"),"chat-room");
});
