import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { connection } from "@/lib/store/bound/connection";
import { createEpic } from "@/lib/store/bound/epics";
import { createProduct, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM, FILING_PART_LABEL, type TodoFilingPart } from "@/lib/domain/todos";
import type { HarnessSession } from "@/lib/domain/sessions";
import type { SessionJob } from "@/lib/domain/jobs";
import { productTools } from "@/lib/harness-mcp";
import { CLIENT_JOB_PROFILE, JOB_PROFILE } from "@/lib/job-profiles";
import { ACTIVITY_COLUMNS } from "@/lib/activity-order";
import { filerKind, WINDOW_WITH_CLOSED_REFUSAL, windowOf } from "./side-door";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `list_todos` reads a window (AFK-10236): what closed, and what was filed,
 * between two instants, each row saying who filed it and the epic it was
 * filed into; and every closed row says when it closed, and every row on
 * Activity its column there.
 */

function run(tools: HarnessTool[], name: string, args: object): Promise<string> | string {
  return (tools.find((t) => t.name === name) as TextTool).run(args as never);
}

async function list(tools: HarnessTool[], args: object = {}) {
  return JSON.parse(await run(tools, "list_todos", args));
}

const sql = (text: string, ...args: unknown[]) => connection.db.prepare(text).run(...args);

let n = 0;

async function aProduct() {
  const client = await createClient(`Windows${(n += 1)}`);
  const product = await createProduct(`Fixture ${n}`, { clientId: client.id });
  return { product, tools: await productTools(product.id, "some-session-id") };
}

async function closedAt(id: string, at: string, outcome: "done" | "wont_do" = "done") {
  await setTodoState(BY_PLATFORM, id, "closed", outcome);
  await sql("UPDATE todos SET closed_at = ? WHERE id = ?", at, id);
}

describe("list_todos with closed_since", () => {
  it("lists exactly the todos closed in the window, newest-closed first, with closedAt and outcome", async () => {
    const { product, tools } = await aProduct();
    const before = await createTodo(product.id, "Closed the day before", BY_HUMAN);
    const first = await createTodo(product.id, "Closed first", BY_HUMAN);
    const second = await createTodo(product.id, "Closed second", BY_HUMAN);
    const after = await createTodo(product.id, "Closed on the end", BY_HUMAN);
    const open = await createTodo(product.id, "Still open", BY_HUMAN);
    await closedAt(before.id, "2026-11-17T23:59:59.999Z");
    await closedAt(first.id, "2026-11-18T00:00:00.000Z");
    await closedAt(second.id, "2026-11-19T12:00:00.000Z", "wont_do");
    await closedAt(after.id, "2026-11-20T00:00:00.000Z");

    const answer = await list(tools, { closed_since: "2026-11-18", until: "2026-11-20" });
    expect(answer.closed.map((r: { ref: string }) => r.ref)).toEqual([second.ref, first.ref]);
    expect(answer.closed[0]).toMatchObject({ outcome: "wont_do", closedAt: expect.stringMatching(/^2026-11-19T12:00:00/) });
    expect(answer.closed[1]).toMatchObject({ outcome: "done", closedAt: expect.stringMatching(/^2026-11-18T00:00:00/) });
    // A window answers the window alone.
    expect(answer).not.toHaveProperty("open");
    expect(answer).not.toHaveProperty("filed");
    expect(answer).not.toHaveProperty("closedCount");
    expect(JSON.stringify(answer)).not.toContain(open.ref);

    // Until is now unless given, so the one closed on the end comes in.
    const toNow = await list(tools, { closed_since: "2026-11-18T00:00:00Z" });
    expect(toNow.closed.map((r: { ref: string }) => r.ref)).toEqual([after.ref, second.ref, first.ref]);
  });

  it("refuses include_closed beside a window, until without a start, and a date it can't read", async () => {
    const { tools } = await aProduct();
    await expect(async () => run(tools, "list_todos", { closed_since: "2026-11-18", include_closed: true })).rejects.toThrow(WINDOW_WITH_CLOSED_REFUSAL);
    await expect(async () => run(tools, "list_todos", { until: "2026-11-18" })).rejects.toThrow(/needs closed_since or filed_since/);
    await expect(async () => run(tools, "list_todos", { filed_since: "last tuesday" })).rejects.toThrow(/ISO date or time/);
    await expect(async () => run(tools, "list_todos", { filed_since: "2026-11-20", until: "2026-11-18" })).rejects.toThrow(/must come before until/);
  });
});

