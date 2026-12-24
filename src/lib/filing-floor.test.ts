import { BY_PLATFORM } from "./domain/todos";
import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createEpic } from "@/lib/store/bound/epics";
import { createProduct, getTodo, setProductRole, setTodoIncident, setTodoOnActivity, todoClosers } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { todoHistoryPage } from "@/lib/store/bound/todo-history";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { type Product } from "@/lib/domain/products";
import { type HarnessSession } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import { FILING_FLOOR_CLOSER, filingFloorLine, heldAtFilingFloor, scoredFloorLine } from "./filing-floor";
import { draftedTodo, fileDraft } from "./loose-end-drafts";
import { FILING_FLOOR_RULE, FOUND_WORK_FILING_RULE, LOOSE_ENDS_RULE, SMALL_FIX_APART } from "./preambles";
import { ROLL_UP_RULE } from "./wakes";
import { UPKEEP_EXPIRY_CLOSER } from "./upkeep-weigh";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * Upkeep's filing floor (AFK-4686): a finder's tier 6 or 7 finding is filed
 * closed as won't do, with the floor's line, on every route a finding is
 * filed by, and a finder that meets it again reopens it into upkeep with its
 * Seen again line.
 */

let n = 0;

async function leadProduct(on = true): Promise<Product> {
  const p = await createProduct(`Floor ${++n} ${Math.random().toString(36).slice(2)}`);
  return on ? await setProductRole(p.id, "delivery_lead", true) : p;
}

function run(tools: HarnessTool[], name: string, args: object): Promise<string> {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return Promise.resolve((found as TextTool).run(args as never));
}

/** The finders: each route a finding is filed by, as the session that files it. */
const FINDERS: { route: string; finder: (product: Product) => Promise<{ session: HarnessSession; todoId?: string }> }[] = [
  {
    route: "a Do's own add_todo",
    finder: async (p) => {
      const todo = await createTodo(p.id, "The Do's own work", BY_HUMAN);
      return { session: await createSession("todo", todo.id, `Do ${todo.ref}`), todoId: todo.id };
    },
  },
  { route: "a role answering a session", finder: async (p) => ({ session: await createSession("product", p.id, "Questions from AFK-1", "tech_lead") }) },
  { route: "a role's wake routine", finder: async (p) => ({ session: await createSession("product", p.id, "Codebase pass 3 Nov 2026", "tech_lead") }) },
  { route: "an exploration's lone todo", finder: async (p) => ({ session: await createSession("product", p.id, "Why the board is slow") }) },
];

