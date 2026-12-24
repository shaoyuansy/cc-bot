import test from "node:test";
import assert from "node:assert/strict";
import { RouterShadowCoordinator } from "../src/router-shadow.ts";

test("shadow coordinator collects deltas and swaps completed successor at idle", () => {
  const c = new RouterShadowCoordinator();
  c.begin("base", 10);
  c.append({sequence: 9, payload: "before"});
  c.append({sequence: 11, payload: "one"});
  c.append({sequence: 12, payload: "two"});
  assert.equal(c.ready("shadow", "summary"), true);
  assert.deepEqual(c.swap("base", false), {successor:"shadow", summary:"summary", deltas:[{sequence:11,payload:"one"},{sequence:12,payload:"two"}]});
  assert.equal(c.active, false);
});

test("pending native peer or tool defers swap without losing successor", () => {
  const c = new RouterShadowCoordinator();
  c.begin("base", 1);
  c.append({sequence: 2, payload: "queued"});
  c.ready("shadow", "summary");
  assert.equal(c.swap("base", true), undefined);
  assert.equal(c.active, true);
  assert.deepEqual(c.swap("base", false)?.deltas, [{sequence:2,payload:"queued"}]);
});

test("failed shadow leaves base active and reset is reversible", () => {
  const c = new RouterShadowCoordinator();
  c.begin("base", 3);
  assert.equal(c.ready("", ""), false);
  assert.equal(c.swap("base", false), undefined);
  assert.equal(c.active, true);
  c.reset();
  assert.equal(c.active, false);
});

test("successor only swaps for the matching base session", () => {
  const c = new RouterShadowCoordinator();
  c.begin("base", 0);
  c.ready("shadow", "summary");
  assert.equal(c.swap("other", false), undefined);
  assert.equal(c.active, true);
  assert.equal(c.swap("base", false)?.successor, "shadow");
});