describe("list_todos with filed_since", () => {
  it("lists exactly the todos filed in the window, open and closed, newest first, with createdAt and state", async () => {
    const { product, tools } = await aProduct();
    const early = await createTodo(product.id, "Filed before", BY_HUMAN);
    const open = await createTodo(product.id, "Filed and open", BY_HUMAN);
    const shut = await createTodo(product.id, "Filed and closed", BY_HUMAN);
    await sql("UPDATE todos SET created_at = ? WHERE id = ?", "2026-11-17T12:00:00.000Z", early.id);
    await sql("UPDATE todos SET created_at = ? WHERE id = ?", "2026-11-18T09:00:00.000Z", open.id);
    await sql("UPDATE todos SET created_at = ? WHERE id = ?", "2026-11-18T10:00:00.000Z", shut.id);
    await closedAt(shut.id, "2026-11-18T11:00:00.000Z");

    const answer = await list(tools, { filed_since: "2026-11-18", until: "2026-11-19" });
    expect(answer.filed.map((r: { ref: string }) => r.ref)).toEqual([shut.ref, open.ref]);
    expect(answer.filed[0]).toMatchObject({ state: "closed", outcome: "done", createdAt: expect.stringMatching(/^2026-11-18T10/), closedAt: expect.stringMatching(/^2026-11-18T11/) });
    expect(answer.filed[1]).toMatchObject({ state: "open", createdAt: expect.stringMatching(/^2026-11-18T09/) });
    expect(answer.filed[1]).not.toHaveProperty("outcome");
    expect(answer).not.toHaveProperty("closed");

    // Both at once give both lists.
    const both = await list(tools, { filed_since: "2026-11-18", closed_since: "2026-11-18", until: "2026-11-19" });
    expect(both.closed.map((r: { ref: string }) => r.ref)).toEqual([shut.ref]);
    expect(both.filed.map((r: { ref: string }) => r.ref)).toEqual([shut.ref, open.ref]);
  });

  it("says who filed each row, and the epic its filing recorded, leaving it out where none is recorded", async () => {
    const { product, tools } = await aProduct();
    const epic = await createEpic({ productId: product.id, title: "History by date", label: "history" });
    const exploration = await createSession("product", product.id, "Why the standup is hard");
    const byHand = await createTodo(product.id, "Filed by hand", BY_HUMAN);
    const explored = await createTodo(product.id, "Filed by an exploration", { creator: "agent", sessionId: exploration.id });
    const byLander = await createTodo(product.id, "Filed by the lander", { creator: "agent", part: "lander" });
    // A filing into an epic writes the epic in the filing's transaction, as add_todo does.
    const asExploration = await productTools(product.id, exploration.id);
    const filedIn = await run(asExploration, "add_todo", { title: "Filed into the epic by add_todo", body: "x", epic: epic.ref });
    const filedInRef = JSON.parse(filedIn).ref as string;
    // A todo filed before the history began has no filing entry.
    await sql("DELETE FROM todo_history WHERE todo_id = ? AND field = 'filed'", byHand.id);

    const rows = new Map(
      (await list(tools, { filed_since: "2000-01-01" })).filed.map((r: { ref: string }) => [r.ref, r]),
    ) as Map<string, Record<string, unknown>>;
    expect(rows.get(byHand.ref)).toMatchObject({ filedBy: "person" });
    expect(rows.get(byHand.ref)).not.toHaveProperty("inEpicWhenFiled");
    expect(rows.get(explored.ref)).toMatchObject({ filedBy: "exploration", inEpicWhenFiled: false });
    expect(rows.get(byLander.ref)).toMatchObject({ filedBy: "the lander", inEpicWhenFiled: false });
    expect(rows.get(filedInRef)).toMatchObject({ inEpicWhenFiled: epic.ref, epic: epic.ref });
  });

  it("reads a recovered filing's epic by the ref its add_todo call gave", async () => {
    const { product, tools } = await aProduct();
    const old = await createTodo(product.id, "Filed before the history", BY_HUMAN);
    await sql("DELETE FROM todo_history WHERE todo_id = ? AND field = 'filed'", old.id);
    await sql(
      "INSERT INTO todo_history (todo_id, field, after, by_kind) VALUES (?, 'filed', ?::jsonb, 'session')",
      old.id,
      JSON.stringify({ title: "Filed before the history", epic: "FIX-9", recovered: { session: "s", seq: 1, tool_use_id: "t" } }),
    );
    const row = (await list(tools, { filed_since: "2000-01-01" })).filed.find((r: { ref: string }) => r.ref === old.ref);
    expect(row.inEpicWhenFiled).toBe("FIX-9");
  });
});

