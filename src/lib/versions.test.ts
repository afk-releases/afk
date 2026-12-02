import { describe, expect, it } from "vitest";
import type { Delivery, DeliveryState } from "./domain/declared-tools";
import type { ReleaseBuild } from "./domain/delivery-chains";
import type { DeliveryTarget, PlaceRung, VersionsPayload } from "./domain/releases";
import { buildVersions, inWindow, leadVersion, versionKey, type VersionWorld } from "./versions";
import { HELD, VERDICT_WAIT } from "./afk-jobs";
import { acrossRowOf } from "./versions-across";
import { carriedRefs, carriesOfTarget } from "./versions-read";

/* AFK-5513: how far each version has climbed, read from deliveries and the train's builds alone. */

const NOW = new Date("2026-11-08T12:00:00.000Z");
const h = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
const sha = (c: string) => c.repeat(40);

function target(name: string, rung: PlaceRung | null, group = "app", repo = "app"): DeliveryTarget {
  return {
    id: name,
    productId: "p",
    name,
    spec: { kind: "terraform-job", repo, directory: name, place: { installation: "here", rung, group } } as unknown as DeliveryTarget["spec"],
    createdAt: h(100),
    updatedAt: h(100),
  } as DeliveryTarget;
}

let n = 0;
function delivery(t: string, version: string, state: DeliveryState, hoursAgo: number, over: Partial<Delivery> = {}): Delivery {
  return {
    id: `d${++n}`,
    productId: "p",
    target: t,
    version,
    state,
    changes: [],
    changeText: "",
    pins: {},
    sessionId: null,
    job: "ops_manager",
    what: null,
    judgement: null,
    output: null,
    evidence: [],
    createdAt: h(hoursAgo + 0.1),
    confirmedAt: h(hoursAgo + 0.05),
    acceptedAt: null,
    acceptedBy: null,
    madeOnItem: null,
    heldAt: null,
    confirmedBy: null,
    finishedAt: state === "evaluated" || state === "running" ? null : h(hoursAgo),
    ...over,
  };
}

const world = (over: Partial<VersionWorld>): VersionWorld => ({
  now: NOW,
  targets: [target("stg", "staging"), target("prd", "production")],
  deliveries: [],
  builds: [],
  train: null,
  carried: new Map(),
  carries: new Map(),
  landedAt: new Map(),
  verdicts: [],
  cards: [],
  ...over,
});

const versionsOf = (w: VersionWorld) => buildVersions(w)[0].versions;
const one = (w: VersionWorld, c: string) => versionsOf(w).find((v) => v.sha === sha(c))!;

