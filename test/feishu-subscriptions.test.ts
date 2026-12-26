import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChannelGateway, ChannelStore, FeishuChannel } from "../src/channels/index.ts";
import { feishuRooms } from "../src/channels/feishu-subscriptions.ts";
import { createWebAPI } from "../src/console/web-api.ts";

const input = {channelId:"team", targetKind:"id", target:"oc_group", conversationType:"chat-room", name:"Team"};
async function fixture(t: TestContext, deployedRooms: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-config-"));
  const store = new ChannelStore(":memory:");
  t.after(async () => { store.close(); await rm(dir, {recursive:true, force:true}); });
  const writes: string[] = [];
  const provider = {lookup:undefined as (() => Promise<void>) | undefined, pages: [] as unknown[], receiptChat: undefined as string | undefined, quoted: [] as unknown[]};
  const adapter = new FeishuChannel({appId:"fixture", appSecret:"unused", deployedRooms, rooms:feishuRooms(dir, "fixture"),
    fetch: async url => {
      const path = new URL(String(url)).pathname;
      if (path.includes("/auth/")) return Response.json({code:0, tenant_access_token:"test", expire:3600});
      if (path.endsWith("/chats/search")) {
        const params = new URL(String(url)).searchParams;
        assert.ok(params.get("query"));
        if (params.has("page_token")) {
          assert.equal(params.get("page_token"),"next");
          return Response.json({code:0,data:{items:[{name:"Other",chat_id:"oc_a"},{name:"Other",chat_id:"oc_b"}]}});
        }
        return Response.json({code:0,data:{items:[
          {name:"Team",chat_id:"oc_group"}, {name:"Other",chat_id:"oc_a"}, {name:"Alice",chat_id:"oc_dm",chat_mode:"p2p"}
        ],has_more:true,page_token:"next"}});
      }
      if (path.includes("/chats/")) {
        await provider.lookup?.();
        return Response.json({code:0, data:{name:"Verified name",chat_mode:path.endsWith("oc_dm")?"p2p":"group"}});
      }
      if (path.endsWith("/messages") && new URL(String(url)).searchParams.has("container_id"))
        return Response.json({code:0, data:provider.pages.shift()});
      if (path.endsWith("/messages/quote")) return Response.json({code:0,data:{items:provider.quoted}});
      writes.push(path);
      return Response.json({code:0, data:{message_id:"out",chat_id:provider.receiptChat}});
    }});
  const adapters = [adapter], channels = new ChannelGateway({store, adapters});
  let fallback: string | undefined;
  const app = {
    setAssistanceFallbackChannel: (_:string, id:string) => { fallback = id; return true; },
    assistanceFallbackSettings: () => ({channels:["feishu"],channelId:fallback ? "feishu" : null,conversationId:fallback})
  };
  const {api} = createWebAPI({app,dataDir:dir, workspace:dir, adapters, channels, knowledge:{skillsDir:dir}, options:{env:{CC_FEISHU_RECOVERY_ROOMS:deployedRooms.join(",")}}} as unknown as Parameters<typeof createWebAPI>[0]);
  const request = async (method:string, path:string, body:Record<string, unknown> = {}) => (await api({
    method, path, body:async()=>body, query:new URLSearchParams(), base:"http://localhost", sessionId:"test"
  }))?.value;
  return {request, adapter, channels, writes, dir, provider};
}

test("Feishu console binds a verified chat, persists consent and rejects stale or changed targets", async t => {
  const {request,adapter,channels,writes,dir} = await fixture(t);
  const path = "/channels/feishu/team";
  await assert.rejects(request("POST","/channels/feishu",{...input,writesAuthorized:true}), /FEISHU_INVALID/);
  await request("POST","/channels/feishu",input);
  const intent = {id:"item",channel:"feishu",conversationId:"oc_group",text:"hello"};
  assert.equal(channels.allowsOutboundConversation("feishu","oc_group"),false);
  assert.equal(channels.allowsOutboundConversation("feishu","oc_other"),false);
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
  await assert.rejects(add({target:"Team",channelId:"another"}),/FEISHU_TARGET_EXISTS/);
  await writeFile(join(dir,"console-conversation-names.json"),JSON.stringify({[JSON.stringify(["feishu","oc_dm"])]:"Alice"}));
  await assert.rejects(add({channelId:"direct",conversationType:"chat",target:"Alice"}),/FEISHU_INVALID/);
  await add({channelId:"direct",conversationType:"chat",targetKind:"id",target:"oc_dm"});
  assert.equal(channels.conversationType("feishu","oc_dm"),"chat");
  assert.equal(channels.conversationType("feishu","oc_group"),"chat-room");
});

