import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { connection } from "@/lib/store/bound/connection";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct, createProductRepo, todosByIds } from "@/lib/store/bound/products";
import { finishCheckRun, recordCheckReadings, startCheckRun } from "@/lib/store/bound/landings";
import { appendSessionEvent, createSession, sessionsByIds } from "@/lib/store/bound/sessions";
import { recordSpend, spendLines } from "@/lib/store/bound/spend";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { HarnessTool, TextTool } from "../harness-tool";
import { todoDocsTools } from "./docs";
import { listExplorationsTools } from "./explorations-list";
import { readingsTools } from "./readings";
import { spendTools } from "./spend";
import { windowInstant } from "./window-instant";

/**
 * The five tools that read a product's history by date (AFK-10471, AFK-10536) read one
 * window time as one instant, whatever zone the server runs in: a time with
 * no zone is UTC, and a bare date 00:00 UTC. Each runs here in a zone west
 * of UTC and one east of it, since the lander's check pods run in UTC,
 * where any reading agrees. Every row sits a minute either side of 09:00
 * UTC, which the server's own zone would put on the wrong side.
 */

const SINCE = "2026-07-01T09:00";
const UNTIL = "2026-07-02";
const EARLY = "2026-07-01T08:59:00.000Z";
const LATE = "2026-07-01T10:00:00.000Z";
const NOT_A_TIME = /must be an ISO date or time, such as 2026-11-18 or 2026-11-18T09:30:00Z, not "last tuesday"/;

const sql = (text: string, ...args: unknown[]) => connection.db.prepare(text).run(...args);

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

const call = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await tool(tools, name).run(args as never));

let n = 0;

async function aProduct() {
  const client = await createClient(`Zones ${++n}`);
  return createProduct(`Zones product ${n}`, { clientId: client.id });
}