describe("a tier 6–7 finding is held at upkeep's filing floor", () => {
  for (const { route, finder } of FINDERS) {
    it(`files closed as won't do with the floor's line, by ${route}, and a re-find reopens it into upkeep`, async () => {
      const product = await leadProduct();
      const { session, todoId } = await finder(product);
      const tools = await productTools(product.id, session.id, todoId);
      const filed = JSON.parse(await run(tools, "add_todo", { title: "A stale comment in one module", body: "Seen once, by reading.", tier: 6 }));
      expect(filed).toMatchObject({ state: "closed", outcome: "wont_do" });
      const held = (await getTodo(filed.ref))!;
      expect(held).toMatchObject({ state: "closed", outcome: "wont_do", creatorSessionId: session.id });
      expect(held.body).toMatch(/^\*\*Held below upkeep's filing floor, .+:\*\* its finder judged it tier 6/);
      expect(held.body).toContain("Seen once, by reading.");
      expect((await todoClosers([held.id])).get(held.id)).toBe(FILING_FLOOR_CLOSER);

      // Another finder meets it again.
      const again = await createSession("product", product.id, "Codebase pass 10 Nov 2026", "tech_lead");
      const reopened = JSON.parse(await run(await productTools(product.id, again.id), "close_todo", { todo_id: held.ref, reopen: true }));
      expect(reopened).toMatchObject({ state: "open", outcome: null });
      const back = (await getTodo(held.id))!;
      expect(back.state).toBe("open");
      // In upkeep, not held for a person's Start.
      expect(back.stoppedAt).toBeNull();
      expect(back.body).toMatch(/\*\*Seen again by .+, .+:\*\* reopened into upkeep/);
      // Its history names the finder for the reopen and its line (AFK-7519).
      const { entries } = await todoHistoryPage(held.id);
      const reopen = entries.filter((e) => e.at === entries.find((x) => x.field === "state" && (x.after as { state?: string } | null)?.state === "open")?.at);
      expect(reopen.map((e) => e.field).sort()).toEqual(["body", "state"]);
      for (const e of reopen) expect(e.by).toEqual({ kind: "session", sessionId: again.id });
    });
  }

  it("lets the filing role of another client reopen its own held finding, with what it saw, and nobody else of that client (AFK-5068)", async () => {
    const product = await leadProduct();
    const theirs = await createProduct(`Theirs ${++n}`, { clientId: (await createClient(`Elsewhere ${n}`)).id });
    const filer = await createSession("product", theirs.id, "Questions from GX-1", "tech_lead");
    const held = await createTodo(product.id, "A gap in answering", { creator: "agent", sessionId: filer.id });
    await setTodoState(BY_PLATFORM, held.id, "closed", "wont_do", FILING_FLOOR_CLOSER);
    const decided = await createTodo(product.id, "Decided against", { creator: "agent", sessionId: filer.id });
    await setTodoState(BY_PLATFORM, decided.id, "closed", "wont_do");

    // A Do of that client can't: the finding is the role's, and the list another client's.
    const host = await createTodo(theirs.id, "Their own work", BY_HUMAN);
    const theirDo = await createSession("todo", host.id, `Do ${host.ref}`);
    await expect(run(await productTools(theirs.id, theirDo.id, host.id), "close_todo", { todo_id: held.ref, reopen: true })).rejects.toThrow(/outside what this session may change/);

    // The same role's next session can, and its line goes into the Seen again line.
    const again = await createSession("product", theirs.id, "Questions from GX-2", "tech_lead");
    const tools = await productTools(theirs.id, again.id);
    await expect(run(tools, "close_todo", { todo_id: decided.ref, reopen: true })).rejects.toThrow(/outside what this session may change/);
    const reopened = JSON.parse(await run(tools, "close_todo", { todo_id: held.ref, reopen: true, seen: "met three times on 18 Nov answering the Delivery lead" }));
    expect(reopened).toMatchObject({ state: "open", outcome: null, seenAgain: "reopened into upkeep with a dated Seen again line holding what you gave in `seen`" });
    const back = (await getTodo(held.id))!;
    expect(back.body).toMatch(/\*\*Seen again by .+, .+:\*\* reopened into upkeep for the Delivery lead to score\. met three times on 18 Nov answering the Delivery lead$/);
    const description = tools.find((t) => t.name === "close_todo")!.description;
    expect(description).toMatch(/with a dated "Seen again" line naming you and what you give in `seen`; that reopen is open to the session that filed it, and to a session of the same role on the same product, wherever the todo is\./);
    // Without `seen`, the filer that can't write is not sent to edit_todo.
    await setTodoState(BY_PLATFORM, held.id, "closed", "wont_do", FILING_FLOOR_CLOSER);
    const bare = JSON.parse(await run(tools, "close_todo", { todo_id: held.ref, reopen: true }));
    expect(bare.seenAgain).toBe("reopened into upkeep with a dated Seen again line naming you, and nothing of what you saw: only `seen`, given in this call, carries that");
    // Once open, it is an ordinary write again, and refused.
    await expect(run(tools, "close_todo", { todo_id: held.ref })).rejects.toThrow(/outside what this session may change/);
  });

  it("files a tier 7 too, and tiers 1 to 5 or no tier as today", async () => {
    const product = await leadProduct();
    const session = await createSession("product", product.id, "UX pass", "ux_manager");
    const tools = await productTools(product.id, session.id);
    expect(JSON.parse(await run(tools, "add_todo", { title: "Polish", tier: 7 }))).toMatchObject({ state: "closed" });
    for (const tier of [1, 3, 5, undefined]) {
      const filed = JSON.parse(await run(tools, "add_todo", { title: `Tier ${tier}`, ...(tier ? { tier } : {}) }));
      expect(filed.state).toBeUndefined();
      expect((await getTodo(filed.ref))!.state).toBe("open");
    }
  });

  it("holds nothing on a product whose Delivery lead is off, or in an epic", async () => {
    const off = await leadProduct(false);
    const offTools = await productTools(off.id, (await createSession("product", off.id, "Pass", "tech_lead")).id);
    expect((await getTodo(JSON.parse(await run(offTools, "add_todo", { title: "Debt", tier: 6 })).ref))!.state).toBe("open");

    const product = await leadProduct();
    const exploration = await createSession("product", product.id, "A plan");
    const epic = await createEpic({ productId: product.id, title: "The plan's epic", creatorSessionId: exploration.id });
    const tools = await productTools(product.id, exploration.id);
    expect((await getTodo(JSON.parse(await run(tools, "add_todo", { title: "Member", tier: 6, epic: epic.ref })).ref))!.state).toBe("open");
    expect(heldAtFilingFloor(product, { tier: 6, incident: true })).toBe(false);
    expect(heldAtFilingFloor(product, { tier: 6, milestone: true })).toBe(false);
  });

  it("refuses a held finding a schedule, which closing would drop", async () => {
    const product = await leadProduct();
    const tools = await productTools(product.id, (await createSession("product", product.id, "Pass", "tech_lead")).id);
    await expect(run(tools, "add_todo", { title: "Later", tier: 6, surfaces_on: "2099-01-01" })).rejects.toThrow(/filing floor/);
  });

  it("files a Do's handed-off tier 6–7 draft closed, and tells the closed todo", async () => {
    const product = await leadProduct();
    const from = await createTodo(product.id, "Landed work", BY_HUMAN);
    const doSession = await createSession("todo", from.id, `Do ${from.ref}`);
    const draft = await draftedTodo({ title: "A tidy-up the Do saw", body: "Inferred from reading.", tier: 7 }, "Found a tidy-up.", from);
    const filed = await fileDraft(draft, doSession.id, from.id, "after its origin sent it on");
    expect(filed).toMatchObject({ state: "closed", outcome: "wont_do", creatorSessionId: doSession.id });
    expect(filed.body).toMatch(/^\*\*Held below upkeep's filing floor/);
    expect(filed.body).toContain(`Filed by ${from.ref} after its origin sent it on`);
    expect((await todoClosers([filed.id])).get(filed.id)).toBe(FILING_FLOOR_CLOSER);
    expect((await getTodo(from.id))!.body).toContain(`closed below upkeep's filing floor (tier 7)`);

    const open = await fileDraft(await draftedTodo({ title: "A defect", tier: 3 }, "Found a defect.", from), doSession.id, from.id, "as written");
    expect(open.state).toBe("open");
  });

  it("reopens a finding upkeep's expiry closed into upkeep too, and any other close plainly, both unstopped", async () => {
    const product = await leadProduct();
    const pass = await createSession("product", product.id, "Pass", "tech_lead");
    const tools = await productTools(product.id, pass.id);
    const expired = await createTodo(product.id, "Let go", BY_HUMAN);
    await setTodoState(BY_PLATFORM, expired.id, "closed", "wont_do", UPKEEP_EXPIRY_CLOSER);
    await run(tools, "close_todo", { todo_id: expired.ref, reopen: true });
    expect((await getTodo(expired.id))!).toMatchObject({ state: "open", stoppedAt: null });

    const decided = await createTodo(product.id, "Decided against", BY_HUMAN);
    await setTodoState(BY_PLATFORM, decided.id, "closed", "wont_do", "user");
    await run(tools, "close_todo", { todo_id: decided.ref, reopen: true });
    const back = (await getTodo(decided.id))!;
    expect(back.state).toBe("open");
    // A session's reopen leaves no stop (AFK-5676), with no Seen again line either.
    expect(back.stoppedAt).toBeNull();
    expect(back.body).not.toContain("Seen again");
  });

  /* AFK-12212. A reopen of a todo already open dropped `seen` and, through
     setTodoState's open branch, lifted a person's stop, an incident's mark
     and a card's place on Activity. */
  it("leaves a todo already open as it was, with a dated line holding `seen` where it is given", async () => {
    const product = await leadProduct();
    const pass = await createSession("product", product.id, "Pass", "tech_lead");
    const tools = await productTools(product.id, pass.id);
    const stopped = await createTodo(product.id, "Stopped by a person", BY_HUMAN);
    await setTodoState(BY_PLATFORM, stopped.id, "closed", "wont_do", "user");
    await setTodoState(BY_PLATFORM, stopped.id, "open", "done", null, { id: "p-1", name: "Pat" }, true);
    const live = await createTodo(product.id, "Broken now, on Activity", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, live.id, "the board answers 502");
    await setTodoOnActivity(BY_PLATFORM, live.id, true);
    const before = { stopped: (await getTodo(stopped.id))!, live: (await getTodo(live.id))! };
    expect(before.stopped.stoppedAt).not.toBeNull();
    expect(before.live).toMatchObject({ incident: "the board answers 502" });
    expect(before.live.onActivityAt).not.toBeNull();

    const bare = JSON.parse(await run(tools, "close_todo", { todo_id: stopped.ref, reopen: true }));
    expect(bare).toMatchObject({ state: "open", outcome: null, seenAgain: "already open, so nothing changed: give `seen` with `reopen: true` to record a sighting on it" });
    const seen = JSON.parse(await run(tools, "close_todo", { todo_id: live.ref, reopen: true, seen: "met again in AFK-1's landing" }));
    expect(seen).toMatchObject({ state: "open", outcome: null, seenAgain: "already open, so left as it was, with a dated Seen again line holding what you gave in `seen`" });
    await run(tools, "close_todo", { todo_id: stopped.ref, reopen: true, seen: "met once more" });

    const after = { stopped: (await getTodo(stopped.id))!, live: (await getTodo(live.id))! };
    for (const k of ["stoppedAt", "stoppedBy", "incident", "incidentAt", "onActivityAt", "rankedAt", "state"] as const) {
      expect(after.stopped[k]).toEqual(before.stopped[k]);
      expect(after.live[k]).toEqual(before.live[k]);
    }
    expect(after.live.body).toMatch(/\*\*Seen again by .+, .+:\*\* met again in AFK-1's landing$/);
    expect(after.stopped.body).toMatch(/\*\*Seen again by .+, .+:\*\* met once more$/);
    expect(after.live.body).not.toContain("reopened into upkeep");
  });

  it("keeps `seen` on a plain reopen as a dated line, without the held finding's upkeep clause (AFK-12212)", async () => {
    const product = await leadProduct();
    const pass = await createSession("product", product.id, "Pass", "tech_lead");
    const tools = await productTools(product.id, pass.id);
    const decided = await createTodo(product.id, "Decided against", BY_HUMAN);
    await setTodoState(BY_PLATFORM, decided.id, "closed", "wont_do", "user");
    const answer = JSON.parse(await run(tools, "close_todo", { todo_id: decided.ref, reopen: true, seen: "met again on the board" }));
    expect(answer).toMatchObject({ state: "open", outcome: null, seenAgain: "reopened plainly, with a dated Seen again line holding what you gave in `seen`" });
    const back = (await getTodo(decided.id))!;
    expect(back.body).toMatch(/\*\*Seen again by .+, .+:\*\* met again on the board$/);
    expect(back.body).not.toContain("reopened into upkeep");
  });

  it("refuses `seen` without `reopen: true`, which would close the finding (AFK-12212)", async () => {
    const product = await leadProduct();
    const pass = await createSession("product", product.id, "Pass", "tech_lead");
    const tools = await productTools(product.id, pass.id);
    const finding = await createTodo(product.id, "A finding", BY_HUMAN);
    await expect(run(tools, "close_todo", { todo_id: finding.ref, seen: "met again" })).rejects.toThrow(/`seen` records a sighting only with `reopen: true`/);
    expect((await getTodo(finding.id))!).toMatchObject({ state: "open", outcome: null });
  });
});

describe("every finder is told the filing floor", () => {
  it("in the loose-ends rule every product session hears, and the rule an origin files by", () => {
    expect(LOOSE_ENDS_RULE).toContain(FILING_FLOOR_RULE);
    expect(FILING_FLOOR_RULE).toMatch(/tier 6 or 7/);
    expect(FILING_FLOOR_RULE).toMatch(/`reopen: true`/);
    expect(FOUND_WORK_FILING_RULE).toMatch(/filing floor, `close_todo` with `reopen: true`/);
  });
});

/**
 * A small fix inside a big filed todo goes apart (AFK-15055): every finder
 * hears it beside the "Seen again" line, which stays for every other
 * finding, and a finding wake rolls the fix into its one todo.
 */
describe("every finder is told to file a small fix apart from the big todo holding it", () => {
  it("in the loose-ends rule every product session hears, beside the Seen again line", () => {
    expect(LOOSE_ENDS_RULE).toContain(FILING_FLOOR_RULE);
    expect(FILING_FLOOR_RULE).toContain(`A finding already filed gets a dated "Seen again by …" line, or, if closed below upkeep's filing floor, \`close_todo\` with \`reopen: true\`. ${SMALL_FIX_APART}`);
    expect(SMALL_FIX_APART).toMatch(/^A small fix inside a big filed todo is filed apart, naming that todo, and that todo, open or closed, gets a dated line \(`edit_todo`\) saying which part moved\./);
  });

  it("says what small and big mean, by the big todo's size or, unread, its done-when", () => {
    expect(SMALL_FIX_APART).toMatch(/Small: it lands alone, is at most one of the todo's done-when lines and a few dozen lines changed\./);
    expect(SMALL_FIX_APART).toMatch(/Big: the todo's `size` \(`read_todo`\) reads L or XL, or, unread, it has five or more done-when lines\.$/);
  });

  it("in the rule an origin files by, and a finding wake's roll-up, which rolls the fix in", () => {
    expect(FOUND_WORK_FILING_RULE).toMatch(/not a second todo, or, if closed below upkeep's filing floor, `close_todo` with `reopen: true`, unless it is a small fix inside a big todo, filed apart as your briefing says;/);
    expect(ROLL_UP_RULE).toContain('A finding already filed gets a dated "Seen again by …" line on its own todo (`edit_todo`) instead, and is not rolled in. A small fix inside a big filed todo, as your briefing measures them, is rolled in instead, naming that todo, and that todo, open or closed, gets a dated line (`edit_todo`) saying which part moved.');
  });

  it("in the line a held finding opens with", () => {
    for (const line of [filingFloorLine(6), scoredFloorLine(7, "rare")]) expect(line).toMatch(/a fix much smaller than it that lands on its own is filed apart instead, naming it\.$/);
  });
});