describe("filerKind", () => {
  const session = (altitude: HarnessSession["altitude"], job: SessionJob) => ({ id: `${altitude}-${job}`, altitude, job }) as HarnessSession;
  const bySession = (s: HarnessSession) => filerKind({ creator: "agent", creatorSessionId: s.id, filerPart: null }, new Map([[s.id, s]]));

  it("names every kind of filer", () => {
    expect(filerKind({ creator: "human", creatorSessionId: null, filerPart: null }, new Map())).toBe("person");
    expect(bySession(session("product", "explore"))).toBe("exploration");
    expect(bySession(session("client", "explore"))).toBe("exploration");
    expect(bySession(session("product", "product_manager"))).toBe("product manager");
    expect(bySession(session("todo", "do"))).toBe("Do");
    expect(bySession(session("product", "verify"))).toBe("Verify");
    expect(bySession(session("product", "tech_lead"))).toBe("tech lead");
    expect(bySession(session("product", "ops_manager"))).toBe("ops manager");
    expect(bySession(session("product", "architecture"))).toBe("codebase pass");
    expect(bySession(session("product", "ux"))).toBe("UX pass");
    for (const part of Object.keys(FILING_PART_LABEL) as TodoFilingPart[]) {
      expect(filerKind({ creator: "agent", creatorSessionId: null, filerPart: part }, new Map())).toBe(FILING_PART_LABEL[part]);
    }
    // A session afk no longer holds, or one that filed from outside.
    expect(filerKind({ creator: "agent", creatorSessionId: "gone", filerPart: null }, new Map())).toBe("agent");
    expect(filerKind({ creator: "agent", creatorSessionId: null, filerPart: null }, new Map())).toBe("agent");
    // Nothing recorded, nothing said.
    expect(filerKind({ creator: null, creatorSessionId: null, filerPart: null }, new Map())).toBeUndefined();
  });
});

/**
 * The backticked words of a description from just after `after` to the next
 * ";", in a set: the values a list in the description names.
 */
