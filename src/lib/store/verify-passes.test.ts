import { describe, expect, it } from "vitest";
import { passHolds } from "./verify-passes";

/**
 * Which heads a Verify pass holds for (AFK-2716): the same diff with the same
 * commit messages, or the very head it read. The gate's end to end, with real
 * branches, is in `lander-landing.test.ts`; these pin the match itself.
 */
describe("passHolds", () => {
  const pass = { patchId: "p".repeat(40), messagesId: "m".repeat(64), headSha: "a".repeat(40) };

  it("holds for a rebase onto a newer main: a new head, the same diff and the same messages", () => {
    expect(passHolds({ patchId: pass.patchId, messagesId: pass.messagesId, head: "b".repeat(40) })(pass)).toBe(true);
  });

  it("doesn't hold where a subject or a body was reworded: the same diff, other messages", () => {
    // A reworded subject and a reworded body both come to another messages id; the gate reads them from git in `lander-landing.test.ts`.
    expect(passHolds({ patchId: pass.patchId, messagesId: "n".repeat(64), head: "b".repeat(40) })(pass)).toBe(false);
  });

  it("doesn't hold where the diff changed, whatever the messages", () => {
    expect(passHolds({ patchId: "q".repeat(40), messagesId: pass.messagesId, head: "b".repeat(40) })(pass)).toBe(false);
  });

  it("holds on the very head it read", () => {
    expect(passHolds({ patchId: "q".repeat(40), messagesId: "n".repeat(64), head: pass.headSha })(pass)).toBe(true);
  });

  it("holds a pass recorded before AFK-2716, which read no messages id, by its patch-id as it did", () => {
    const old = { ...pass, messagesId: null };
    expect(passHolds({ patchId: pass.patchId, messagesId: "n".repeat(64), head: "b".repeat(40) })(old)).toBe(true);
    expect(passHolds({ patchId: "q".repeat(40), messagesId: "n".repeat(64), head: "b".repeat(40) })(old)).toBe(false);
  });
});