describe("versions of a group", () => {
  it("lists each commit delivered to the group's places, newest first, with its rungs and where it stands", () => {
    const w = world({
      deliveries: [delivery("stg", sha("a"), "delivered", 10), delivery("prd", sha("a"), "delivered", 8), delivery("stg", sha("b"), "delivered", 2), delivery("prd", sha("b"), "evaluated", 1)],
    });
    const vs = versionsOf(w);
    expect(vs.map((v) => v.sha)).toEqual([sha("b"), sha("a")]);
    expect(vs[0].rungs.staging.state).toBe("done");
    expect(vs[0].rungs.production.state).toBe("waiting");
    expect(vs[0].rungs.released.state).toBe("absent");
    expect(vs[0]).toMatchObject({ stands: "Waits on the gates for production", tone: "moving" });
    expect(vs[1]).toMatchObject({ stands: "In production", tone: "settled" });
    expect(vs[1].rungs.staging.until).toBe(h(2));
  });

  it("keeps a refused version, with why", () => {
    const w = world({ deliveries: [delivery("stg", sha("a"), "delivered", 10), delivery("prd", sha("a"), "refused", 9, { judgement: "a journey failed\nmore" })] });
    expect(one(w, "a")).toMatchObject({ stands: "Refused for production: a journey failed", tone: "refused" });
    expect(one(w, "a").rungs.production).toMatchObject({ state: "refused", line: "a journey failed" });
  });

  it("reads a failed delivery as refused, its line saying its delivery failed and why (AFK-12340)", () => {
    const failed = world({ deliveries: [delivery("stg", sha("a"), "failed", 9, { output: "\nthe cell's Zot refused its images\nmore" })] });
    expect(one(failed, "a").rungs.staging).toMatchObject({ state: "refused", line: "its delivery failed: the cell's Zot refused its images" });
    const silent = world({ deliveries: [delivery("stg", sha("a"), "failed", 9, { output: null })] });
    expect(one(silent, "a").rungs.staging).toMatchObject({ state: "refused", line: "its delivery failed" });
  });

  it("says a version the user declined was declined in the Inbox (AFK-9436)", () => {
    const w = world({ deliveries: [delivery("stg", sha("a"), "delivered", 10), delivery("prd", sha("a"), "declined", 9)] });
    expect(one(w, "a")).toMatchObject({ stands: "Refused for production: declined in the Inbox", tone: "refused" });
  });

  it("reads a delivery back to a version the place ran before as a rollback of the one it left, and brings that one back", () => {
    const w = world({
      deliveries: [
        delivery("prd", sha("a"), "delivered", 10),
        delivery("prd", sha("b"), "delivered", 5),
        delivery("prd", sha("a"), "delivered", 4.5, { what: "presses slowed to 2.6 s" }),
      ],
    });
    expect(one(w, "b")).toMatchObject({ tone: "rolled-back", stands: "Production rolled it back after 30 minutes: presses slowed to 2.6 s" });
    expect(one(w, "b").rungs.production).toMatchObject({ state: "rolled-back", at: h(5), until: h(4.5) });
    expect(one(w, "a").rungs.production).toMatchObject({ state: "done", until: null, line: "brought back by a rollback" });
  });

  it("says which version replaced one, and that one no rung took was overtaken", () => {
    const w = world({
      deliveries: [delivery("prd", sha("a"), "delivered", 10), delivery("stg", sha("b"), "superseded", 6), delivery("stg", sha("b"), "refused", 5.9), delivery("prd", sha("c"), "delivered", 2)],
    });
    expect(one(w, "a").stands).toBe(`Production ran it until ${sha("c").slice(0, 7)} replaced it`);
    // b was refused, so stays refused rather than overtaken.
    expect(one(w, "b").tone).toBe("refused");
  });

  it("on the train's group, a version is a release: each build a delivery to a place carried, in any state but superseded or interrupted (AFK-12339)", () => {
    const build = (c: string, state: ReleaseBuild["state"], hoursAgo: number): ReleaseBuild =>
      ({ id: `b${c}`, productId: "p", sha: sha(c), cellId: "cell", state, images: {}, chart: null, output: null, createdAt: h(hoursAgo), endedAt: state === "building" ? null : h(hoursAgo - 0.2), deployCommit: null, deliveryId: null }) as ReleaseBuild;
    const hub = target("hub", "production", "afk", "afk-deploy");
    const toHub = delivery("hub", sha("9"), "delivered", 3);
    const refused = delivery("hub", sha("8"), "refused", 1);
    const interrupted = delivery("hub", sha("7"), "interrupted", 0.5);
    const superseded = delivery("hub", sha("6"), "superseded", 0.4);
    const w = world({
      targets: [hub],
      train: { target: "hub", group: "afk", repo: "afk" },
      builds: [build("d", "building", 0.1), build("c", "built", 0.3), build("b", "built", 0.6), build("e", "built", 2), build("f", "built", 4), build("0", "failed", 5)],
      deliveries: [toHub, refused, interrupted, superseded],
      carried: new Map([
        [toHub.id, { repo: "afk", sha: sha("f") }],
        [refused.id, { repo: "afk", sha: sha("e") }],
        [interrupted.id, { repo: "afk", sha: sha("b") }],
        [superseded.id, { repo: "afk", sha: sha("c") }],
      ]),
    });
    const vs = versionsOf(w);
    // d still builds, 0 failed and b and c went only by an interrupted and a superseded delivery: none is a release.
    expect(vs.map((v) => [v.sha[0], v.tone, v.stands])).toEqual([
      ["e", "refused", "Refused for production: refused"],
      ["f", "settled", "In production"],
    ]);
    expect(vs[1].rungs.built).toMatchObject({ state: "done", at: h(3.8) });
    expect(vs[1]).toMatchObject({ at: h(4), builtAt: h(3.8) });
    expect(vs[1].rungs.staging.state).toBe("absent");
  });

  it("reads two deliveries carrying one build, with nothing between, as one stay rather than a rollback", () => {
    const w = world({
      deliveries: [delivery("prd", sha("a"), "delivered", 10), delivery("prd", sha("a"), "delivered", 8), delivery("prd", sha("b"), "delivered", 6), delivery("prd", sha("b"), "delivered", 5)],
      carried: new Map(),
    });
    expect(one(w, "a").rungs.production).toMatchObject({ state: "done", at: h(10), until: h(6), line: null });
    expect(one(w, "b").rungs.production).toMatchObject({ state: "done", at: h(6), until: null, line: null });
  });

  it("keeps 14 days, and at least the newest 10", () => {
    const rows = Array.from({ length: 14 }, (_, i) => ({ at: h(i * 24 * 3) }));
    expect(inWindow(rows, NOW)).toHaveLength(10);
    const recent = Array.from({ length: 14 }, (_, i) => ({ at: h(i) }));
    expect(inWindow(recent, NOW)).toHaveLength(14);
  });
});

