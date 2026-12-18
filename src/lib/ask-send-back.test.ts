import { describe, expect, it, vi } from "vitest";
import { listInboxPushes, recordInboxArrival, recordInboxGone } from "@/lib/store/bound/inbox-pushes";
import { needsOf } from "@/lib/store/bound/needs";
import { createProduct, getTodo, listOpenHolds, setProductRole, todoClosers } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskWorking } from "@/lib/domain/todos";
import { decline, sendBack, type SendBackWorld } from "./ask-send-back";
import { handBack } from "./ask-hand-back";
import { askChip, isSentBack } from "./holds";
import { inboxCount, readInbox, settledRows } from "./inbox";
import { markOpened } from "./inbox-push";
import { opsManagerTools } from "./tools/ops-manager";
import { POST as sendBackRoute } from "@/app/api/todos/[id]/send-back/route";
import { PATCH as patchTodo } from "@/app/api/todos/[id]/route";
import { POST as bulkRoute } from "@/app/api/todos/bulk/route";

// file_ask's judge (AFK-14303), played: every ask these tests file or rewrite is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * AFK-864: an ask can be sent back with "Can't do this…" — it stays an ask,
 * open and holding its work, leaves Needs you, and its asker hears the
 * user's reason; the ops manager raising it again brings it back unread.
 * Won't do on an ask takes a reason too, and tells the asker.
 */

const WORKING: AskWorking = { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" };

async function board(opsManager = true) {
  const product = await createProduct(`Send back ${Math.random().toString(36).slice(2)}`);
  if (opsManager) await setProductRole(product.id, "ops_manager", true);
  const work = await createTodo(product.id, "Ship the till", BY_HUMAN);
  const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
  const ask = (
    await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Take a test tap",
      body: "The till's card reader needs a real tap.",
      action: null,
      steps: [{ text: "Open the till on the spare iPhone" }, { text: "Tap the test card" }],
      check: null,
      working: WORKING,
      filedBy: { creator: "agent", sessionId: filer.id },
      forTodos: [work.ref],
    })
  ).hold;
  return { product, work, ask, filer };
}

function scripted(live: boolean) {
  const told: { task: string; type: string; ref: string }[] = [];
  const woken: { task: string; label: string }[] = [];
  const world: SendBackWorld = {
    tell: async (_productId, task, type, ref, label) => {
      if (live) {
        told.push({ task, type, ref });
        return "message";
      }
      woken.push({ task, label });
      return "wake";
    },
  };
  return { world, told, woken };
}

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("sending an ask back", () => {
  it("keeps it an open ask holding its work, stamps it, dates the body, and tells the live ops manager", async () => {
    const { work, ask } = await board();
    const { world, told } = scripted(true);
    const { todo, opsTold } = await sendBack(ask.ref, " step 2: the till can't reach the server, and the wifi was fine. ", {
      world,
      now: new Date("2026-10-13T09:30:00Z"),
    });
    expect(todo).toMatchObject({ hold: "ask", state: "open", sentBackReason: "step 2: the till can't reach the server, and the wifi was fine" });
    expect(todo.sentBackAt).not.toBeNull();
    expect(isSentBack(todo)).toBe(true);
    expect(askChip(todo)).toBe("Ask · sent back");
    expect(todo.body).toContain("**Sent back** by the user, 2026-10-13 09:30 UTC: step 2: the till can't reach the server, and the wifi was fine.");
    expect((await needsOf(work.id)).needs.map((t) => t.ref)).toEqual([ask.ref]);
    expect(opsTold).toBe("message");
    expect(told).toEqual([{ task: expect.stringContaining(`sent back ${ask.ref}`), type: "ask_sent_back", ref: ask.ref }]);
    expect(told[0].task).toContain(`${work.ref} (Ship the till)`);
    expect(told[0].task).toContain("show_ask_working");
  });

  it("wakes the ops manager where none is live, and tells nobody on a product without one", async () => {
    const { ask } = await board();
    const { world, woken } = scripted(false);
    expect((await sendBack(ask.ref, "no reader", { world })).opsTold).toBe("wake");
    expect(woken).toEqual([{ task: expect.stringContaining("no reader"), label: "Ask sent back" }]);

    const none = await board(false);
    const quiet = scripted(true);
    expect((await sendBack(none.ask.ref, "no reader", { world: quiet.world })).opsTold).toBeNull();
    expect(quiet.told).toEqual([]);
  });

  it("refuses an empty reason, a todo that is not an ask, a closed ask, and one already sent back", async () => {
    const { work, ask } = await board();
    const { world } = scripted(true);
    await expect(async () => await sendBack(ask.ref, "  ", { world })).rejects.toThrow(/what happened/);
    await expect(async () => await sendBack(work.ref, "x", { world })).rejects.toThrow(/is not an ask/);
    await sendBack(ask.ref, "first", { world });
    await expect(async () => await sendBack(ask.ref, "again", { world })).rejects.toThrow(/already sent back/);
    await decline(ask.ref, "moot", { world });
    await expect(async () => await sendBack(ask.ref, "x", { world })).rejects.toThrow(/is closed/);
  });

  it("goes away with a hand-back, which takes the hold off", async () => {
    const { ask } = await board();
    await sendBack(ask.ref, "can't", { world: scripted(true).world });
    const { todo } = await handBack(ask.ref, "user", "an agent can", { world: { keep: async () => async () => "message" } });
    expect(isSentBack(todo)).toBe(false);
  });
});

