import { describe, expect, it } from "vitest";
import { acceptersShown, acrossRowOf, buildDeployments, moverWords, movesOf, runOrder } from "./deployments-read";
import type { RoleWorld } from "./roles";
import { AFK_RELEASE_GROUP, releasesSeenBy } from "./releases-read";
import { EVERYTHING } from "./sight";
import type { Delivery, DeliveryMove } from "./domain/declared-tools";
import type { DeliveryChain } from "./domain/delivery-chains";
import type { DeliveryTarget, ReleaseGroup, ReleasesPayload, TargetPlace } from "./domain/releases";

/**
 * Deployments (AFK-5512): places grouped by what moves together and boxed
 * by installation on their rung, with places of no rung outside the ladder
 * and targets with no place under Not placed in the order their chains run;
 * what each runs and what waits to move onto it from Releases' reading; and
 * every move, newest first, with who made it, rollbacks read from the record.
 */

const target = (name: string, place: TargetPlace | null = null): DeliveryTarget => ({
  id: name,
  productId: "p",
  name,
  spec: { kind: "kubernetes", namespace: "ns", like: "ns/dep/c", ...(place ? { place } : {}) } as unknown as DeliveryTarget["spec"],
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
});

const chain = (name: string, steps: string[]): DeliveryChain => ({
  id: name,
  productId: "p",
  name,
  repo: "deploy",
  baseline: "0".repeat(40),
  spec: { artefact: name, steps: steps.map((t) => ({ target: t, gates: [] })) } as unknown as DeliveryChain["spec"],
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
});

let n = 0;
const delivery = (t: string, version: string, at: string, over: Partial<Delivery & DeliveryMove> = {}): Delivery & DeliveryMove => ({
  id: `d${++n}`,
  productId: "p",
  target: t,
  version,
  state: "delivered",
  changes: [],
  changeText: "",
  pins: {},
  sessionId: null,
  job: "ops_manager",
  what: null,
  judgement: null,
  output: null,
  evidence: [],
  createdAt: at,
  confirmedAt: at,
  acceptedAt: null,
  acceptedBy: null,
  madeOnItem: null,
  heldAt: null,
  confirmedBy: null,
  finishedAt: at,
  ...over,
});

/** Releases' reading of one chain row: the workshop, then each step with its version and the move onto it. */
function releases(steps: { target: string; version: string | null; next?: string; gate?: { key: string; label: string; mark: "met" | "under-way" | "not-yet" | "you"; approval?: "stored" | "asked"; card?: string } }[]): ReleasesPayload {
  const group: ReleaseGroup = {
    key: "g",
    heading: "deploy",
    places: [{ key: "workshop", label: "Workshop", line: "integration · follows main", health: null, url: null }, ...steps.map((s) => ({ key: s.target, label: s.target, line: "", health: null, url: null }))],
    rows: [
      {
        key: "chain:c",
        name: "c",
        line: null,
        repo: "deploy",
        chain: "c",
        takes: ["deploy"],
        places: [{ name: "Workshop", target: null, carries: { by: "none" } }, ...steps.map((s) => ({ name: s.target, target: s.target, carries: { by: "none" as const } }))],
        cells: [
          { version: "a".repeat(40), commit: true, at: "2026-11-08T09:00:00Z", line: null, empty: null, building: null },
          ...steps.map((s) => ({ version: s.version, commit: !!s.version, at: s.version ? "2026-11-08T08:00:00Z" : null, line: null, empty: s.version ? null : "Not here yet", building: null })),
        ],
        moves: steps.map((s) => ({
          version: s.next ?? null,
          commit: true,
          gates: s.gate ? [s.gate] : [],
          quiet: s.next ? null : "nothing new",
          reason: null,
          deliveryId: null,
        })),
        waitsOnYou: false,
        onTheWay: steps.some((s) => s.next),
      },
    ],
  };
  return { productId: "p", productName: "Shop", source: "chains", placed: true, groups: [group], environmentError: null, serves: [] };
}

const product = { id: "p", name: "Shop", status: "active" as const };

