import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { goalReviewed } from "../src/ledger/types.ts";

const source = {channel:"fixture",conversationId:"room",messageId:"request"};
const workId="native-result", receiptId=workId+":delivery", taskId="task";

function seed(ledger:TaskLedger) {
  ledger.createTask({id:taskId,title:"Verify current result",source});
  ledger.record(taskId,{kind:"start",roundId:workId});
  ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"lead"});
  ledger.recordReceipt({id:receiptId,taskId,source,final:true,workEventId:workId,outcome:"sent",messageId:"provider-message"},true);
  ledger.record(taskId,{kind:"work-complete",id:workId,sessionId:"lead",result:"Verified result",reviewOwner:"lead"});
  ledger.record(taskId,{kind:"review",sessionId:"specialist",workEventId:workId,accepted:true,finalApproved:true,reason:"Specialist evidence approved"});
}

for (const mode of ["approved","rejected","superseded"] as const) test("native final receipt is only a delivery fact until current Goal Review: "+mode, async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-goal-settlement-race-"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite"));
  const store=new ChannelStore(join(dir,"channels.sqlite"));
  let reviews=0, sends=0;
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sends++;return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"unexpected-send"};}}]});
  const app=new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async ({role})=>{
    reviews++;
    throw new Error("Application must not start Goal Review from a settlement output: " + role);
  }});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  seed(ledger);
  // A restart/reconciliation can observe the receipt before the independent
  // goal verdict. Only one saved-candidate recovery may run.
  await app.reconcileDeliveries();
  await app.waitForWork();
  assert.equal(ledger.task(taskId)?.phase,"running");
  assert.equal(ledger.receipt(receiptId)?.outcome,"sent");
  assert.equal(reviews,0);
  if (mode==="superseded") ledger.record(taskId,{kind:"add-source",requirement:true,source:{...source,messageId:"new-goal"}});
  assert.equal(ledger.task(taskId)?.phase,"running");
  assert.equal(goalReviewed(ledger.task(taskId)!),false);
  assert.equal(ledger.task(taskId)?.interruption,undefined);
  assert.equal(sends,0);
  assert.equal(reviews,0);
  assert.ok(!app.snapshot().events?.some(e=>e.kind==="work.error"));
});

test("a durable Goal Review and sent final receipt finish once after restart",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-goal-settlement-restart-")), path=join(dir,"tasks.sqlite");
  let ledger=new TaskLedger(path);
  t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true});});
  seed(ledger);
  ledger.record(taskId,{kind:"review",role:"goal-review",completionOnly:true,sessionId:"goal-review",workEventId:workId,accepted:true,finalApproved:true});
  ledger.close();ledger=new TaskLedger(path);
  assert.ok(goalReviewed(ledger.task(taskId)!));
  assert.ok(ledger.finishGoalReviewedDelivery(taskId,workId,receiptId));
  assert.equal(ledger.task(taskId)?.phase,"delivered");
  assert.equal(ledger.task(taskId)?.settlement?.state,"passed");
  assert.equal(ledger.finishGoalReviewedDelivery(taskId,workId,receiptId),undefined);
  assert.equal(ledger.events(taskId).filter(e=>e.kind==="delivered").length,1);
});