describe("what a version carries", () => {
  it("counts the todos that landed on main after the version before it, up to it", () => {
    const groups = [{ name: "app", train: false, versions: buildVersionsFor(["c", "a"]) }];
    const main = [sha("c"), sha("x"), sha("y"), sha("a"), sha("z")];
    const landing = (ref: string, s: string) => ({ ref, repoName: "app", landedSha: s }) as never;
    const refs = carriedRefs(groups, [landing("T-1", sha("c")), landing("T-2", sha("y")), landing("T-2", sha("x")), landing("T-3", sha("a"))], new Map([["app", main]]));
    expect(refs.get(versionKey("app", sha("c")))?.sort()).toEqual(["T-1", "T-2"]);
    // Nothing older on the list: what the oldest carries can't be read.
    expect(refs.get(versionKey("app", sha("a")))).toBeNull();
  });

  it("holds the thread under 500 ms at afk's size: 60 versions, 2,200 landings, 3,000 first parents (rule 2.20)", () => {
    const hex = (n: number) => n.toString(16).padStart(40, "0");
    const main = Array.from({ length: 3000 }, (_, i) => hex(i + 1));
    // Every 40th commit is a version, newest first; every commit past the oldest version's is a landing, some twice.
    const versions = Array.from({ length: 60 }, (_, i) => main[i * 40]);
    const groups = [{ name: "afk", train: true, versions: versions.map((sha, i) => ({ key: versionKey("afk", sha), repo: "afk", sha, at: h(i), carries: null, rungs: {} as never, stands: "", tone: "settled" as const })) }];
    const landings = Array.from({ length: 2200 }, (_, i) => ({ ref: `T-${i}`, repoName: "afk", landedSha: main[i % 2400] }) as never);
    const started = performance.now();
    const refs = carriedRefs(groups, landings, new Map([["afk", main]]));
    const took = performance.now() - started;
    expect(took).toBeLessThan(500);
    // The newest carries the landings on main[0..39].
    expect(refs.get(versionKey("afk", versions[0]))?.length).toBe(40);
    expect(refs.get(versionKey("afk", versions[59]))).toBeNull();
  });
});

