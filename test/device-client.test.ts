import assert from "node:assert/strict";
import test from "node:test";
import { configuredDeviceClient, requestsDeviceStart, startDeviceClient } from "../src/device-client.ts";

const cfg = {
  taskId:"owned-task",commands:["Sign in to Example"],executable:process.execPath,
  args:["-e", "console.error('https://unrelated.test/verify\u0020TEST-111');setTimeout(()=>{},5000)"],
  origin:"https://official.test",output:"(?<url>https://[^ ]+) (?<code>[A-Z0-9-]+)\\r?\\n",
  validitySeconds:60
};
test("device start is explicit and scoped to the registered task", () => {
  const client=configuredDeviceClient(JSON.stringify(cfg));
  assert.ok(requestsDeviceStart(client,"owned-task"," Sign in to Example "));
  assert.ok(!requestsDeviceStart(client,"other-task","Sign in to Example"));
  assert.ok(!requestsDeviceStart(client,"owned-task","How do I sign in to Example?"));
  assert.ok(!requestsDeviceStart(client,"owned-task","Sign in to Example; whoami"));
});
test("an untrusted verification origin cannot create a handoff", {timeout:5000},async () => {
  const client=configuredDeviceClient(JSON.stringify(cfg))!;
  assert.deepEqual(await startDeviceClient(client),{reason:"invalid-challenge"});
});
test("client exit without a challenge is a terminal start failure", {timeout:5000},async () => {
  const client=configuredDeviceClient(JSON.stringify({...cfg,args:["-e","process.exit(3)"]}))!;
  assert.deepEqual(await startDeviceClient(client),{reason:"client-exited"});
});
