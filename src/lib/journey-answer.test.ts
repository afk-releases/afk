import { describe, expect, it } from "vitest";
import { listDecisions } from "./store/bound/audit";
import { journeysWaiting, redirectsOf } from "./store/bound/journey-answers";
import { endRecording, markJourneysChanged, openRecordings, startRecording } from "./store/bound/journey-recordings";
import { completeJourneys } from "./store/bound/journey-runs";
import { acceptancesOf, addJourney } from "./store/bound/journeys";
import { createProduct, setProductRole } from "./store/bound/products";
import { acceptAsPerson, redirectAsPerson, type JourneyWorld } from "./journey-answer";
import type { JourneyRedirectSaid } from "./wakes";

/**
 * A person's answers to a changed journey (AFK-1862): Accept records the
 * recording watched and its commit as the version seen, and Redirect at a step
 * carries the words to the product manager where it is on, and otherwise
 * starts an exploration. Either takes the journey out of Needs you until it
 * is recorded again.
 */

const STEPS = [
  { title: "Phone: the manager takes Oat off Milk", offsetMs: 0 },
  { title: "Till: Sam rings a Flat White", offsetMs: 4_000 },
];

async function recorded(journeyId: string, productId: string, ref: string, sha: string) {
  await markJourneysChanged(productId, "app", [{ ref, reason: `its test changed (${sha})` }]);
  const open = (await openRecordings()).find((r) => r.journeyId === journeyId && r.state === "waiting")!;
  expect(await startRecording(open.id, sha)).toBe(true);
  await endRecording(open.id, { state: "recorded", file: `${open.id}.mp4`, durationMs: 9_000, steps: STEPS });
  return open.id;
}

async function changedJourney() {
  const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  const j = await addJourney({ productId: product.id, title: "Options changed from a phone", roles: ["Manager", "Server"], why: "Menus change mid-service." });
  await completeJourneys(product.id, [j.ref]);
  const first = await recorded(j.id, product.id, j.ref, "a".repeat(40));
  return { product, j, first };
}

function scripted() {
  const told: { productId: string; said: JourneyRedirectSaid }[] = [];
  const started: { productId: string; said: JourneyRedirectSaid; title: string }[] = [];
  const world: JourneyWorld = {
    tellManager: async (productId, _key, said) => {
      told.push({ productId, said });
      return "wake";
    },
    startExploration: async (productId, said, title) => {
      started.push({ productId, said, title });
      return "exploration-1";
    },
  };
  return { world, told, started };
}

const person = { by: { id: "p-avery", name: "Avery Quinn" }, as: "person:p-avery" };