describe("what each delivery to one target carries (AFK-10938)", () => {
  const main = [sha("d"), sha("c"), sha("y"), sha("x"), sha("a"), sha("z")];
  const landing = (ref: string, s: string) => ({ ref, repoName: "app", landedSha: s }) as never;
  const landings = [landing("T-1", sha("c")), landing("T-2", sha("y")), landing("T-3", sha("x")), landing("T-4", sha("d"))];

  it("reads each against the target's delivery before it, not the group's version before it", () => {
    // Staging took y between prd's a and c; prd's c still carries everything since a.
    const w = world({ deliveries: [delivery("prd", sha("c"), "delivered", 1), delivery("stg", sha("y"), "delivered", 2), delivery("prd", sha("a"), "delivered", 3), delivery("prd", sha("d"), "refused", 0)] });
    const got = carriesOfTarget(w, "prd", landings, new Map([["app", main]]));
    expect(got.map((d) => [d.sha[0], d.refs?.sort() ?? null])).toEqual([
      ["c", ["T-1", "T-2", "T-3"]],
      ["a", null],
    ]);
    expect(got[0].deliveredAt).toBe(h(1));
  });

  it("carries nothing new where it delivers the commit the one before it did, and nothing for a target it doesn't have", () => {
    const w = world({ deliveries: [delivery("prd", sha("c"), "delivered", 1), delivery("prd", sha("c"), "delivered", 2), delivery("prd", sha("a"), "delivered", 3)] });
    const got = carriesOfTarget(w, "prd", landings, new Map([["app", main]]));
    expect(got.map((d) => d.refs?.sort() ?? null)).toEqual([[], ["T-1", "T-2", "T-3"], null]);
    expect(carriesOfTarget(w, "hub", landings, new Map([["app", main]]))).toEqual([]);
  });
});

function buildVersionsFor(cs: string[]) {
  // The first is the newest.
  const w = world({ deliveries: cs.map((c, i) => delivery("prd", sha(c), "delivered", 1 + i)) });
  return versionsOf(w).filter((v) => cs.some((c) => v.sha === sha(c)));
}

describe("a product's row across products", () => {
  it("leads with the newest moving version, and counts the rest", () => {
    const w = world({ deliveries: [delivery("prd", sha("a"), "refused", 2), delivery("stg", sha("b"), "delivered", 3), delivery("stg", sha("c"), "evaluated", 1)] });
    const payload: VersionsPayload = { view: "versions", productId: "p", productName: "app", placed: true, groups: buildVersions(w) };
    const row = acrossRowOf(payload, { slug: "app", clientName: "Acme" }, NOW);
    expect(row.version?.sha).toBe(sha("c"));
    expect(row.line).toBe("1 more moving · 1 refused or rolled back in the last day");
    expect(leadVersion(payload.groups[0].versions)?.sha).toBe(sha("c"));
    expect(acrossRowOf({ ...payload, placed: false, groups: [] }, { slug: "app", clientName: "Acme" }, NOW).line).toBe("No releases: none of its delivery targets declares a place");
  });
});

/* AFK-12339: what a place takes with a release, the releases it never ran. */
describe("what a place takes with a release", () => {
  it("names, for production, the releases newer than the one it runs and older than the one it waits on, which it never ran", () => {
    // Production runs a; staging ran b and c after it, and production waits on d, as it waited on 3769693 on 29 Nov 2026.
    const w = world({
      deliveries: [
        delivery("stg", sha("a"), "delivered", 10),
        delivery("prd", sha("a"), "delivered", 9.5),
        delivery("stg", sha("b"), "delivered", 8),
        delivery("stg", sha("c"), "delivered", 6),
        delivery("stg", sha("d"), "delivered", 4),
        delivery("prd", sha("d"), "evaluated", 3),
      ],
      carries: new Map([
        [versionKey("app", sha("b")), 3],
        [versionKey("app", sha("c")), 3],
      ]),
    });
    expect(one(w, "d").alsoTakes).toEqual({
      production: [
        { key: versionKey("app", sha("c")), sha: sha("c"), carries: 3 },
        { key: versionKey("app", sha("b")), sha: sha("b"), carries: 3 },
      ],
    });
    // Staging ran each, so it takes nothing more with any; a version no place took names nothing.
    expect(versionsOf(w).map((v) => v.alsoTakes)).toEqual([{ production: expect.any(Array) }, {}, {}, {}]);
  });

  it("names, for staging, a release it refused before the one it took next, and nothing the place ran", () => {
    // Staging ran a, refused b, and took c next, as it took 854d072 after refusing c5b43c2 on 25 Nov 2026.
    const w = world({
      deliveries: [delivery("stg", sha("a"), "delivered", 10), delivery("stg", sha("b"), "failed", 8), delivery("stg", sha("c"), "delivered", 6), delivery("prd", sha("c"), "delivered", 5)],
    });
    expect(one(w, "c").alsoTakes?.staging).toEqual([{ key: versionKey("app", sha("b")), sha: sha("b"), carries: null }]);
    // Production ran nothing before c: nothing to bound what it took with it.
    expect(one(w, "c").alsoTakes?.production).toBeUndefined();
    expect(one(w, "b").alsoTakes).toEqual({});
  });

  it("reads a failed delivery that the place delivered again later as a stay, so no release names it", () => {
    // Staging's delivery of b failed and went through again, as stg-hub's of afk c5b43c2 did at 20:10 and 20:26 on 25 Nov 2026.
    const w = world({
      deliveries: [delivery("stg", sha("a"), "delivered", 10), delivery("stg", sha("b"), "failed", 8), delivery("stg", sha("b"), "delivered", 7.5), delivery("stg", sha("c"), "delivered", 6)],
    });
    expect(one(w, "b").rungs.staging).toMatchObject({ state: "done", at: h(7.5) });
    expect(one(w, "c").alsoTakes).toEqual({});
  });
});