test("Feishu discovery preserves history, only routes new events after binding, and lists one card per chat", async t => {
  const {request,channels,adapter} = await fixture(t);
  const event = (chat_id:string,message_id:string,chat_type:string) => adapter.handleEvent({event_type:"im.message.receive_v1"}, {
    message:{chat_id,message_id,chat_type,content:JSON.stringify({text:message_id})},
    sender:{sender_id:{open_id:"ou_person"}}
  }, m => { channels.receive(m); });
  const cards = async () => (await request("GET","/channels") as {items:{channelId:string,destinationId:string}[]}).items;
  const rooms = async () => (await request("GET","/conversations") as {items:{id:string,channelId:string,type:string,pendingSubscription?:boolean}[]}).items;
  await event("oc_group","first","group");
  await event("oc_dm","second","p2p");
  await event("oc_group","first","group");
  assert.equal(channels.store.pendingCount(),0);
  assert.deepEqual(await cards(),[]);
  const pending = await rooms();
  assert.equal(pending.length,2);
  assert.ok(pending.every(r => r.pendingSubscription));
  const group = pending.find(r => r.type === "chat-room")!;
  assert.ok(group);
  assert.equal(channels.store.ownMessage({channel:"feishu",conversationId:"oc_group",messageId:"first"}),false);
  await request("POST","/channels/feishu",{...input,channelId:undefined,name:"测试群"});
  assert.deepEqual((await cards()).map(c=>[c.channelId,c.destinationId]),[["feishu-oc_group",group.id]]);
  assert.equal((await rooms()).filter(r=>r.pendingSubscription).length,1);
  await event("oc_group","first","group");
  await event("oc_dm","third","p2p");
  assert.equal(channels.store.pendingCount(),0);
  await event("oc_group","fourth","group");
  assert.equal(channels.store.pendingCount(),1);
  await request("POST","/channels/feishu",{targetKind:"id",target:"oc_dm",conversationType:"chat"});
  assert.deepEqual((await cards()).map(c=>[c.channelId,c.destinationId]),(await rooms()).map(r=>[r.channelId,r.id]));
  assert.equal((await cards()).length,2);
  assert.ok((await rooms()).every(r=>!r.pendingSubscription));
  const messages = await request("GET","/conversations/"+encodeURIComponent(group.id)+"/messages");
  assert.match(JSON.stringify(messages),/first/);
  assert.match(JSON.stringify(messages),/fourth/);
  assert.doesNotMatch(JSON.stringify(messages),/second|third/);
  const search = await request("POST","/channels/feishu/groups",{query:"Team"});
  assert.deepEqual(search,{items:[{name:"Team",id:"oc_group",bound:true},{name:"Other",id:"oc_a",bound:false},{name:"Other",id:"oc_b",bound:false}]});
});

test("deployed Feishu rooms stay independent and cannot be registered twice", async t => {
  const {request,channels,adapter} = await fixture(t,["oc_group","oc_group"]);
  const cards = await request("GET","/channels") as {items:{channelId:string,editable:boolean}[]};
  assert.deepEqual(cards.items.map(c=>[c.channelId,c.editable]),[["feishu-oc_group",false]]);
  assert.equal(adapter.allowsOutboundConversation("oc_group"),true);
  await assert.rejects(request("POST","/channels/feishu",input),/FEISHU_TARGET_EXISTS/);
  await assert.rejects(request("POST","/channels/feishu",{...input,target:"ou_person"}),/FEISHU_CHAT_ID_INVALID/);
  await adapter.handleEvent({event_type:"im.message.receive_v1"}, {
    message:{chat_id:"oc_group",message_id:"deployed",chat_type:"group",content:'{"text":"hello"}'}
  }, m=>{channels.receive(m);});
  assert.equal(channels.store.pendingCount(),1);
});

