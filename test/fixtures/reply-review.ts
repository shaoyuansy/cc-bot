import assert from "node:assert/strict";
import type { runRole } from "../../src/role-runner.ts";

export function withReplyReview(run: typeof runRole, review?: typeof runRole): typeof runRole {
  return async (options, turn, ...rest) => {
    if (!options.replyReview) return run(options, turn, ...rest);
    assert.equal(options.role, "review");
    if (review) return review(options, turn, ...rest);
    return {sessionId:"fixture-reply-review",text:"",output:{accepted:true,text:turn.message,reason:"Fixture approves the exact draft"},
      durationMs:1,usage:{inputTokens:0,outputTokens:0}};
  };
}