function wordsBetween(description: string, after: string): Set<string> {
  const start = description.indexOf(after);
  expect(start, `the description says ${after}`).toBeGreaterThanOrEqual(0);
  const from = start + after.length;
  const span = description.slice(from, description.indexOf(";", from));
  return new Set([...span.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
}

describe("list_todos' description", () => {
  // Pinned both ways (AFK-10451): a noun a table adds, renames or drops
  // fails here, and so does a word the description adds of its own.
  it("names exactly the filedBy values filerKind can answer", async () => {
    const { tools } = await aProduct();
    const description = tools.find((t) => t.name === "list_todos")!.description;
    const served = [
      "person",
      "agent",
      ...Object.values(JOB_PROFILE).map((p) => p.noun),
      ...Object.values(CLIENT_JOB_PROFILE).map((p) => p.noun),
      ...Object.values(FILING_PART_LABEL),
    ];
    expect([...wordsBetween(description, "`filedBy`:")].sort()).toEqual([...new Set(served)].sort());
  });

  it("names exactly the stage values, every Activity column but done", async () => {
    const { tools } = await aProduct();
    const description = tools.find((t) => t.name === "list_todos")!.description;
    const columns = ACTIVITY_COLUMNS.filter((c) => c !== "done");
    expect([...wordsBetween(description, "`stage`, its column there:")].sort()).toEqual([...columns].sort());
  });
});

describe("windowOf", () => {
  it("reads a bare date as 00:00 UTC, a time with no zone as UTC, and ends at now unless told", () => {
    const now = Date.parse("2026-11-25T12:00:00Z");
    expect(windowOf({}, now)).toBeNull();
    expect(windowOf({ closed_since: "2026-11-18" }, now)).toEqual({ closedSince: Date.parse("2026-11-18T00:00:00Z"), filedSince: null, until: now });
    expect(windowOf({ filed_since: "2026-11-18T09:30", until: "2026-11-19T01:00:00+01:00" }, now)).toEqual({
      closedSince: null,
      filedSince: Date.parse("2026-11-18T09:30:00Z"),
      until: Date.parse("2026-11-19T00:00:00Z"),
    });
  });
});

describe("list_todos' closed rows and Activity rows", () => {
  it("gives every closed row closedAt when closed rows are listed", async () => {
    const { product, tools } = await aProduct();
    const shut = await createTodo(product.id, "Closed", BY_HUMAN);
    await closedAt(shut.id, "2026-11-18T11:00:00.000Z");
    const answer = await list(tools, { include_closed: true });
    expect(answer.closed[0]).toMatchObject({ ref: shut.ref, outcome: "done", closedAt: expect.stringMatching(/^2026-11-18T11/) });
  });

  it("gives an open row on Activity its column as stage, and a parked Do's row no inFlight", async () => {
    const { product, tools } = await aProduct();
    const parked = await createTodo(product.id, "Parked on the clock", BY_HUMAN);
    const nothing = await createTodo(product.id, "On Activity with nothing waking it", BY_HUMAN);
    const off = await createTodo(product.id, "Off Activity", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    await setTodoRest(BY_PLATFORM, parked.id, { at: "2999-01-01T09:00:00.000Z", why: "DNS settling", for: "blocked" });
    await setTodoOnActivity(BY_PLATFORM, nothing.id, true);
    const rows = new Map((await list(tools)).open.map((r: { ref: string }) => [r.ref, r])) as Map<string, Record<string, unknown>>;
    expect(rows.get(parked.ref)).toMatchObject({ stage: "blocked" });
    expect(rows.get(parked.ref)).not.toHaveProperty("inFlight");
    expect(rows.get(nothing.ref)).toMatchObject({ stage: "needs_you" });
    expect(rows.get(off.ref)).not.toHaveProperty("stage");
  });

  it("keeps the default answer's fields as they were, apart from stage and closedAt", async () => {
    const { product, tools } = await aProduct();
    const open = await createTodo(product.id, "Open", BY_HUMAN);
    const shut = await createTodo(product.id, "Closed", BY_HUMAN);
    await closedAt(shut.id, "2026-11-18T11:00:00.000Z");
    const answer = await list(tools);
    expect(Object.keys(answer)).toEqual(["open", "closedCount"]);
    expect(answer.open).toEqual([{ ref: open.ref, id: open.id, title: "Open" }]);
    expect(answer.closedCount).toBe(1);
    expect(Object.keys((await list(tools, { include_closed: true })).closed[0]).sort()).toEqual(["closedAt", "id", "outcome", "ref", "title"]);
  });
});