test("Feishu enrollment is idempotent and preserves the original cutoff and authorization", async t => {
  const {request,adapter,dir} = await fixture(t);
  await request("POST","/channels/feishu",input);
  const path = "/channels/feishu/team";
  const before = await request("GET",path) as {version:string,subscribedAt:number};
  assert.ok(Number.isSafeInteger(before.subscribedAt));
  const retry = await request("POST","/channels/feishu",input) as {changed:boolean};
  assert.equal(retry.changed,false);
  await request("PATCH",path,{...input,expectedVersion:before.version,writesAuthorized:true});
  await assert.rejects(request("POST","/channels/feishu",{...input,name:"Other"}),/FEISHU_TARGET_EXISTS/);
  assert.equal(adapter.allowsOutboundConversation("oc_group"),true);
  const duplicate = await request("POST","/channels/feishu",input) as {changed:boolean,detail:{writesAuthorized:boolean}};
  assert.equal(duplicate.changed,false);
  assert.equal(duplicate.detail.writesAuthorized,true);
  assert.equal(feishuRooms(dir,"fixture").rows()[0]?.subscribedAt,before.subscribedAt);
});

test("Feishu delayed events are archived and recovery never dispatches pre-enrollment history", async t => {
  const {request,adapter,channels,provider} = await fixture(t);
  channels.store.pauseIntake("feishu");
  await new Promise(resolve=>setTimeout(resolve,5));
  await request("POST","/channels/feishu",input);
  const at = adapter.rooms!.rows()[0]!.subscribedAt!;
  const message = (message_id:string, create_time:number) => ({chat_id:"oc_group",message_id,
    create_time:String(create_time),chat_type:"group",content:'{"text":"fixture"}'});
  await adapter.handleEvent({event_type:"im.message.receive_v1"},{message:message("late",at-1)},m=>{channels.receive(m);});
  assert.ok(channels.store.message("feishu","oc_group","late",true));
  assert.equal(channels.store.pendingCount(),0);
  provider.pages.push({items:[message("older",at-1),message("new",at)]});
  await channels.resumeIntake("feishu",["oc_group"],at+100);
  assert.deepEqual(channels.nextBatch(10).map(row=>row.message.messageId),["new"]);
});

test("Feishu malformed pages and cursor cycles never acknowledge partial history", async t => {
  const {channels,provider} = await fixture(t,["oc_group"]);
  const start = Date.now()-1000;
  const page = (page_token:string) => ({items:[],has_more:true,page_token});
  const valid = {chat_id:"oc_group",message_id:"ok",create_time:String(start+1)};
  for (const pages of [[{items:{}}],[{items:[valid,{}]}],[{items:[valid],has_more:"true"}],
    [{items:[valid],has_more:true,page_token:"a"},page("b"),page("a"),{items:[]}]]) {
    provider.pages = pages;
    await assert.rejects(channels.catchUp("feishu","oc_group",start,start+500));
    assert.equal(channels.store.recoveredThrough("feishu","oc_group"),undefined);
    assert.equal(channels.store.pendingCount(),0);
  }
});

test("Feishu receipt for a different room stays unknown and never replays", async t => {
  const {channels,provider,writes} = await fixture(t,["oc_group"]);
  provider.receiptChat = "oc_other";
  const intent = {id:"one",channel:"feishu",conversationId:"oc_group",text:"sample"};
  for (let i=0;i<2;i++) {
    const r = await channels.send(intent);
    assert.equal(r.state,"unknown");
    assert.equal(r.messageId,undefined);
  }
  assert.equal(writes.length,1);
});

test("Feishu old quotes resolve by exact message and chat without creating inbox work", async t => {
  const {channels,provider} = await fixture(t,["oc_group"]);
  const ref = {channel:"feishu",conversationId:"oc_group",messageId:"quote"};
  const row = {message_id:"quote",chat_id:"oc_group",body:{content:'{"text":"original"}'},sender:{sender_type:"user",id:"sender"}};
  provider.quoted = [{...row,chat_id:"oc_other"},{...row,message_id:"different"}];
  assert.equal(await channels.readMessage(ref),undefined);
  provider.quoted = [row];
  assert.equal((await channels.readMessage(ref))?.text,"original");
  assert.deepEqual(channels.store.conversationSummaries(),[]);
});

