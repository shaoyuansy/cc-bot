import assert from "node:assert/strict";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {openModelSettings} from "../src/console/model-settings.ts";
import {createWebSettings} from "../src/console/web-settings.ts";

test("model settings persist route credentials and four role assignments; activation is on restart", async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),"cc-model-settings-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const oldKey="fixture-primary-original-key", nextKey="fixture-secondary-current-key";
  const env={ANTHROPIC_BASE_URL:"https://existing.example.test/v1",ANTHROPIC_AUTH_TOKEN:oldKey,CC_BOT_MODEL:"original",CLAUDE_CODE_AUTO_COMPACT_WINDOW:"472000"};
  const store=openModelSettings(dataDir,env);
  const web=createWebSettings({dataDir,env,modelSettings:store});
  const api=async(path:string,input?:Record<string,unknown>)=>(await web.api({path,query:new URLSearchParams(),base:"http://localhost",sessionId:"fixture",method:input?"PUT":"GET",body:async()=>input??{}}))?.value;
  const ver=()=>web.project().modelVersion;
  const startup=web.project();
  assert.equal(startup.model.contextWindow,472000);
  assert.deepEqual(startup.roleModels.roles.map(r=>r.role),["router","control","review","task"]);
  assert.equal(store.forRole("router").env?.ANTHROPIC_AUTH_TOKEN,oldKey);
  await api("/settings/provider",{provider:"fixture-2",api:"anthropic-messages",action:"create",model:"fast",baseURL:"https://secondary.example.test/api",expectedVersion:ver()});
  await api("/settings/model-catalog",{provider:"fixture-2",action:"edit",id:"fast",model:"fast",name:"Fast",reasoningEfforts:{low:null},expectedVersion:ver()});
  await api("/settings/secrets/model",{provider:"fixture-2",action:"replace",value:nextKey,confirm:true,expectedVersion:ver()});
  const previous=ver();
  await api("/settings/role-model",{role:"control",provider:"fixture-2",model:"fast",reasoningEffort:"low",expectedVersion:ver()});
  await assert.rejects(api("/settings/role-model",{role:"review",provider:"fixture-2",model:"fast",expectedVersion:previous}),/SETTINGS_VERSION_CONFLICT/);
  await api("/settings/role-model",{role:"review",provider:"fixture-2",model:"fast",expectedVersion:ver()});
  assert.equal(store.forRole("control").model,"original");
  assert.equal(web.project().roleModels.roles.find(x=>x.role==="control")?.restartRequired,true);
  assert.doesNotMatch(JSON.stringify(await api("/settings/model-catalog")),/fixture-(?:primary|secondary)/);
  const restarted=openModelSettings(dataDir,env);
  assert.equal(restarted.forRole("router").model,"original");
  assert.equal(restarted.forRole("work").model,"original");
  assert.equal(restarted.forRole("control").effort,"low");
  assert.equal(restarted.forRole("control").env?.ANTHROPIC_API_KEY,nextKey);
  assert.equal(restarted.forRole("control").env?.ANTHROPIC_AUTH_TOKEN,undefined);
  assert.equal(restarted.forRole("review").env?.ANTHROPIC_BASE_URL,"https://secondary.example.test/api");
  assert.equal(restarted.project().restartRequired,false);
  assert.doesNotMatch(await readFile(join(dataDir,"credentials.model-settings.json"),"utf8"),new RegExp(oldKey));
  await restarted.saveProvider({provider:"fixture-2",baseURL:"https://different.example.test",expectedVersion:restarted.project().modelVersion});
  assert.equal(openModelSettings(dataDir,env).forRole("control").env?.ANTHROPIC_API_KEY,undefined);
});

test("adds a text and image model with custom effort from both catalog forms", async t => {
  const dataDir=await mkdtemp(join(tmpdir(),"cc-model-add-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const env={CC_BOT_MODEL:"cortex-cowork"};
  const store=openModelSettings(dataDir,env);
  for (const [id,legacy] of [["cortex-cowork-pearl",false],["legacy-pearl",true]] as const) {
    const reasoningEfforts={...(legacy?{off:null}:{}),low:"low",medium:"medium",high:"high"};
    const receipt=await store.saveCatalog({action:"add",provider:"claude",model:id,name:"GPT-6.1 Terra",
      input:["text","image"],reasoningEfforts,expectedVersion:store.catalog().version});
    assert.equal(receipt.changed,true);
    const model=openModelSettings(dataDir,env).catalog().providers[0]?.models.find(m=>m.id===id);
    assert.equal(model?.configuredName,"GPT-6.1 Terra");
    assert.deepEqual(model?.input,["text","image"]);
    assert.deepEqual(model?.reasoningEfforts,["low","medium","high"]);
    assert.deepEqual(model?.configuredReasoningEfforts,reasoningEfforts);
  }
  assert.equal(store.forRole("router").model,"cortex-cowork");
});

test("context window is saved per model and becomes the selected role's effective SDK window on restart", async t => {
  const dataDir=await mkdtemp(join(tmpdir(),"cc-model-context-window-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const env={CC_BOT_MODEL:"default-router",CLAUDE_CODE_AUTO_COMPACT_WINDOW:"472000"};
  const store=openModelSettings(dataDir,env);
  const edit=(fields:Record<string,unknown>)=>store.saveCatalog({provider:"claude",expectedVersion:store.catalog().version,...fields});
  await edit({action:"add",model:"other-model",contextWindow:100000});
  await store.saveRole({role:"control",provider:"claude",model:"other-model",expectedVersion:store.catalog().version});
  await edit({action:"edit",id:"default-router",model:"default-router",contextWindow:272000});
  assert.equal(store.catalog().providers[0]?.models.find(m=>m.id==="default-router")?.configuredContextWindow,272000);
  assert.equal(store.project().model.contextWindow,472000);
  assert.equal(store.project().restartRequired,true);
  await assert.rejects(edit({action:"edit",id:"default-router",model:"default-router",contextWindow:0}),/SETTINGS_INPUT_INVALID/);
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,"472000");
  const reopened=openModelSettings(dataDir,env);
  assert.equal(reopened.project().model.contextWindow,272000);
  assert.equal(reopened.forRole("router").env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,"272000");
  assert.equal(reopened.forRole("control").env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,"100000");
  assert.equal(reopened.project().restartRequired,false);
  await reopened.saveCatalog({action:"edit",provider:"claude",id:"default-router",model:"default-router",contextWindow:null,expectedVersion:reopened.catalog().version});
  assert.equal(openModelSettings(dataDir,env).project().model.contextWindow,472000);
});