for (const zone of ["America/New_York", "Asia/Kolkata"]) {
  describe(`the history-by-date tools in ${zone}`, () => {
    const was = process.env.TZ;
    beforeEach(() => {
      process.env.TZ = zone;
    });
    afterEach(() => {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    });

    it("runs in that zone, where a time with no zone isn't UTC", () => {
      expect(new Date(SINCE).toISOString()).not.toBe("2026-07-01T09:00:00.000Z");
      expect(windowInstant(SINCE, "since")).toBe(Date.parse("2026-07-01T09:00:00Z"));
      expect(windowInstant("2026-07-01", "since")).toBe(Date.parse("2026-07-01T00:00:00Z"));
    });

    it("list_todos reads the window's start as 09:00 UTC", async () => {
      const product = await aProduct();
      const tools = await productTools(product.id, "some-session-id");
      const early = await createTodo(product.id, "Closed a minute early", BY_HUMAN);
      const late = await createTodo(product.id, "Closed an hour late", BY_HUMAN);
      for (const [todo, at] of [[early, EARLY], [late, LATE]] as const) {
        await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
        await sql("UPDATE todos SET closed_at = ? WHERE id = ?", at, todo.id);
      }
      const answer = await call(tools, "list_todos", { closed_since: SINCE, until: UNTIL });
      expect(answer.closed.map((r: { ref: string }) => r.ref)).toEqual([late.ref]);
      await expect(async () => tool(tools, "list_todos").run({ closed_since: "last tuesday" } as never)).rejects.toThrow(NOT_A_TIME);
    });

    it("doc_history reads the window's start as 09:00 UTC, and a bare date as 00:00 UTC", async () => {
      const product = await aProduct();
      const todo = await createTodo(product.id, "Change the docs", BY_HUMAN);
      const session = await createSession("todo", todo.id, "Do");
      const tools = await todoDocsTools(product.id, todo.id, session.id);
      const early = await createDoc({ productId: product.id }, "Early", "a", "", session.id);
      const late = await createDoc({ productId: product.id }, "Late", "b", "", session.id);
      await sql("UPDATE document_versions SET at = ?::timestamptz WHERE document_id = ?", EARLY, early.id);
      await sql("UPDATE document_versions SET at = ?::timestamptz WHERE document_id = ?", LATE, late.id);

      const window = await call(tools, "doc_history", { since: SINCE, until: UNTIL });
      expect(window).toMatchObject({ since: "2026-07-01T09:00:00.000Z", until: "2026-07-02T00:00:00.000Z" });
      expect(window.versions.map((v: { documentId: string }) => v.documentId)).toEqual([late.id]);
      await expect(tool(tools, "doc_history").run({ since: "last tuesday" } as never)).rejects.toThrow(NOT_A_TIME);
    });

    it("read_spend reads the window's start as 09:00 UTC, and a bare date as 00:00 UTC", async () => {
      const product = await aProduct();
      const explorer = await createSession("product", product.id, "An exploration");
      const [spend] = spendTools({ productId: product.id, sessionId: explorer.id }, { spendLines, todosByIds, sessionsByIds, now: () => Date.parse("2026-07-03T00:00:00Z") });
      const doer = await createSession("todo", (await createTodo(product.id, "Spent on", BY_HUMAN)).id, "Do", "do");
      await recordSpend({ source: "session", accountId: "default", sessionId: doer.id, costUsd: 1, at: EARLY });
      await recordSpend({ source: "session", accountId: "default", sessionId: doer.id, costUsd: 2, at: LATE });

      const out = JSON.parse(await (spend as TextTool).run({ since: SINCE, until: UNTIL } as never));
      expect(out).toMatchObject({ since: "2026-07-01T09:00:00.000Z", until: "2026-07-02T00:00:00.000Z", totalUsd: 2 });
      await expect((spend as TextTool).run({ since: "last tuesday" } as never)).rejects.toThrow(NOT_A_TIME);
    });

    it("list_explorations takes a time with no zone as UTC, and a bare date as 00:00 UTC", async () => {
      const product = await aProduct();
      const reader = await createSession("product", product.id, "the reader");
      const born = async (title: string, at: string) => {
        const x = await createSession("product", product.id, title);
        await appendSessionEvent(x.id, "user_input", { text: title });
        await sql("UPDATE sessions SET created_at = ? WHERE id = ?", at, x.id);
        await sql("UPDATE exploration_standings SET created_at = ? WHERE session_id = ?", at, x.id);
        return x;
      };
      await born("born a minute early", EARLY);
      await born("born an hour late", LATE);
      const [list] = listExplorationsTools({ productId: product.id, sessionId: reader.id });

      // Born before `until`, and active since `since`: only the one born before 09:00 UTC.
      const out = JSON.parse(await (list as TextTool).run({ since: "2026-07-01", until: SINCE } as never));
      expect(out.explorations.map((x: { title: string }) => x.title)).toEqual(["born a minute early"]);
      await expect((list as TextTool).run({ since: "last tuesday" } as never)).rejects.toThrow(NOT_A_TIME);
    });

    it("read_readings reads since as 09:00 UTC, and a bare date as 00:00 UTC", async () => {
      const product = await aProduct();
      await createProductRepo(product.id, "app");
      for (const [sha, at] of [["early", EARLY], ["late", LATE]]) {
        const r = await startCheckRun({ productId: product.id, repoName: "app", landingId: null, name: "gate", trigger: "schedule", sha });
        await finishCheckRun(r.id, "passed", "ok", null, at);
        await recordCheckReadings(r.id, { readings: [{ name: "figure", value: 1, unit: null, target: null, better: null }] });
      }
      const explorer = await createSession("product", product.id, "An exploration");
      const [readings] = readingsTools({ productId: product.id, sessionId: explorer.id });

      const out = JSON.parse(await (readings as TextTool).run({ since: SINCE } as never));
      expect(out.since).toBe("2026-07-01T09:00:00.000Z");
      expect(out.checks[0].atSince).toMatchObject({ sha: "early" });
      expect(JSON.parse(await (readings as TextTool).run({ since: "2026-07-01" } as never)).since).toBe("2026-07-01T00:00:00.000Z");
      await expect((readings as TextTool).run({ since: "last tuesday" } as never)).rejects.toThrow(NOT_A_TIME);
    });
  });
}
