import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createEpic, setEpicAcceptance, setTodoEpic } from "./store/bound/epics";
import { recordJourneyRuns } from "./store/bound/journey-runs";
import { addJourney } from "./store/bound/journeys";
import { createLanding, updateLanding } from "./store/bound/landings";
import { signInPerson } from "./store/bound/people";
import { createProduct, setTodoAcceptance, setTodoOnActivity } from "./store/bound/products";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { readJourneyPage, readJourneys } from "./journeys-read";
import type { Connection } from "./store";

/*
 * The Journeys pages' reads (AFK-1856): where each journey stands, what
 * changed it, and its acceptances. A journey's state is written by the lander
 * (AFK-1852) and an acceptance by a person's Accept (AFK-1862), so the test
 * mostly writes both straight into the store.
 */

const conn = () => (globalThis as unknown as { __afkConnection: Connection }).__afkConnection;

async function complete(journeyId: string) {
  await conn().db.prepare("UPDATE journeys SET state = 'complete' WHERE id = ?").run(journeyId);
}

async function accepted(journeyId: string, at: string) {
  const person = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Avery Quinn" });
  await conn()
    .db.prepare("INSERT INTO journey_acceptances (id, journey_id, version, recording, person_id, accepted_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), journeyId, "0.1.540", null, person.id, at);
}

async function naming(productId: string, title: string, journeyRef: string) {
  const todo = await createTodo(productId, title, BY_HUMAN);
  await setTodoAcceptance(BY_PLATFORM, todo.id, `1. It works.\nJourney: ${journeyRef}, from the prompt to the filed todo`);
  return todo;
}

describe("the Journeys pages' reads", () => {
  it("says where each journey stands, and what changed it", async () => {
    const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
    const add = (title: string, roles: string[]) => addJourney({ productId: product.id, title, roles, why: "It matters." });
    const building = await add("A guest orders", ["Guest"]);
    const fresh = await add("A kitchen keeps its zone", ["Kitchen", "Manager", "Server"]);
    const settled = await add("Prices reach the till", ["Manager", "Server"]);
    const changed = await add("Options change from a phone", ["Manager"]);
    for (const j of [fresh, settled, changed]) await complete(j.id);

    // Building's todo is on Activity: it builds it.
    const builds = await naming(product.id, "Build the guest's order", building.ref);
    await setTodoOnActivity(BY_PLATFORM, builds.id, true);
    // Settled was accepted after its one todo landed.
    const landed = await naming(product.id, "The size sheet shows the band", settled.ref);
    await setTodoState(BY_PLATFORM, landed.id, "closed", "done");
    await accepted(settled.id, new Date(Date.now() + 60_000).toISOString());
    // Changed was accepted, then a todo naming it through its epic closed, and another is in flight.
    await accepted(changed.id, new Date(Date.now() - 3_600_000).toISOString());
    const epic = await createEpic({ productId: product.id, title: "Options" });
    await setEpicAcceptance(epic.id, `1. Options work.\nJourney: ${changed.ref}`);
    const member = await createTodo(product.id, "A set takes more than one choice", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await setTodoState(BY_PLATFORM, member.id, "closed", "done");
    const next = await naming(product.id, "A Yes / no turned off is named", changed.ref);
    await setTodoOnActivity(BY_PLATFORM, next.id, true);
    // A todo closed as won't do changed nothing; one naming it in prose alone names nothing.
    const dropped = await naming(product.id, "Dropped", changed.ref);
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    const prose = await createTodo(product.id, "Prose", BY_HUMAN);
    await setTodoAcceptance(BY_PLATFORM, prose.id, `1. Unlike ${changed.ref}, this changes nothing.\nNo journey: a build change`);

    const page = (await readJourneys(product.id))!;
    const row = (ref: string) => page.journeys.find((j) => j.ref === ref)!;
    expect(row(building.ref).standing).toEqual({ kind: "being_built" });
    expect(row(building.ref).inFlight).toBe(1);
    expect(row(building.ref).lastChange).toMatchObject({ ref: builds.ref, inFlight: true });
    expect(row(fresh.ref).standing).toEqual({ kind: "complete" });
    expect(row(fresh.ref).roles).toEqual(["Kitchen", "Manager", "Server"]);
    expect(row(settled.ref).standing.kind).toBe("accepted");
    // No repo's main declares it, so nothing changed it as production's gate reads it (AFK-3754): the todos naming it are listed, and it reads accepted.
    // A change that does, read against the gate's line, is journeys-gates.test.ts's.
    expect(row(changed.ref).standing.kind).toBe("accepted");
    expect(row(changed.ref).inFlight).toBe(1);
    // No checkout: nothing declared, once read.
    expect(row(fresh.ref).runsOn).toEqual([]);

    // Settled's test passed only on a retry at a landing that landed: its newest result on main.
    const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: landed.ref, branch: "b", headSha: "a".repeat(40) });
    await recordJourneyRuns(product.id, landing.id, "a".repeat(40), [{ ref: settled.ref, check: "e2e", result: "flaky" }]);
    await updateLanding(landing.id, { state: "landed", landedSha: "a".repeat(40) });
    const again = (await readJourneys(product.id))!;
    expect(again.journeys.find((j) => j.ref === settled.ref)!.retried).toBe(true);
    expect(again.journeys.find((j) => j.ref === changed.ref)!.retried).toBe(false);
    const settledPage = (await readJourneyPage(product.id, settled.ref))!;
    expect(settledPage.runs).toEqual([expect.objectContaining({ todoRef: landed.ref, result: "flaky", check: "e2e", landed: true })]);

    const changedPage = (await readJourneyPage(product.id, changed.ref.toLowerCase()))!;
    expect(changedPage.changes.map((c) => c.ref)).toEqual([next.ref, member.ref]);
    expect(changedPage.acceptances).toEqual([expect.objectContaining({ version: "0.1.540", by: "Avery Quinn" })]);
    expect(changedPage.declared).toBeNull();
  });

  it("lists the steps of its newest run on main, and links its open fix todo (AFK-3504)", async () => {
    const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
    const j = await addJourney({ productId: product.id, title: "A guest orders", roles: ["Guest"], why: "It matters." });
    await complete(j.id);
    expect(await readJourneyPage(product.id, j.ref)).toMatchObject({ steps: null, fix: null, retried: false });

    const fix = await createTodo(product.id, "order.spec.ts › places an order passes only on a retry", BY_HUMAN);
    const run = async (sha: string, result: "passed" | "flaky", steps: string[] | null, landed: boolean, fixRef: string | null = null) => {
      const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "s", branch: sha, headSha: sha.repeat(40) });
      await recordJourneyRuns(product.id, landing.id, sha.repeat(40), [{ ref: j.ref, check: "e2e", result, steps, fix: fixRef }]);
      if (landed) await updateLanding(landing.id, { state: "landed", landedSha: sha.repeat(40) });
      return landing;
    };
    await run("a", "passed", ["Opens the menu", "Orders"], true);
    // A landing that didn't land is never main's.
    await run("b", "passed", ["Not main's"], false);
    expect((await readJourneyPage(product.id, j.ref))!.steps).toEqual(["Opens the menu", "Orders"]);

    await new Promise((r) => setTimeout(r, 5));
    await run("c", "flaky", ["Opens the menu", "Orders", "Pays"], true, fix.ref);
    const page = (await readJourneyPage(product.id, j.ref))!;
    expect(page).toMatchObject({ steps: ["Opens the menu", "Orders", "Pays"], retried: true, fix: fix.ref });
    expect((await readJourneys(product.id))!.journeys[0]).toMatchObject({ retried: true, fix: fix.ref });

    // Only the page reads the steps; the list, on every nudge, reads none (AFK-3539).
    const prepare = vi.spyOn(conn().db, "prepare");
    try {
      const readsSteps = () => prepare.mock.calls.some(([sql]) => String(sql).includes("r.steps"));
      await readJourneys(product.id);
      expect(readsSteps()).toBe(false);
      await readJourneyPage(product.id, j.ref);
      expect(readsSteps()).toBe(true);
    } finally {
      prepare.mockRestore();
    }

    // Once its fix todo closes, it is passed on a retry with no link.
    await setTodoState(BY_PLATFORM, fix.id, "closed", "done");
    expect(await readJourneyPage(product.id, j.ref)).toMatchObject({ retried: true, fix: null });
  });

  it("finds no journey of another product by its ref", async () => {
    const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
    const other = await createProduct(`other-${Math.random().toString(36).slice(2, 8)}`);
    const j = await addJourney({ productId: product.id, title: "A guest orders", roles: ["Guest"], why: "It matters." });
    expect(await readJourneyPage(other.id, j.ref)).toBeNull();
    expect(await readJourneyPage(product.id, j.ref)).not.toBeNull();
  });
  it("reads a recording waiting for you, set step by step against the one last accepted (AFK-1862)", async () => {
    const { acceptJourneyRecording } = await import("./store/bound/journey-answers");
const { endRecording, markJourneysChanged, openRecordings, startRecording } = await import("./store/bound/journey-recordings");
    const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
    const j = await addJourney({ productId: product.id, title: "Options change from a phone", roles: ["Manager"], why: "It matters." });
    await complete(j.id);
    const record = async (sha: string, steps: string[]) => {
      await markJourneysChanged(product.id, "app", [{ ref: j.ref, reason: "its test changed" }]);
      const open = (await openRecordings()).find((r) => r.journeyId === j.id && r.state === "waiting")!;
      await startRecording(open.id, sha);
      await endRecording(open.id, { state: "recorded", file: "c.mp4", durationMs: 9_000, steps: steps.map((title, i) => ({ title, offsetMs: i * 1000 })) });
      return open.id;
    };
    const person = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Avery Quinn" });
    const first = await record("a".repeat(40), ["Open options", "Take Oat off Milk"]);
    expect((await readJourneys(product.id))!.journeys[0].standing.kind).toBe("waiting");
    const fresh = (await readJourneyPage(product.id, j.ref))!;
    expect(fresh.review).toMatchObject({ recording: first, marks: [null, null], accepted: null, answered: null, redirectTo: "exploration" });

    await acceptJourneyRecording({ journeyId: j.id, version: "a".repeat(40), recording: first, personId: person.id });
    expect((await readJourneys(product.id))!.journeys[0].standing.kind).toBe("accepted");
    expect((await readJourneyPage(product.id, j.ref))!.review!.answered).toMatchObject({ how: "accepted", by: "Avery Quinn" });

    await new Promise((r) => setTimeout(r, 5));
    await record("b".repeat(40), ["Open options", "Let Milk take more than one", "Ring Oat and Extra hot"]);
    const again = (await readJourneyPage(product.id, j.ref))!;
    expect(again.standing.kind).toBe("waiting");
    expect(again.review).toMatchObject({ marks: [null, "changed", "added"], accepted: { by: "Avery Quinn" }, answered: null });
  });
});