describe("the send-back route", () => {
  it("refuses an empty reason, a non-ask and a closed todo, and sends an open ask back", async () => {
    const { work, ask } = await board(false);
    expect((await sendBackRoute(new Request("http://x", json({ reason: " " })), params(ask.ref))).status).toBe(400);
    expect((await sendBackRoute(new Request("http://x", json({ reason: "x" })), params(work.ref))).status).toBe(409);
    expect((await sendBackRoute(new Request("http://x", json({ reason: "x" })), params("AFK-NOPE-0"))).status).toBe(404);
    const res = await sendBackRoute(new Request("http://x", json({ reason: "the reader is dead" })), params(ask.ref));
    expect(res.status).toBe(200);
    expect(isSentBack((await getTodo(ask.id))!)).toBe(true);
    expect((await sendBackRoute(new Request("http://x", json({ reason: "again" })), params(ask.ref))).status).toBe(409);
  });
});

describe("declining an ask", () => {
  it("needs a reason, closes it won't do by you with a dated line, and tells the ops manager to re-aim the work", async () => {
    const { work, ask } = await board();
    const { world, told } = scripted(true);
    await expect(async () => await decline(ask.ref, " ", { world })).rejects.toThrow(/say why/);
    const { todo, opsTold } = await decline(ask.ref, "we're not shipping the till", { world, now: new Date("2026-10-13T10:00:00Z") });
    expect(todo).toMatchObject({ state: "closed", outcome: "wont_do", hold: "ask" });
    expect(todo.body).toContain("**Declined** by the user, 2026-10-13 10:00 UTC: we're not shipping the till.");
    expect((await todoClosers([ask.id])).get(ask.id)).toBe("user");
    expect(opsTold).toBe("message");
    expect(told[0]).toMatchObject({ type: "ask_declined", ref: ask.ref });
    expect(told[0].task).toContain(work.ref);
    expect(told[0].task).toMatch(/re-aim it/);
  });

  it("is what Won't do on an ask means through the todo route, and a selection cannot do it", async () => {
    const { ask } = await board(false);
    const patch = (body: unknown) => patchTodo(new Request("http://x", { ...json(body), method: "PATCH" }), params(ask.ref));
    expect((await patch({ state: "closed", outcome: "wont_do" })).status).toBe(400);
    expect((await getTodo(ask.id))!.state).toBe("open");
    expect((await bulkRoute(new Request("http://x", json({ ids: [ask.ref], state: "closed", outcome: "wont_do" })))).status).toBe(409);
    expect((await patch({ state: "closed", outcome: "wont_do", reason: "not needed" })).status).toBe(200);
    expect((await getTodo(ask.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
  });
});

describe("a sent-back ask in the Inbox", () => {
  it("leaves Needs you and the badge, says where it went in History, and comes back unread once raised again", async () => {
    const { product, ask, filer } = await board();
    const key = `ask:${ask.id}`;
    const mine = async () => (await readInbox()).items.filter((i) => i.product?.id === product.id);
    expect((await mine()).map((i) => i.key)).toEqual([key]);
    // Recorded by the push tick, as it is within seconds of arriving.
    await recordInboxArrival(key, null, new Date().toISOString());
    await markOpened(key);
    expect((await mine())[0].unread).toBe(false);

    await sendBack(ask.ref, "step 2 failed", { world: scripted(true).world });
    expect(await mine()).toEqual([]);
    expect(inboxCount({ items: await mine() })).toBe(0);

    // History's row, as the push tick writes it when the item leaves.
    const before = new Date(Date.now() - 60_000).toISOString();
    await recordInboxArrival(key, null, before, before);
    await recordInboxGone(key, new Date().toISOString());
    const [row] = await settledRows((await listInboxPushes()).filter((r) => r.key === key));
    expect(row.settled).toMatchObject({ how: `Sent back to ${product.name} ops manager`, then: ": step 2 failed" });

    // The ops manager raises it again: unchanged is refused, a rewrite brings it back.
    const show = opsManagerTools(product.id, filer.id).find((t) => t.name === "show_ask_working")!;
    const run = (args: object) => (show.run as (a: object) => Promise<string>)(args);
    await expect(async () => await run({ ask: ask.ref, ...WORKING })).rejects.toThrow(/never unchanged/);
    const view = JSON.parse(
      (await opsManagerTools(product.id, filer.id).find((t) => t.name === "read_asks")!.run({} as never)) as string,
    );
    expect(JSON.stringify(view)).toContain('"sentBack":{');
    await new Promise((r) => setTimeout(r, 5));
    await run({ ask: ask.ref, ...WORKING, steps: [{ text: "Join the till's own wifi first" }, { text: "Tap the test card" }] });
    const raised = (await getTodo(ask.id))!;
    expect(isSentBack(raised)).toBe(false);
    expect(raised.askRaisedAt).not.toBeNull();
    // The dated line stays, beside the new steps.
    expect(raised.body).toContain("**Sent back** by the user");
    const [back] = await mine();
    expect(back).toMatchObject({ key, at: raised.askRaisedAt, unread: true });
    expect((await listOpenHolds(product.id)).map((t) => t.ref)).toEqual([ask.ref]);
  });
});
