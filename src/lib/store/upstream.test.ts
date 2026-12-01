import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";

/**
 * What afk has asked of a team (AFK-2658, AFK-2661): the open linked todos
 * on each product, and those with no reply since afk's one follow-up.
 */
async function board() {
  const store = openStore(TEST_DB);
  const client = await store.createClient("Acme");
  const api = await store.createProduct("Widget API", { clientId: client.id, managed: false });
  const other = await store.createProduct("Gadget API", { clientId: client.id, managed: false });
  let n = 0;
  const linked = async (productId: string, issue: { nudgedAt?: string } = {}) => {
    const t = await store.createTodo(productId, `ask ${++n}`, BY_HUMAN);
    await store.setTodoHold(t.id, "issue", null, null, null, null, null);
    await store.setTodoIssue(BY_PLATFORM, t.id, { key: `WID-${n}`, url: `https://example.test/WID-${n}`, connectionId: "c1", tool: "jira", place: "example.atlassian.net/WID", restricted: false, forRef: null });
    if (issue.nudgedAt) await store.patchTodoIssue(t.id, { nudgedAt: issue.nudgedAt });
    return t;
  };
  return { store, api, other, linked };
}

describe("askedOfTeamCounts", () => {
  it("counts open linked todos, and those quiet since afk's follow-up", async () => {
    const { store, api, other, linked } = await board();
    await linked(api.id);
    await linked(api.id, { nudgedAt: "2026-11-01T10:00:00.000Z" });
    const answered = await linked(api.id, { nudgedAt: "2026-11-01T10:00:00.000Z" });
    const before = await linked(api.id, { nudgedAt: "2026-11-01T10:00:00.000Z" });
    const closed = await linked(api.id, { nudgedAt: "2026-11-01T10:00:00.000Z" });
    await store.addIssueReplies(answered.id, [{ author: "Dana", body: "On it", at: "2026-11-02T09:00:00.000Z", byAfk: false, forRef: null }]);
    // A reply from before the follow-up, and afk's own after it, answer nothing.
    await store.addIssueReplies(before.id, [
      { author: "Dana", body: "Looking", at: "2026-10-30T09:00:00.000Z", byAfk: false, forRef: null },
      { author: "afk", body: "Any news?", at: "2026-11-02T09:00:00.000Z", byAfk: true, forRef: null },
    ]);
    await store.setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    // An ordinary todo on the product is no ask of its team.
    await store.createTodo(api.id, "afk's own note", BY_HUMAN);

    const counts = await store.askedOfTeamCounts([api.id, other.id]);
    expect(counts.get(api.id)).toEqual({ open: 4, noReply: 2 });
    expect(counts.has(other.id)).toBe(false);
  });

  it("reads nothing for no products", async () => {
    const { store } = await board();
    expect((await store.askedOfTeamCounts([])).size).toBe(0);
  });
});
