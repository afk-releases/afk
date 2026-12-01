import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "@/lib/domain/todos";
import { createProduct, getTodo } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { connection } from "@/lib/store/bound/connection";
import { createVerification, endVerification, startVerification, verifyRoundsOf } from "@/lib/store/bound/verifications";
import { todoVerifyFor } from "./todo-maps";
import { todoSessionsPage } from "./session-pages";

/* AFK-1747: a todo's Verify as its card and pane read it, off its rounds without their words. */
describe("a todo's Verify on its reading", () => {
  async function asked() {
    const product = await createProduct(`Verify ${Math.random()}`);
    const todo = await createTodo(product.id, "a change", BY_HUMAN);
    const doSession = await createSession("todo", todo.id, "Do", "do");
    const round = (n: number) =>
      createVerification({
        productId: product.id,
        todoId: todo.id,
        doSessionId: doSession.id,
        repoName: "afk",
        branch: "b",
        headSha: "a".repeat(40),
        patchId: "p".repeat(40),
        messagesId: "m".repeat(64),
        round: n,
        proof: "the suite, green",
        disputes: [],
        rulings: [],
      });
    return { product, todo: (await getTodo(todo.id))!, round };
  }

  it("is absent where no Verify was asked", async () => {
    const { todo } = await asked();
    expect(await todoVerifyFor([todo])).toEqual({});
  });

  it("reads the newest round, how many findings it sent back, and how many rounds ran a session", async () => {
    const { todo, round } = await asked();
    const one = await round(1);
    const verifier = await createSession("product", todo.productId, "Verify AFK · round 1", "verify");
    expect(await startVerification(one.id, verifier.id)).toBe(true);
    const finding = { id: "F1", kind: "verification" as const, severity: "major" as const, rule: "r", where: "w", why: "y", fix: "f" };
    await endVerification(one.id, "sent_back", [finding, { ...finding, id: "F2" }], null);
    expect((await todoVerifyFor([todo]))[todo.ref]).toMatchObject({ round: 1, state: "sent_back", findings: 2, sessions: 1, live: false });

    // Round 2, asked and waiting for a slot: no session yet, so nothing live and one session counted.
    await round(2);
    expect((await todoVerifyFor([todo]))[todo.ref]).toMatchObject({ round: 2, state: "queued", sessionId: null, findings: 0, sessions: 1, live: false });
    // Without its words: a board's read carries no proof.
    const rows = await verifyRoundsOf([todo.id]);
    expect(rows.map((r) => [r.round, r.state, r.findings])).toEqual([[1, "sent_back", 2], [2, "queued", 0]]);
    expect(rows[0]).not.toHaveProperty("proof");
  });
});

/* AFK-2289: a todo's own session list carries its Verify rounds' sessions, for Activity's region and its picker. */
describe("a todo's session list", () => {
  it("adds each round's Verify session beside the Do, in birth order, with the round it read", async () => {
    const product = await createProduct(`Verify list ${Math.random()}`);
    const todo = await createTodo(product.id, "a change", BY_HUMAN);
    const doSession = await createSession("todo", todo.id, "Do", "do");
    const ask = (n: number) =>
      createVerification({
        productId: product.id, todoId: todo.id, doSessionId: doSession.id, repoName: "afk", branch: "b",
        headSha: "a".repeat(40), patchId: "p".repeat(40), messagesId: "m".repeat(64), round: n, proof: "green", disputes: [], rulings: [],
      });
    const one = await ask(1);
    const verifier = await createSession("product", product.id, "Verify · round 1", "verify");
    await startVerification(one.id, verifier.id);
    const finding = { id: "F1", kind: "verification" as const, severity: "major" as const, rule: "r", where: "w", why: "y", fix: "f" };
    await endVerification(one.id, "sent_back", [finding], null);
    // Round 2 waits for a slot: no session, so no row.
    await ask(2);

    const page = await todoSessionsPage(todo, new URLSearchParams());
    expect(page.sessions.map((s) => s.id)).toEqual([doSession.id, verifier.id]);
    expect(page.sessions[0].verify).toBeUndefined();
    expect(page.sessions[1].verify).toMatchObject({ round: 1, state: "sent_back", findings: 1, sessionId: verifier.id });

    // An older page is the Do's alone: the rounds ride the latest.
    const older = await todoSessionsPage(todo, new URLSearchParams({ before: "x" }));
    expect(older.sessions.some((s) => s.id === verifier.id)).toBe(false);
  });

  // AFK-10697: Activity's picker lists every landing of the todo, so they ride its latest page.
  it("carries every landing of the todo on its latest page, newest first, with only what a row says", async () => {
    const product = await createProduct(`Landings list ${Math.random()}`);
    const todo = await createTodo(product.id, "a change", BY_HUMAN);
    const other = await createTodo(product.id, "another change", BY_HUMAN);
    const land = async (ref: string, repoName: string, state: "conflict" | "failed" | "landed" | null) => {
      const l = await createLanding({ productId: product.id, repoName, sessionId: null, ref, branch: "b", headSha: "a".repeat(40) });
      if (state) await updateLanding(l.id, { state, ...(state === "landed" ? { landedSha: "c87fb2d".padEnd(40, "0") } : {}) });
      return l.id;
    };
    const conflict = await land(todo.ref, "afk", "conflict");
    const failed = await land(todo.ref, "afk", "failed");
    const landed = await land(todo.ref, "afk-deploy", "landed");
    const queued = await land(todo.ref, "afk", null);
    await land(other.ref, "afk", "landed");
    const beganAt = (id: string, at: string) => connection.db.prepare("UPDATE landings SET created_at = ? WHERE id = ?").run(at, id);

    // All four begun in one moment, as a landing on each repo asked together can be: the newest made leads.
    for (const id of [conflict, failed, landed, queued]) await beganAt(id, "2026-11-26T12:00:00.000Z");
    const page = await todoSessionsPage(todo, new URLSearchParams());
    expect(page.landings!.map((l) => l.id)).toEqual([queued, landed, failed, conflict]);
    // When each began orders them before when each was made.
    await beganAt(conflict, "2026-11-26T12:00:01.000Z");
    expect((await todoSessionsPage(todo, new URLSearchParams())).landings!.map((l) => l.id)).toEqual([conflict, queued, landed, failed]);
    expect(page.landings![1]).toEqual({ id: landed, repoName: "afk-deploy", state: "landed", landedSha: "c87fb2d".padEnd(40, "0"), createdAt: expect.any(String), endedAt: expect.any(String) });
    expect(page.landings![0].endedAt).toBeNull();
    expect(Object.keys(page.landings![0])).not.toContain("result");

    // An older page carries none.
    expect((await todoSessionsPage(todo, new URLSearchParams({ before: "x" }))).landings).toBeUndefined();
  });
});
