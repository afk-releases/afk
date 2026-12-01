// The record's retention (AFK-1063): unset keeps everything; set, the sweep
// drops whole months of session events before its cutoff and the CLI logs of
// sessions that can't be revived, and a shortening on a hub waits for a
// Guardrail approver other than its asker.

import { utimes } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct } from "./store/bound/products";
import { listEventMonths } from "./store/bound/retention";
import { addGroupMapping } from "./store/bound/roles";
import { createSession } from "./store/bound/sessions";
import { connection } from "./store/bound/connection";
import { addClickOpPress, getClickOpRun, startClickOpRun, updateClickOpRun } from "./store/bound/click-op-runs";
import { deleteSetting, getSetting, setSetting } from "./store/bound/settings";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { listTranscripts, saveTranscript } from "./cells/transcripts";
import { answerHeld, setRecordRetention } from "./held-settings";
import { signInOnHub } from "./hub-sign-in";
import { RETENTION_SETTING, gatewayRetentionBefore, retentionCutoff, retentionMonthsOf, sweepRecord } from "./retention";

afterEach(async () => {
  await deleteSetting(RETENTION_SETTING);
  vi.unstubAllEnvs();
});

describe("the setting", () => {
  it("reads 3 to 120 months, and anything else as keep everything", () => {
    expect(retentionMonthsOf(null)).toBeNull();
    expect(retentionMonthsOf("keep")).toBeNull();
    expect(retentionMonthsOf("2")).toBeNull();
    expect(retentionMonthsOf("3")).toBe(3);
    expect(retentionMonthsOf("121")).toBeNull();
  });

  it("keeps this month and the N before it", () => {
    expect(retentionCutoff(3, new Date("2026-10-19T12:00:00Z")).toISOString()).toBe("2026-07-01T00:00:00.000Z");
    expect(retentionCutoff(12, new Date("2026-01-05T00:00:00Z")).toISOString()).toBe("2025-01-01T00:00:00.000Z");
  });

  it("never cuts the gateway log inside 90 days", async () => {
    const now = new Date("2026-10-19T00:00:00Z");
    expect(await gatewayRetentionBefore(now)).toBeNull();
    await setSetting(RETENTION_SETTING, "3");
    expect((await gatewayRetentionBefore(now))!.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    await setSetting(RETENTION_SETTING, "120");
    expect((await gatewayRetentionBefore(now))!.toISOString()).toBe("2016-10-01T00:00:00.000Z");
  });
});

describe("the sweep", () => {

  it("drops nothing while the setting is unset", async () => {
    const before = (await listEventMonths()).map((m) => m.name);
    const swept = await sweepRecord(new Date(Date.now() + 5 * 365 * 24 * 3600_000));
    expect(swept).toEqual({ months: null, dropped: [], transcripts: 0, outputs: 0 });
    expect((await listEventMonths()).map((m) => m.name)).toEqual(before);
  });

  it("drops the months that ended before its cutoff and keeps the rest", async () => {
    // Read from the store, not the clock: under a moved clock the store holds the
    // months it made at the real one too (AFK-11889's clock-skew run).
    const before = await listEventMonths();
    const oldest = new Date(before[0].from);
    // Four months on from the oldest, keeping 3: the oldest ended before the cutoff, the rest didn't.
    const later = new Date(Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth() + 4, 10));
    await setSetting(RETENTION_SETTING, "3");
    const swept = await sweepRecord(later);
    expect(swept.dropped).toEqual([before[0].name]);
    expect((await listEventMonths()).map((m) => m.name)).toEqual(before.slice(1).map((m) => m.name));
    expect(before.length).toBeGreaterThan(1);
  });

  it("deletes only the old CLI logs of sessions that can't be revived", async () => {
    const product = await createProduct(`Retention ${Math.random()}`);
    const closed = await createTodo(product.id, "closed", BY_HUMAN);
    const open = await createTodo(product.id, "parked", BY_HUMAN);
    const closedDo = await createSession("todo", closed.id, "Do", "do");
    const parkedDo = await createSession("todo", open.id, "Do", "do");
    const exploration = await createSession("product", product.id, "Explore");
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    const gone = `gone-${Math.random().toString(36).slice(2)}`;
    const old = new Date("2020-01-01T00:00:00Z");
    const ids = { closedDo: closedDo.id, parkedDo: parkedDo.id, exploration: exploration.id, gone };
    for (const id of Object.values(ids)) {
      const cli = randomUUID();
      await saveTranscript(id, cli, Buffer.from("{}\n"));
      const file = (await listTranscripts()).find((t) => t.sessionId === id)!;
      expect(file).toBeTruthy();
      const { CELLS_ROOT } = await import("./repo-path");
      await utimes(`${CELLS_ROOT}/transcripts/${id}/${cli}.jsonl`, old, old);
    }
    await setSetting(RETENTION_SETTING, "3");
    await sweepRecord();
    const kept = new Set((await listTranscripts()).map((t) => t.sessionId));
    expect(kept.has(ids.parkedDo)).toBe(true);
    expect(kept.has(ids.exploration)).toBe(true);
    expect(kept.has(ids.closedDo)).toBe(false);
    expect(kept.has(ids.gone)).toBe(false);
  });

  it("blanks the output kept on a click op run that ended before its cutoff, and keeps a newer run's (AFK-11889)", async () => {
    const product = await createProduct(`Retention ${Math.random()}`);
    const run = async (output: string, ended: boolean) => {
      const todo = await createTodo(product.id, "click op", BY_HUMAN);
      const r = (await startClickOpRun(todo.id, { id: "p-jo", name: "Jo Park" }))!;
      await updateClickOpRun(r.id, ended ? { state: "done", result: "done", output, ended: true } : { state: "doing", output });
      return r.id;
    };
    const old = await run("old lines", true);
    const newer = await run("newer lines", true);
    const going = await run("going lines", false);
    await addClickOpPress(old, { kind: "signed_in", line: "signed in" });
    await connection.db.prepare("UPDATE click_op_runs SET ended_at = '2026-01-15T00:00:00Z' WHERE id = ?").run(old);

    await setSetting(RETENTION_SETTING, "3");
    const swept = await sweepRecord(new Date("2026-11-30T12:00:00Z"));
    expect(swept.outputs).toBe(1);
    expect(await getClickOpRun(old)).toMatchObject({ state: "done", result: "done", output: null, endedAt: "2026-01-15T00:00:00.000Z" });
    expect((await getClickOpRun(old))?.presses.map((p) => p.line)).toEqual(["signed in"]);
    expect((await getClickOpRun(newer))?.output).toBe("newer lines");
    expect((await getClickOpRun(going))?.output).toBe("going lines");
  });
});