describe("Deployments now", () => {
  it("groups places by what moves together, boxes them by installation on their rung, and keeps rungless ones outside the ladder", () => {
    const targets = [
      target("stg", { installation: "Staging", rung: "staging", group: "shop" }),
      target("prd", { installation: "Live", rung: "production", group: "shop" }),
      target("prd-db", { installation: "Live", rung: "production", group: "shop" }),
      target("rehearsal", { installation: "Rehearsal", rung: null, group: "shop" }),
    ];
    const page = buildDeployments({
      product,
      releases: releases([
        { target: "stg", version: "b".repeat(40) },
        { target: "prd", version: "c".repeat(40), next: "b".repeat(40), gate: { key: "soak", label: "soak: 2h of 12h", mark: "under-way" } },
      ]),
      targets,
      chains: [chain("c", ["stg", "prd"])],
      deliveries: [],
    });
    expect(page.groups).toHaveLength(1);
    const [g] = page.groups;
    expect(g.name).toBe("shop");
    expect(g.rungs.map((r) => [r.rung, r.boxes.map((b) => [b.installation, b.places.map((p) => p.name)])])).toEqual([
      ["staging", [["Staging", ["stg"]]]],
      ["production", [["Live", ["prd", "prd-db"]]]],
    ]);
    expect(g.outside.map((p) => p.name)).toEqual(["rehearsal"]);
    const prd = g.rungs[1].boxes[0].places[0];
    expect(prd).toMatchObject({ version: "c".repeat(40), tone: "moving", line: "bbbbbbb on its way: soak: 2h of 12h", repo: "deploy" });
    expect(prd.next?.gates.map((x) => x.key)).toEqual(["soak"]);
    expect(g.rungs[0].boxes[0].places[0]).toMatchObject({ tone: "current", line: "Up to date" });
    expect(g.counts).toBe("1 on its way, 1 up to date, 2 with nothing yet");
    expect(page.landed).toEqual([expect.objectContaining({ repo: "deploy", version: "a".repeat(40), line: "integration · follows main" })]);
  });

  it("puts targets with no place under Not placed, in the order their chains run", () => {
    expect(runOrder([target("b"), target("a"), target("z"), target("c")], [chain("c", ["z", "b"])])).toEqual(["z", "b", "a", "c"]);
    const page = buildDeployments({ product, releases: null, targets: [target("prd"), target("stg")], chains: [chain("c", ["stg", "prd"])], deliveries: [] });
    expect(page.groups).toEqual([]);
    expect(page.unplaced.map((p) => p.name)).toEqual(["stg", "prd"]);
    expect(page.unplaced[0]).toMatchObject({ tone: "waiting", line: "Nothing here yet" });
  });

  it("marks a place whose last delivery failed, and one rolled back", () => {
    const page = buildDeployments({
      product,
      releases: releases([{ target: "prd", version: "c".repeat(40) }]),
      targets: [target("prd"), target("stg")],
      chains: [],
      deliveries: [
        delivery("prd", "c".repeat(40), "2026-11-08T08:00:00Z"),
        delivery("prd", "d".repeat(40), "2026-11-08T09:00:00Z", { state: "failed", judgement: "the rollout timed out" }),
        delivery("stg", "1".repeat(40), "2026-11-07T08:00:00Z"),
        delivery("stg", "2".repeat(40), "2026-11-07T09:00:00Z"),
        delivery("stg", "1".repeat(40), "2026-11-07T10:00:00Z", { job: "afk" }),
      ],
    });
    const byName = Object.fromEntries(page.unplaced.map((p) => [p.name, p]));
    expect(byName.prd).toMatchObject({ tone: "failed", line: "Failed: the rollout timed out" });
    expect(byName.stg).toMatchObject({ tone: "rolled-back", line: "Rolled back from 2222222" });
  });

  it("on a hub, reads stg-hub from its own row beside afk's release group, whose hub place and cells read as before (AFK-7000)", () => {
    const cell = (version: string | null) => ({ version, commit: !!version, at: version ? "2026-11-08T08:00:00Z" : null, line: null, empty: version ? null : "Not here yet", building: null });
    const quiet = { version: null, commit: true, gates: [], quiet: "nothing new", reason: null, deliveryId: null };
    const afk: ReleaseGroup = {
      key: AFK_RELEASE_GROUP,
      heading: "afk",
      places: ["workshop", "hub", "cells"].map((key) => ({ key, label: key, line: "", health: null, url: null })),
      rows: [{
        key: "afk", name: "afk", line: null, repo: "afk", chain: null, takes: ["afk"],
        places: [{ name: "Workshop", target: null, carries: { by: "none" } }, { name: "hub", target: null, carries: { by: "none" } }, { name: "cells", target: null, carries: { by: "none" } }],
        cells: [cell("a".repeat(40)), cell("b".repeat(40)), cell("b".repeat(40))],
        moves: [quiet, quiet], waitsOnYou: false, onTheWay: false,
      }],
    };
    // The hub chain's steps before the hub: a one-step row under "Target", as readReleases now gives it.
    const steps = releases([{ target: "stg-hub", version: "c".repeat(40), next: "d".repeat(40), gate: { key: "delivering", label: "delivering ddddddd", mark: "under-way" } }]).groups[0];
    const page = buildDeployments({
      product,
      releases: { ...releases([]), groups: [afk, { ...steps, places: [steps.places[0], { key: "step:0", label: "Target", line: "one step each", health: null, url: null }] }] },
      targets: [
        target("stg-hub", { installation: "Staging", rung: "staging", group: "afk" }),
        target("hub", { installation: "Hub", rung: "production", group: "afk" }),
      ],
      chains: [chain("hub", ["stg-hub", "hub"])],
      deliveries: [],
    });
    const [g] = page.groups;
    expect(g.rungs.map((r) => r.boxes.flatMap((b) => b.places.map((p) => [p.name, p.version, p.tone])))).toEqual([
      [["stg-hub", "c".repeat(40), "moving"]],
      [["hub", "b".repeat(40), "current"], ["The cells", "b".repeat(40), "current"]],
    ]);
    expect(g.rungs[0].boxes[0].places[0].line).toBe("ddddddd on its way: delivering ddddddd");
    expect(g.counts).toBe("1 on its way, 2 up to date");
  });
});