test("Feishu receive-only fallback is unavailable and a later revocation is visible",async t=>{
  const {request} = await fixture(t);
  const path="/settings/channels/assistance-fallback";
  const choice={channelId:"feishu",destinationId:JSON.stringify(["feishu","oc_group"])};
  await request("POST","/channels/feishu",input);
  await assert.rejects(request("PUT",path,choice),/FEISHU_FALLBACK_RECEIVE_ONLY/);
  for(const writesAuthorized of [true,false]){
    const {version}=await request("GET","/channels/feishu/team") as {version:string};
    await request("PATCH","/channels/feishu/team",{...input,expectedVersion:version,writesAuthorized});
    if(writesAuthorized) await request("PUT",path,choice);
    assert.equal((await request("GET",path) as {writesAuthorized:boolean}).writesAuthorized,writesAuthorized);
  }
  await request("PUT",path,{channelId:null});
  assert.equal((await request("GET",path) as {channelId:null}).channelId,null);
});

test("Feishu ID binding defaults to provider name and never loses order after editing",async t=>{
  const {request} = await fixture(t);
  await request("POST","/channels/feishu",{...input,name:""});
  await request("POST","/channels/feishu",{...input,target:"oc_second",channelId:"two"});
  const cards = async () => (await request("GET","/channels") as {items:{name:string}[]}).items.map(r=>r.name);
  assert.deepEqual(await cards(),["Verified name","Team"]);
  const path="/channels/feishu/team";
  const {version}=await request("GET",path) as {version:string};
  await request("PATCH",path,{...input,expectedVersion:version,name:"Updated"});
  assert.deepEqual(await cards(),["Updated","Team"]);
});

for (const first of ["feishu","other"]) test("Feishu binding respects another provider's concurrent ID claim, started first: "+first,async t=>{
  const {adapter,dir,channels,provider}=await fixture(t);
  const inLookup=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  const rows:{channelId:string}[]=[];
  const wait=async()=>{inLookup.resolve();await finish.promise;};
  if(first==="feishu") provider.lookup=wait;
  const config={rows:()=>rows,async add(){
    if(first==="other") await wait();
    const row={channelId:input.channelId};
    rows.push(row);
    return {row,changed:true,liveApplied:true};
  }};
  const {api}=createWebAPI({dataDir:dir,workspace:dir,channels,adapters:[adapter,{id:"dingtalk"}],
    knowledge:{skillsDir:dir},options:{dingtalkSubscriptions:config}} as unknown as Parameters<typeof createWebAPI>[0]);
  const create=async(name:string)=>api({method:"POST",path:"/channels/"+name,query:new URLSearchParams(),
    base:"http://localhost",sessionId:"test",body:async()=>({...input,target:name==="feishu"?"oc_group":"cidA"})});
  const other=first==="other"?create("dingtalk"):undefined;
  if(other) await inLookup.promise;
  const feishu=create("feishu");
  if(!other) {await inLookup.promise;await create("dingtalk");finish.resolve();}
  try { await assert.rejects(feishu,/FEISHU_EXISTS/); }
  finally {finish.resolve();await other;}
  assert.equal(adapter.rooms!.rows().length,0);
  assert.equal(rows.length,1);
});

test("Feishu deployment channel IDs cannot be taken by another chat",async t=>{
  const {request} = await fixture(t,["oc_deployed"]);
  await assert.rejects(request("POST","/channels/feishu",{...input,channelId:"feishu-oc_deployed"}),/FEISHU_EXISTS/);
});

test("Feishu history cancellation applies to the token request too",async()=>{
  const signal=AbortSignal.abort();
  let messagesRead=0;
  const adapter=new FeishuChannel({appId:"fixture",appSecret:"unused",fetch:async(url,init)=>{
    if(String(url).includes("/auth/")){
      init?.signal?.throwIfAborted();
      return Response.json({code:0,tenant_access_token:"fake"});
    }
    messagesRead++;
    return Response.json({code:0,data:{items:[]}});
  }});
  await assert.rejects(adapter.history("oc_demo",0,1000,signal),{name:"AbortError"});
  assert.equal(messagesRead,0);
});