describe("setting it", () => {
  it("is written at once on a Mac", async () => {
    expect(await setRecordRetention(6, null)).toEqual({ kind: "retained", months: 6 });
    expect(await getSetting(RETENTION_SETTING)).toBe("6");
    expect(await setRecordRetention(null, null)).toEqual({ kind: "retained", months: null });
    expect(await getSetting(RETENTION_SETTING)).toBeNull();
    expect((await setRecordRetention(2, null)).kind).toBe("error");
  });

  it("waits on a hub for another Guardrail approver to keep less, and keeps more at once", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
    const guard = `afk-guard-${Math.random().toString(36).slice(2)}`;
    await addGroupMapping({ value: guard, scope: { kind: "all" }, role: "guardrail", by: null });
    const sign = (subject: string, name: string) => signInOnHub({ issuer: iss, subject, name, email: null, groups: [guard], signedInAt: new Date().toISOString() });
    const avery = await sign("avery", "Avery Quinn");
    const jo = await sign("jo", "Jo Bell");

    const asked = await setRecordRetention(12, avery);
    expect(asked.kind).toBe("held");
    expect(await getSetting(RETENTION_SETTING)).toBeNull();
    const held = (asked as { held: { id: string } }).held;
    expect((await answerHeld(held.id, avery, true, null)).kind).toBe("refused");
    expect((await answerHeld(held.id, jo, true, null)).kind).toBe("settled");
    expect(await getSetting(RETENTION_SETTING)).toBe("12");

    expect(await setRecordRetention(24, avery)).toEqual({ kind: "retained", months: 24 });
    expect(await getSetting(RETENTION_SETTING)).toBe("24");
    expect((await setRecordRetention(6, avery)).kind).toBe("held");
  });
});