/* AFK-9450: in the train's group, only the targets that run the release move a build's row. */
describe("the train's group on 22 and 23 Nov 2026", () => {
  // What Releases read at 08:38 UTC on 23 Nov: afk-deploy commits and the afk build each pins at afk.commit.
  const AT = new Date("2026-11-23T08:38:00.000Z");
  const AFK = { "630b218": sha("6"), cc219e4: sha("c"), "8400df0": sha("8"), "310565d": sha("3") } as const;
  const PIN: Record<string, keyof typeof AFK> = { "4d654cd": "8400df0", d79021c: "630b218", "4a92dfa": "310565d", fefb9b9: "8400df0", "4a5e2e4": "630b218", "58b7c80": "630b218", "812637f": "cc219e4", e7e8362: "cc219e4", adac83b: "cc219e4" };
  const helm = (name: string, rung: PlaceRung, extra: object = {}): DeliveryTarget =>
    ({ id: name, productId: "p", name, spec: { kind: "helm", repo: "afk-deploy", script: "x", source: { repo: "afk", pin: "afk.commit" }, place: { installation: "here", rung, group: "afk" }, ...extra }, createdAt: h(100), updatedAt: h(100) }) as unknown as DeliveryTarget;
  const real = (id: string, t: string, deploy: string, state: DeliveryState, created: string, finished: string | null): Delivery =>
    ({ ...delivery(t, deploy, state, 0), id, createdAt: created, confirmedAt: finished ? created : null, finishedAt: finished }) as Delivery;
  const deliveries = [
    real("656a11aa", "hub", "4d654cd", "delivered", "2026-11-22T13:43:43Z", "2026-11-22T14:13:49Z"),
    real("54be3af1", "stg-hub", "4d654cd", "delivered", "2026-11-22T13:45:11Z", "2026-11-22T13:47:51Z"),
    real("748e24be", "hub-bundle", "4a92dfa", "delivered", "2026-11-22T14:24:41Z", "2026-11-22T14:43:45Z"),
    real("dbd4dca6", "hub", "d79021c", "delivered", "2026-11-22T15:18:43Z", "2026-11-22T17:43:50Z"),
    real("183ad651", "stg-hub", "d79021c", "delivered", "2026-11-22T15:20:08Z", "2026-11-22T15:24:21Z"),
    real("a0ff20e1", "hub-bundle", "fefb9b9", "delivered", "2026-11-22T15:39:22Z", "2026-11-22T16:01:10Z"),
    real("c648b748", "stg-cell-fence", "4a5e2e4", "delivered", "2026-11-22T16:43:13Z", "2026-11-22T16:48:38Z"),
    real("0097a023", "stg-cell-fence", "58b7c80", "delivered", "2026-11-22T17:51:57Z", "2026-11-22T17:54:10Z"),
    real("56d1b368", "hub", "e7e8362", "evaluated", "2026-11-23T07:27:54Z", null),
    real("877a09d0", "stg-hub", "e7e8362", "delivered", "2026-11-23T07:31:25Z", "2026-11-23T07:34:05Z"),
    real("e0269ca0", "hub-bundle", "812637f", "delivered", "2026-11-23T07:36:56Z", "2026-11-23T07:39:47Z"),
    real("ce04acd8", "stg-cell-fence", "adac83b", "delivered", "2026-11-23T07:37:33Z", "2026-11-23T07:47:45Z"),
    real("dd23f2b3", "hub-bundle", "adac83b", "delivered", "2026-11-23T07:47:21Z", "2026-11-23T07:55:39Z"),
  ];
  const build = (s: string, at: string): ReleaseBuild =>
    ({ id: `b${s}`, productId: "p", sha: s, cellId: "cell", state: "built", images: {}, chart: null, output: null, createdAt: at, endedAt: at, deployCommit: null, deliveryId: null }) as ReleaseBuild;
  const w: VersionWorld = {
    now: AT,
    targets: [helm("stg-hub", "staging", { release: { from: "hub" } }), helm("stg-cell-fence", "staging"), helm("hub", "production"), helm("hub-bundle", "production")],
    deliveries,
    builds: [build(AFK.cc219e4, "2026-11-23T07:00:00Z"), build(AFK["630b218"], "2026-11-22T15:00:00Z"), build(AFK["8400df0"], "2026-11-22T13:00:00Z")],
    train: { target: "hub", group: "afk", repo: "afk" },
    carried: new Map(deliveries.map((d) => [d.id, { repo: "afk", sha: AFK[PIN[d.version]] }])),
    carries: new Map(),
    landedAt: new Map(),
    verdicts: [],
    cards: [],
  };
  const row = (s: string) => buildVersions(w)[0].versions.find((v) => v.sha === s)!;

  it("reads cc219e4 on staging since stg-hub took it, and not in production while hub runs 630b218", () => {
    const v = row(AFK.cc219e4);
    expect(v.rungs.staging).toMatchObject({ state: "done", at: "2026-11-23T07:34:05Z", until: null, line: null });
    expect(v.rungs.production).toMatchObject({ state: "waiting" });
    expect(v.stands).toBe("Waits on the gates for production");
  });

  it("reads 630b218 in production since hub took it at 17:43 on 22 Nov, with no rollback line", () => {
    const v = row(AFK["630b218"]);
    expect(v.rungs.production).toMatchObject({ state: "done", at: "2026-11-22T17:43:50Z", until: null, line: null });
    expect(v.rungs.staging).toMatchObject({ state: "done", at: "2026-11-22T15:24:21Z", until: "2026-11-23T07:34:05Z", line: null });
    expect(v.stands).toBe("In production");
  });

  it("lets no fence or bundle that pins a build make it a release, or move its row", () => {
    const fenceOnly = row(AFK["310565d"]);
    expect(fenceOnly).toBeUndefined();
    // Built, and carried only by hub-bundle's delivery: no release (AFK-12339).
    const w2 = { ...w, builds: [...w.builds, build(AFK["310565d"], "2026-11-22T14:00:00Z")] };
    expect(buildVersions(w2)[0].versions.find((x) => x.sha === AFK["310565d"])).toBeUndefined();
    expect(buildVersions(w2)[0].versions.map((x) => x.sha)).toEqual([AFK.cc219e4, AFK["630b218"], AFK["8400df0"]]);
  });

  it("counts a registry target copying the hub's release on the released rung, and no other target there (AFK-12419)", () => {
    const registry = (name: string, from: string): DeliveryTarget =>
      ({ id: name, productId: "p", name, spec: { kind: "registry", repo: "afk-deploy", from, images: { repo: "afk", from: { release: "hub/release.json#commit" } }, host: "ghcr.io", prefix: "afk-releases/afk", user: null, token: "t", place: { installation: "afk-releases on GitHub", rung: "released", group: "afk" } }, createdAt: h(100), updatedAt: h(100) }) as unknown as DeliveryTarget;
    const copied = real("c0ffee00", "ghcr", "d79021c", "delivered", "2026-11-23T08:00:00Z", "2026-11-23T08:05:00Z");
    const with_ = (target: DeliveryTarget): VersionWorld => ({
      ...w,
      targets: [...w.targets, target],
      deliveries: [...deliveries, copied],
      carried: new Map([...w.carried, [copied.id, { repo: "afk", sha: AFK["630b218"] }]]),
    });
    const v = buildVersions(with_(registry("ghcr", "hub")))[0].versions.find((x) => x.sha === AFK["630b218"])!;
    expect(v.rungs.released).toMatchObject({ state: "done", at: "2026-11-23T08:05:00Z" });
    expect(v.stands).toBe("Released");
    // One copying another hub's release moves no rung of the train's build.
    const other = buildVersions(with_(registry("ghcr", "rehearsal")))[0].versions.find((x) => x.sha === AFK["630b218"])!;
    expect(other.rungs.released.state).toBe("absent");
  });
});

