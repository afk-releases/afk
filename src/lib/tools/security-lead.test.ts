import { describe, expect, it } from "vitest";
import { createGuardrailHold, judgeGuardrailHold } from "../store/bound/guardrail-holds";
import { boardProduct } from "../statement-budget";
import { securityLeadTools } from "./security-lead";

/** The Security lead's read of held guardrail changes (AFK-1004). */
describe("read_guardrail_holds", () => {
  it("pages every settled verdict, so none is past the role's reach (AFK-8997)", async () => {
    const board = await boardProduct("Guarded holds");
    const ids: string[] = [];
    for (let i = 0; i < 45; i++) {
      const hold = await createGuardrailHold({ productId: board.id, repoName: "app", ref: `FIX-${i}`, todoId: null, sessionId: null, branch: "guarded", landingId: null, what: `Change ${i}`, digest: `d-${i}`, guarded: [".afk/guardrails.yaml"], others: [], diff: "a diff" });
      await judgeGuardrailHold(hold.id, i % 2 ? "approve" : "decline", "Fine", "The fence");
      ids.push(hold.id);
    }
    const read = securityLeadTools(board.id, "s-lead").find((t) => t.name === "read_guardrail_holds")!;
    const page = async (n?: number) => JSON.parse((await read.run({ settled: true, ...(n ? { page: n } : {}) } as never)) as string) as { settled: { id: string }[]; more?: boolean };
    const pages = [await page(), await page(2), await page(3)];
    expect(pages.map((p) => p.settled.length)).toEqual([20, 20, 5]);
    expect(pages.map((p) => p.more ?? false)).toEqual([true, true, false]);
    // Every one of the 45, the oldest included, once.
    expect(new Set(pages.flatMap((p) => p.settled.map((h) => h.id)))).toEqual(new Set(ids));
  });
});
