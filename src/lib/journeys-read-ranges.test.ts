import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { JourneyReason } from "./journey-changes";
import type { Connection } from "./store";

/*
 * What changed each accepted journey, as the Journeys pages read it
 * (AFK-14047): one kept reading per range, shared by the list and each
 * journey's page, and none for a journey waiting on a person. The seam's
 * stand-in answers for the checkout: its head, what main declares, and what
 * changed across a range, so no git runs; journeys-gates.test.ts reads the
 * same pages on real git.
 */
const stand = vi.hoisted(() => ({
  /** Each stand-in checkout, by path: its head, the journeys it declares, and the journeys each range from a commit changed. */
  checkouts: new Map<string, { head: string; refs: string[]; changed: Map<string, string[]> }>(),
  /** Each range read begun, as `<from>`, in order. */
  began: [] as string[],
  /** While set, a range read waits on it before it answers. */
  held: null as Promise<void> | null,
}));

vi.mock("./git-head", async (importOriginal) => {
  const real = await importOriginal<typeof import("./git-head")>();
  return { ...real, checkoutHead: async (cwd: string) => stand.checkouts.get(cwd)?.head ?? real.checkoutHead(cwd) };
});

vi.mock("./journey-changes", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journey-changes")>();
  const surfaces = [{ kind: "browser" as const, name: "Desk" }];
  return {
    ...real,
    declarationsAt: async (repo: string, rev: string, timeoutMs?: number) => {
      const c = stand.checkouts.get(repo);
      if (!c) return real.declarationsAt(repo, rev, timeoutMs);
      const journeys = c.refs.map((ref) => ({ ref, test: { file: "e2e/a.spec.ts", name: ref }, fast: "e2e", slow: "x", surfaces, waiting: [], onCopy: false }));
      return { state: "read" as const, file: { journeys, baseUrl: null, copy: null, roomWaits: null } };
    },
    rangeChanges: async (repo: string, from: string, to: string) => {
      const c = stand.checkouts.get(repo);
      if (!c) return real.rangeChanges(repo, from, to);
      stand.began.push(from);
      if (stand.held) await stand.held;
      const reason: JourneyReason = { kind: "test", file: "e2e/a.spec.ts" };
      return { changes: new Map((c.changed.get(from) ?? []).map((ref) => [ref, [reason]])), unread: [] };
    },
  };
});

const { addJourney } = await import("./store/bound/journeys");
const { createProduct, createProductRepo, getProduct } = await import("./store/bound/products");
const { signInPerson } = await import("./store/bound/people");
const { endRecording, markJourneysChanged, openRecordings, startRecording } = await import("./store/bound/journey-recordings");
const { productRepoPath } = await import("./repo-path");
const { keptKeys, keptReadsOf, keptSettled } = await import("./releases-kept");
const { readJourneyPage, readJourneys } = await import("./journeys-read");

const conn = () => (globalThis as unknown as { __afkConnection: Connection }).__afkConnection;
const sha = (c: string) => c.repeat(40);