describe("what a waiting version waits on, read from the records (AFK-9690)", () => {
  const staged = () => delivery("stg", sha("c"), "delivered", 5);
  const stands = (w: VersionWorld) => one(w, "c").stands;
  const where = (w: VersionWorld) => one(w, "c").rungs.production;

  it("names a session's evaluation waiting on a role's verdict from its open verdict, whatever its judgement says", () => {
    const prd = delivery("prd", sha("c"), "evaluated", 1, { job: "do", judgement: "Nothing ran, and delivery d1 stays evaluated: Asked the Security lead (verdict v1)." });
    const w = world({ deliveries: [staged(), prd], verdicts: [{ deliveryId: prd.id, judge: "security_lead", widen: false }] });
    expect(stands(w)).toBe("Waits on the Security lead's verdict for production");
    expect(where(w)).toMatchObject({ state: "waiting", line: "on the Security lead's verdict" });
  });

  it("names both roles where both verdicts are open, the Security lead's first, and afk's promotion the same way", () => {
    const prd = delivery("prd", sha("c"), "evaluated", 1, { job: "afk_promotion", judgement: `${VERDICT_WAIT}: the ops manager's verdict and the Security lead's verdict, about x.` });
    const verdicts = [
      { deliveryId: prd.id, judge: "ops_manager" as const, widen: false },
      { deliveryId: prd.id, judge: "security_lead" as const, widen: false },
    ];
    expect(stands(world({ deliveries: [staged(), prd], verdicts }))).toBe("Waits on the Security lead's verdict and the ops manager's verdict for production");
  });

  it("reads no verdict from a judgement's words once the verdicts are settled", () => {
    const prd = delivery("prd", sha("c"), "evaluated", 1, { job: "afk_promotion", judgement: `${VERDICT_WAIT}: the Security lead's verdict, about x.` });
    expect(stands(world({ deliveries: [staged(), prd] }))).toBe("Waits on the gates for production");
  });

  it("reads afk's promotion held for a person as waiting for the ops manager to ask for approval, until the Delivery is stored", () => {
    const prd = delivery("prd", sha("c"), "evaluated", 1, { job: "afk_promotion", judgement: `${HELD}: prd would delete azurerm_managed_disk.zot, which holds data. The ops manager confirms it` });
    expect(stands(world({ deliveries: [staged(), prd] }))).toBe("Waits for the ops manager to ask for approval for production");
    expect(stands(world({ deliveries: [staged(), prd], cards: [{ target: "prd", version: sha("c").slice(0, 7) }] }))).toBe("Waits on approval in the Inbox for production");
  });

  it("reads only afk's job as held: a session's judgement starting the same way waits on its gates", () => {
    const prd = delivery("prd", sha("c"), "evaluated", 1, { job: "ops_manager", judgement: `${HELD}: prd would delete x` });
    expect(stands(world({ deliveries: [staged(), prd] }))).toBe("Waits on the gates for production");
  });

  it("reads a widen waiting on its amendment's Accept, and a stored Delivery of any asker, as approval in the Inbox", () => {
    const prd = delivery("prd", sha("c"), "evaluated", 1, { job: "do" });
    expect(stands(world({ deliveries: [staged(), prd], verdicts: [{ deliveryId: prd.id, judge: "security_lead", widen: true }] }))).toBe("Waits on approval in the Inbox for production");
    expect(stands(world({ deliveries: [staged(), prd], cards: [{ target: "prd", version: sha("c") }] }))).toBe("Waits on approval in the Inbox for production");
    expect(stands(world({ deliveries: [staged(), prd], cards: [{ target: "stg", version: sha("c") }] }))).toBe("Waits on the gates for production");
  });
});