describe("Deployments' history", () => {
  it("says a move waits on you once, where its gate already says whose it is (AFK-9436)", () => {
    const line = (gate: { key: string; label: string; mark: "you" }) =>
      buildDeployments({
        product,
        releases: releases([{ target: "prd", version: "c".repeat(40), next: "b".repeat(40), gate }]),
        targets: [target("prd", { installation: "Live", rung: "production", group: "shop" })],
        chains: [chain("c", ["prd"])],
        deliveries: [],
      }).groups[0].rungs[0].boxes[0].places[0].line;
    expect(line({ key: "card", label: "your approval", mark: "you" })).toBe("bbbbbbb on its way: your approval");
    expect(line({ key: "check", label: "a check to run", mark: "you" })).toBe("bbbbbbb on its way: a check to run, on you");
  });

  it("says a stored Delivery waits on your approval only to a Production approver, and on the group's to anyone else (AFK-14586)", () => {
    const read = releases([{ target: "prd", version: "c".repeat(40), next: "b".repeat(40), gate: { key: "card", label: "your approval", mark: "you", approval: "stored", card: "questions:t1" } }]);
    const line = (approves: boolean) =>
      buildDeployments({
        product,
        releases: releasesSeenBy(read, EVERYTHING, { id: "p-1", signOut: "/oauth2/logout", approves }),
        targets: [target("prd", { installation: "Live", rung: "production", group: "shop" })],
        chains: [chain("c", ["prd"])],
        deliveries: [],
      }).groups[0].rungs[0].boxes[0].places[0].line;
    expect(line(true)).toBe("bbbbbbb on its way: your approval");
    expect(line(false)).toBe("bbbbbbb on its way: the Production approvers' approval");
  });

  it("names the role a move waits on, and never says on you for it (rows W2 and W5, AFK-9443)", () => {
    const line = (gate: { key: string; label: string; mark: "under-way" | "met" }) =>
      buildDeployments({
        product,
        releases: releases([{ target: "prd", version: "c".repeat(40), next: "b".repeat(40), gate }]),
        targets: [target("prd", { installation: "Live", rung: "production", group: "shop" })],
        chains: [chain("c", ["prd"])],
        deliveries: [],
      }).groups[0].rungs[0].boxes[0].places[0].line;
    expect(line({ key: "verdict:security_lead", label: "the Security lead's verdict", mark: "under-way" })).toBe("bbbbbbb on its way: the Security lead's verdict");
    expect(line({ key: "verdict:security_lead", label: "approved by the Security lead: Delivery", mark: "met" })).toBe("bbbbbbb on its way: every gate met");
  });

  it("names afk's promotion held for a person as waiting for the ops manager to ask, and never says on you for it (AFK-9690)", () => {
    const page = buildDeployments({
      product,
      releases: releases([{ target: "prd", version: "c".repeat(40), next: "b".repeat(40), gate: { key: "card", label: "the ops manager asks for approval", mark: "under-way" } }]),
      targets: [target("prd", { installation: "Live", rung: "production", group: "shop" })],
      chains: [chain("c", ["prd"])],
      deliveries: [],
    });
    expect(page.groups[0].rungs[0].boxes[0].places[0].line).toBe("bbbbbbb on its way: the ops manager asks for approval");
  });

  const place = (name: string) => ({ name, rung: name === "prd" ? ("production" as const) : null, placed: name === "prd", repo: "deploy", chained: false });
  const step = (name: string) => ({ ...place(name), chained: true });

  it("lists every move newest first, with who made it, and leaves out evaluations that never ran", () => {
    const moves = movesOf(
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z"),
        delivery("prd", "b".repeat(40), "2026-11-08T09:00:00Z", { job: "do" }),
        delivery("prd", "c".repeat(40), "2026-11-08T10:00:00Z", { state: "evaluated" }),
        delivery("prd", "c".repeat(40), "2026-11-08T10:30:00Z", { state: "refused", judgement: "a journey failed\nmore" }),
        delivery("prd", "d".repeat(40), "2026-11-08T10:45:00Z", { state: "declined" }),
        delivery("hub", "e".repeat(40), "2026-11-08T11:00:00Z", { state: "running", job: null }),
      ],
      place,
    );
    expect(moves.map((m) => [m.place, m.what, m.by, m.rung, m.placed])).toEqual([
      ["hub", "Delivering", "a person", null, false],
      ["prd", "Declined in the Inbox", "the ops manager", "production", true],
      ["prd", "Refused: a journey failed", "the ops manager", "production", true],
      ["prd", "Delivered", "a Do", "production", true],
      ["prd", "Delivered", "the ops manager", "production", true],
    ]);
  });

  it("reads a rollback on a place in no chain as afk's own, or as a return to a version the place ran before the one it left", () => {
    const moves = movesOf(
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z"),
        delivery("prd", "b".repeat(40), "2026-11-08T09:00:00Z"),
        delivery("prd", "a".repeat(40), "2026-11-08T10:00:00Z"),
        delivery("prd", "b".repeat(40), "2026-11-08T11:00:00Z"),
        delivery("prd", "c".repeat(40), "2026-11-08T12:00:00Z", { job: "afk", what: "afk's rollback: prd crossed its targets" }),
      ],
      place,
    );
    expect(moves.map((m) => [m.what, m.tone, m.by])).toEqual([
      ["Rolled back from bbbbbbb", "rolled-back", "afk, on a breach"],
      ["Rolled back from aaaaaaa", "rolled-back", "the ops manager"],
      ["Rolled back from bbbbbbb", "rolled-back", "the ops manager"],
      ["Delivered", "current", "the ops manager"],
      ["Delivered", "current", "the ops manager"],
    ]);
  });

  it("reads afk's promotion as a move by afk, never a rollback, and its rollback as one on a breach (AFK-9440)", () => {
    const moves = movesOf(
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z"),
        delivery("prd", "b".repeat(40), "2026-11-08T09:00:00Z", { job: "afk_promotion", sessionId: null }),
        delivery("prd", "a".repeat(40), "2026-11-08T10:00:00Z", { job: "afk", sessionId: null }),
      ],
      place,
    );
    expect(moves.map((m) => [m.what, m.tone, m.by])).toEqual([
      ["Rolled back from bbbbbbb", "rolled-back", "afk, on a breach"],
      ["Delivered", "current", "afk"],
      ["Delivered", "current", "the ops manager"],
    ]);
    expect(moverWords({ job: "afk_promotion" })).toBe("afk");
    expect(moverWords({ job: "afk" })).toBe("afk, on a breach");
    // A promotion a role's verdict or a person's Accept let go says so, never `your` (AFK-9443).
    expect(moverWords({ job: "afk_promotion", judgement: "Acme's accepted Ops policy: `deliver: prd by afk, ask-data`, for afk's own promotion; approved by the Security lead: Delivery" })).toBe("afk, approved by the Security lead");
    expect(moverWords({ job: "afk_promotion", judgement: "x; approved by the Security lead: a; approved by the ops manager: b" })).toBe("afk, approved by the Security lead and the ops manager");
    expect(moverWords({ job: "afk_promotion", judgement: "x", acceptedAt: "2026-11-23T10:00:00Z" })).toBe("afk, approved by a person");
  });

  it("names afk, the Delivery item and its accepter for afk's own call on a stored item, apart from its promotion and rollback (AFK-11872)", () => {
    const lee = { id: "p-lee", name: "Lee Hart" };
    const at = "2026-11-23T10:00:00Z";
    const item = "0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
    const moves = movesOf(
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z", { job: "ops_manager", acceptedAt: at, acceptedBy: lee, madeOnItem: item }),
        delivery("prd", "b".repeat(40), "2026-11-08T09:00:00Z", { job: "ops_manager", acceptedAt: at, madeOnItem: item, accepterHidden: true }),
        delivery("prd", "c".repeat(40), "2026-11-08T10:00:00Z", { job: "ops_manager", acceptedAt: at, acceptedBy: lee }),
      ],
      place,
    );
    expect(moves.map((m) => m.by)).toEqual([
      "the ops manager, approved by Lee Hart",
      "afk, on a Delivery item a person accepted (0f1e2d3c), asked by the ops manager",
      "afk, on a Delivery item Lee Hart accepted (0f1e2d3c), asked by the ops manager",
    ]);
  });

  it("names the person whose Accept or press let a delivery go, where People at its product would show them (AFK-9669)", () => {
    const lee = { id: "p-lee", name: "Lee Hart" };
    const gone = { id: "p-gone", name: "Sam Gone" };
    const at = "2026-11-23T10:00:00Z";
    const moves = movesOf(
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z", { job: null, acceptedBy: lee }),
        delivery("prd", "b".repeat(40), "2026-11-08T09:00:00Z", { job: "afk_promotion", acceptedAt: at, acceptedBy: lee }),
        delivery("prd", "c".repeat(40), "2026-11-08T10:00:00Z", { job: "afk_promotion", judgement: "x; approved by the Security lead: Delivery", acceptedAt: at, acceptedBy: lee }),
        delivery("prd", "d".repeat(40), "2026-11-08T11:00:00Z", { job: "afk_promotion", acceptedAt: at }),
        delivery("prd", "e".repeat(40), "2026-11-08T12:00:00Z", { job: null }),
      ],
      place,
    );
    expect(moves.map((m) => m.by)).toEqual(["a person", "afk, approved by a person", "afk, approved by the Security lead and Lee Hart", "afk, approved by Lee Hart", "Lee Hart"]);

    // Lee holds a role reaching the product, through its client; Sam holds none now, so People there doesn't show them.
    const grant = { id: "g-lee", personId: lee.id, scope: { kind: "client" as const, id: "c" }, role: "viewer" as const, grantedAt: at, grantedBy: null, removedAt: null, removedBy: null };
    const world: RoleWorld = { hub: true, chartAdminIds: new Set(), chartPending: [], macPersonId: null, grants: [grant], mappings: [], groups: new Map(), productClient: new Map([["p", "c"], ["q", "other"]]) };
    const shown = acceptersShown(
      [
        delivery("prd", "a".repeat(40), at, { job: null, acceptedBy: lee }),
        delivery("prd", "b".repeat(40), at, { job: "afk_promotion", acceptedAt: at, acceptedBy: gone }),
        delivery("prd", "c".repeat(40), at, { productId: "q", job: null, acceptedBy: lee }),
      ],
      world,
    );
    expect(shown.map((d) => d.acceptedBy)).toEqual([lee, null, null]);
    expect(movesOf(shown.slice(0, 2), place).map((m) => m.by)).toEqual(["afk, approved by a person", "Lee Hart"]);
  });

  it("names the person beside the role that asked, and the presser of afk's prepared promotion, where no Delivery was due (AFK-11011)", () => {
    const lee = { id: "p-lee", name: "Lee Hart" };
    const gone = { id: "p-gone", name: "Sam Gone" };
    const at = "2026-11-24T16:12:19Z";
    const asked = [
      // The ops manager asked, and Lee accepted the stored Delivery.
      delivery("prd", "a".repeat(40), "2026-11-24T08:00:00Z", { job: "ops_manager", acceptedAt: at, acceptedBy: lee }),
      // Lee pressed Install now on afk's prepared promotion with no Delivery due: who, and no accepted_at.
      delivery("prd", "b".repeat(40), "2026-11-24T09:00:00Z", { job: "afk_promotion", acceptedBy: lee }),
      // A Do's delivery a person accepted, and a role's nobody did.
      delivery("prd", "c".repeat(40), "2026-11-24T10:00:00Z", { job: "do", acceptedAt: at, acceptedBy: lee }),
      delivery("prd", "d".repeat(40), "2026-11-24T11:00:00Z", { job: "ops_manager" }),
    ];
    expect(movesOf(asked, place).map((m) => m.by)).toEqual(["the ops manager", "a Do, approved by Lee Hart", "afk, approved by Lee Hart", "the ops manager, approved by Lee Hart"]);

    // Sam holds no role reaching the product now, so People there wouldn't show them: `a person` stands in, for an Accept and a press.
    const world: RoleWorld = { hub: true, chartAdminIds: new Set(), chartPending: [], macPersonId: null, grants: [], mappings: [], groups: new Map(), productClient: new Map([["p", "c"]]) };
    const shown = acceptersShown(
      [
        delivery("prd", "a".repeat(40), "2026-11-24T08:00:00Z", { job: "ops_manager", acceptedAt: at, acceptedBy: gone }),
        delivery("prd", "b".repeat(40), "2026-11-24T09:00:00Z", { job: "afk_promotion", acceptedBy: gone }),
      ],
      world,
    );
    expect(shown.map((d) => d.acceptedBy)).toEqual([null, null]);
    expect(movesOf(shown, place).map((m) => m.by)).toEqual(["afk, approved by a person", "the ops manager, approved by a person"]);
  });

  it("reads a chain step's rollback from the line its chain recorded, a never-run ancestor's included (AFK-6661)", () => {
    const moves = movesOf(
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z", { rollback: false }),
        delivery("prd", "c".repeat(40), "2026-11-08T09:00:00Z", { rollback: false }),
        // An ancestor of ccccccc prd never ran: the chain judged it a rollback.
        delivery("prd", "b".repeat(40), "2026-11-08T10:00:00Z", { rollback: true }),
        // A redelivery records the line too, and moves off nothing.
        delivery("prd", "b".repeat(40), "2026-11-08T11:00:00Z", { rollback: true }),
        // Back to a version prd ran, where the chain recorded no line (not an ancestor): no rollback, as the chain judged it.
        delivery("prd", "a".repeat(40), "2026-11-08T12:00:00Z", { rollback: false }),
      ],
      step,
    );
    expect(moves.map((m) => [m.what, m.tone])).toEqual([
      ["Delivered", "current"],
      ["Delivered", "current"],
      ["Rolled back from ccccccc", "rolled-back"],
      ["Delivered", "current"],
      ["Delivered", "current"],
    ]);
  });

  it("calls a chain step's first move Delivered, whatever line it recorded", () => {
    expect(movesOf([delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z", { rollback: true })], step).map((m) => m.what)).toEqual(["Delivered"]);
  });
});

describe("Deployments across products", () => {
  it("sums each rung up from its places' newest deliveries, and says where the product stands", () => {
    const targets = [
      target("stg", { installation: "Staging", rung: "staging", group: "shop" }),
      target("prd", { installation: "Live", rung: "production", group: "shop" }),
      target("prd-2", { installation: "Live", rung: "production", group: "shop" }),
      target("loose"),
    ];
    const row = acrossRowOf(
      { id: "p", slug: "shop", name: "Shop" },
      "Acme",
      targets,
      [
        delivery("prd", "a".repeat(40), "2026-11-08T08:00:00Z"),
        delivery("prd-2", "a".repeat(40), "2026-11-08T08:10:00Z"),
        delivery("stg", "b".repeat(40), "2026-11-08T09:00:00Z", { state: "running" }),
      ],
      [],
    );
    expect(row.rungs).toEqual([
      { rung: "staging", places: 1, version: null, commit: false, tone: "moving" },
      { rung: "production", places: 2, version: "aaaaaaa", commit: true, tone: "current" },
    ]);
    expect(row).toMatchObject({ unplaced: 1, outside: 0, line: "Delivering to stg", tone: "moving", movedAt: "2026-11-08T09:00:00Z" });
  });

  it("says a chain step rolled back where its chain recorded a rollback to an ancestor it never ran (AFK-6661)", () => {
    const targets = [target("stg", { installation: "Staging", rung: "staging", group: "shop" })];
    const row = acrossRowOf(
      { id: "p", slug: "shop", name: "Shop" },
      "Acme",
      targets,
      [delivery("stg", "c".repeat(40), "2026-11-08T08:00:00Z", { rollback: false }), delivery("stg", "b".repeat(40), "2026-11-08T09:00:00Z", { rollback: true })],
      [chain("shop", ["stg"])],
    );
    expect(row).toMatchObject({ line: "stg rolled back", tone: "rolled-back" });
  });

  it("says a product with no targets declares no places", () => {
    expect(acrossRowOf({ id: "p", slug: "s", name: "S" }, "Acme", [], [], [])).toMatchObject({ rungs: [], line: "Declares no places", tone: "waiting", movedAt: null });
  });
});