describe("a changed journey waits on a person", () => {
  it("is waiting once recorded, and again on the next recording after an Accept", async () => {
    const { product, j, first } = await changedJourney();
    const waiting = await journeysWaiting([product.id]);
    expect(waiting.map((w) => [w.journeyId, w.recording, w.sha])).toEqual([[j.id, first, "a".repeat(40)]]);

    expect(await acceptAsPerson(product.id, j.ref, first, person)).toEqual({ ok: true, ref: j.ref });
    expect(await journeysWaiting([product.id])).toEqual([]);
    const [a] = await acceptancesOf([j.id]);
    expect([a.version, a.recording, a.personId]).toEqual(["a".repeat(40), first, "p-avery"]);
    expect((await listDecisions({ productId: product.id })).map((d) => [d.kind, d.on])).toContainEqual(["journey", j.ref]);

    const second = await recorded(j.id, product.id, j.ref, "b".repeat(40));
    const again = await journeysWaiting([product.id]);
    expect(again.map((w) => [w.journeyId, w.recording])).toEqual([[j.id, second]]);
  });

  it("refuses an Accept of a recording that is no longer the newest, or one already accepted", async () => {
    const { product, j, first } = await changedJourney();
    const second = await recorded(j.id, product.id, j.ref, "b".repeat(40));
    const stale = await acceptAsPerson(product.id, j.ref, first, person);
    expect(stale).toMatchObject({ ok: false, status: 409 });
    expect(await acceptAsPerson(product.id, j.ref, second, person)).toMatchObject({ ok: true });
    expect(await acceptAsPerson(product.id, j.ref, second, person)).toMatchObject({ ok: false, status: 409 });
    expect((await acceptancesOf([j.id])).length).toBe(1);
  });

  it("writes one acceptance for two presses arriving together", async () => {
    const { product, j, first } = await changedJourney();
    const both = await Promise.all([acceptAsPerson(product.id, j.ref, first, person), acceptAsPerson(product.id, j.ref, first, person)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect((await acceptancesOf([j.id])).length).toBe(1);
  });

  it("answers 404 for another product's journey", async () => {
    const { j, first } = await changedJourney();
    const other = await createProduct(`other-${Math.random().toString(36).slice(2, 8)}`);
    expect(await acceptAsPerson(other.id, j.ref, first, person)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("Redirect at a step", () => {
  it("starts an exploration seeded with the journey, the recording, the step and the words where the product manager is off", async () => {
    const { product, j, first } = await changedJourney();
    const { world, told, started } = scripted();
    const res = await redirectAsPerson(product.id, j.ref, { recording: first, step: 2, words: "  Milk should still offer Oat Barista.  " }, person, world);
    expect(res).toEqual({ ok: true, ref: j.ref, sentTo: "exploration", sessionId: "exploration-1" });
    expect(told).toEqual([]);
    expect(started).toHaveLength(1);
    expect(started[0].said).toMatchObject({ ref: j.ref, recording: first, step: 2, stepTitle: STEPS[1].title, words: "Milk should still offer Oat Barista.", by: "Avery Quinn" });
    const [r] = await redirectsOf([j.id]);
    expect([r.step, r.stepTitle, r.sentTo, r.sessionId, r.personId]).toEqual([2, STEPS[1].title, "exploration", "exploration-1", "p-avery"]);
    // Out of Needs you until it is recorded again.
    expect(await journeysWaiting([product.id])).toEqual([]);
    await recorded(j.id, product.id, j.ref, "c".repeat(40));
    expect((await journeysWaiting([product.id])).map((w) => w.journeyId)).toEqual([j.id]);
  });

  it("tells the product manager where it is on, and starts nothing", async () => {
    const { product, j, first } = await changedJourney();
    await setProductRole(product.id, "product_manager", true);
    const { world, told, started } = scripted();
    const res = await redirectAsPerson(product.id, j.ref, { recording: first, step: 1, words: "Oat should stay." }, person, world);
    expect(res).toEqual({ ok: true, ref: j.ref, sentTo: "product_manager", sessionId: null });
    expect(started).toEqual([]);
    expect(told.map((t) => [t.productId, t.said.step, t.said.words])).toEqual([[product.id, 1, "Oat should stay."]]);
    expect((await redirectsOf([j.id]))[0].sentTo).toBe("product_manager");
  });

  it("refuses no words, a step the recording lacks, and a stale recording, recording nothing", async () => {
    const { product, j, first } = await changedJourney();
    const { world, told, started } = scripted();
    expect(await redirectAsPerson(product.id, j.ref, { recording: first, step: 1, words: "  " }, person, world)).toMatchObject({ ok: false, status: 400 });
    expect(await redirectAsPerson(product.id, j.ref, { recording: first, step: 3, words: "x" }, person, world)).toMatchObject({ ok: false, status: 400 });
    await recorded(j.id, product.id, j.ref, "b".repeat(40));
    expect(await redirectAsPerson(product.id, j.ref, { recording: first, step: 1, words: "x" }, person, world)).toMatchObject({ ok: false, status: 409 });
    expect([told, started, await redirectsOf([j.id])]).toEqual([[], [], []]);
  });

  it("tells the product manager once for two presses arriving together, and refuses the second", async () => {
    const { product, j, first } = await changedJourney();
    await setProductRole(product.id, "product_manager", true);
    const { world, told } = scripted();
    const both = await Promise.all([
      redirectAsPerson(product.id, j.ref, { recording: first, step: 1, words: "Oat should stay." }, person, world),
      redirectAsPerson(product.id, j.ref, { recording: first, step: 2, words: "And Extra hot." }, person, world),
    ]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok)).toMatchObject([{ status: 409 }]);
    expect(told).toHaveLength(1);
    expect(await redirectsOf([j.id])).toHaveLength(1);
  });

  it("records nothing where the exploration didn't start", async () => {
    const { product, j, first } = await changedJourney();
    const world: JourneyWorld = {
      tellManager: async () => null,
      startExploration: async () => {
        throw new Error("the kill switch is engaged");
      },
    };
    expect(await redirectAsPerson(product.id, j.ref, { recording: first, step: 1, words: "x" }, person, world)).toMatchObject({ ok: false, status: 409 });
    expect(await redirectsOf([j.id])).toEqual([]);
    // Its claim dropped, the recording may be redirected again.
    const { world: works, started } = scripted();
    expect(await redirectAsPerson(product.id, j.ref, { recording: first, step: 1, words: "x" }, person, works)).toMatchObject({ ok: true, sessionId: "exploration-1" });
    expect(started).toHaveLength(1);
  });
});