/** A product whose repo `app` declares `n` complete journeys, at a stand-in checkout whose head is `f…`. */
async function world(n: number) {
  const p = await createProduct(`ranges-${Math.random().toString(36).slice(2, 8)}`);
  await createProductRepo(p.id, "app");
  const product = (await getProduct(p.id))!;
  const journeys = [];
  for (let i = 0; i < n; i++) {
    const j = await addJourney({ productId: product.id, title: `Journey ${i}`, roles: ["Guest"], why: "It matters." });
    await conn().db.prepare("UPDATE journeys SET state = 'complete' WHERE id = ?").run(j.id);
    journeys.push(j);
  }
  const checkout = { head: sha("f"), refs: journeys.map((j) => j.ref), changed: new Map<string, string[]>() };
  stand.checkouts.set(productRepoPath(product.slug, "app"), checkout);
  const person = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Avery Quinn" });
  const accept = async (journeyId: string, version: string) =>
    conn()
      .db.prepare("INSERT INTO journey_acceptances (id, journey_id, version, recording, person_id, accepted_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), journeyId, version, null, person.id, new Date(Date.now() - 60_000).toISOString());
  return { product, journeys, checkout, accept };
}

/** Looks at a page until no reading is on its way, so what it answers is read whole. */
async function settled<T>(look: () => Promise<T>): Promise<T> {
  let answer = await look();
  while (await keptSettled()) answer = await look();
  return answer;
}

describe("the Journeys pages' ranges (AFK-14047)", () => {
  it("reads no range for a journey waiting on a person, though an older acceptance is on record", async () => {
    const w = await world(1);
    const [j] = w.journeys;
    await w.accept(j.id, sha("a"));
    w.checkout.changed.set(sha("a"), [j.ref]);
    // A new recording, which nobody has answered: it waits on a person.
    await markJourneysChanged(w.product.id, "app", [{ ref: j.ref, reason: "its test changed" }]);
    const open = (await openRecordings()).find((r) => r.journeyId === j.id && r.state === "waiting")!;
    await startRecording(open.id, sha("b"));
    await endRecording(open.id, { state: "recorded", file: "c.mp4", durationMs: 9_000, steps: [{ title: "Opens", offsetMs: 0 }] });

    const page = (await settled(() => readJourneyPage(w.product.id, j.ref)))!;
    expect(page.standing.kind).toBe("waiting");
    const list = (await settled(() => readJourneys(w.product.id)))!;
    expect(list.journeys[0].standing.kind).toBe("waiting");
    expect(keptKeys(`journeys-changed:${w.product.id}`)).toEqual([]);
    expect(keptKeys(`journeys-range:${w.product.id}`)).toEqual([]);
  });

  it("reads each range once for the list and every journey's page", async () => {
    const w = await world(3);
    const [one, two, three] = w.journeys;
    // Two journeys accepted at one commit, the third at another: two ranges.
    await w.accept(one.id, sha("a"));
    await w.accept(two.id, sha("a"));
    await w.accept(three.id, sha("b"));
    w.checkout.changed.set(sha("a"), [two.ref]);

    // Every git reading of the product's ranges, whatever key it was kept under.
    const readings = () => keptReadsOf(`journeys-range:${w.product.id}:`) + keptReadsOf(`journeys-changed:${w.product.id}:`);
    const list = (await settled(() => readJourneys(w.product.id)))!;
    expect(list.journeys.map((j) => [j.ref, j.standing.kind])).toEqual([
      [one.ref, "accepted"],
      [two.ref, "changed"],
      [three.ref, "accepted"],
    ]);

    // Each page finds its range read by the list.
    expect((await settled(() => readJourneyPage(w.product.id, two.ref)))!.standing.kind).toBe("changed");
    expect((await settled(() => readJourneyPage(w.product.id, three.ref)))!.standing.kind).toBe("accepted");
    expect(readings()).toBe(2);
  });

  it("reads a product's ranges one at a time, across two copies of the module (rule 2.15)", async () => {
    const w = await world(2);
    const [one, two] = w.journeys;
    await w.accept(one.id, sha("a"));
    await w.accept(two.id, sha("b"));
    let release = () => {};
    stand.held = new Promise<void>((r) => (release = r));
    stand.began.length = 0;
    try {
      const first = await import("./journeys-read");
      vi.resetModules();
      const second = await import("./journeys-read");
      expect(second.readJourneyPage).not.toBe(first.readJourneyPage);
      // One copy's look begins the first range and is held there; the other's, on the second range, waits its turn.
      const looks = Promise.all([first.readJourneyPage(w.product.id, one.ref), second.readJourneyPage(w.product.id, two.ref)]);
      await vi.waitFor(() => expect(stand.began).toEqual([sha("a")]), { interval: 5 });
      await new Promise((r) => setTimeout(r, 200));
      expect(stand.began).toEqual([sha("a")]);
      release();
      await looks;
      await keptSettled();
      expect(stand.began).toEqual([sha("a"), sha("b")]);
    } finally {
      stand.held = null;
      release();
    }
  });
});
