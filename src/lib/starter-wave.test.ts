import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./store";
import { preparedState } from "./store/prepared-state";
import { TEST_DB } from "./store/test-store";
import { putBackLostTells } from "./lost-tells";
import type { OpsSaid, OpsSettled, OpsTell } from "./ops-tell";
import { STARTERS, type Starter } from "./starter-texts";
import { readWave, retryGapMs, sweepStarterWaves, versionsStamp, waveFailedKey, waveToldKey, type StarterWaveWorld } from "./starter-wave";

/** One store for the file, put back to its migrated state before each case (AFK-3332). */
const connection = openConnection(TEST_DB);
const store = storeOver(connection);
let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedState(connection);
});
beforeEach(async () => await restore());

const TEST_SHAPE: Starter = { title: "Test shape", read: () => ({ version: 2, text: "**Test shape** (starter version 2)\n\nRules." }), changes: { 2: "adds a ninth rule." }, needsViews: true };
const DEPENDENCY: Starter = { title: "Dependency direction", read: () => ({ version: 1, text: "**Dependency direction** (starter version 1)\n\nLayers." }), changes: {}, needsViews: true };
const CODE_HEALTH: Starter = {
  title: "Code health",
  read: () => ({ version: 3, text: "**Code health** (starter version 3)\n\nLimits." }),
  changes: { 2: "gives each rule a heading.", 3: "names an exception as the gate counts it." },
  needsViews: false,
};
const ALL = [TEST_SHAPE, DEPENDENCY, CODE_HEALTH];

const VIEWS = (edges: boolean) =>
  [
    "## Containers",
    "",
    "```mermaid",
    "C4Container",
    '  ContainerDb(db, "Store", "Postgres")',
    "```",
    "",
    edges ? "| Alias | Name | What it is | Edge | Evidence |" : "| Alias | Name | What it is | Evidence |",
    edges ? "|---|---|---|---|---|" : "|---|---|---|---|",
    edges ? "| db | Store | Its rows | time; seam: `Rows`; tests: the suite | `image:db` |" : "| db | Store | Its rows | `image:db` |",
    "",
  ].join("\n");

let products = 0;
/** A product as the wave reads one: its tech lead, a standard, and views accepted, with or without edges. */
async function product(opts: { techLead?: boolean; standard?: string | null; views?: "edges" | "plain" | "waiting" | "none" } = {}) {
  const p = await store.createProduct(`Wave ${++products}`);
  if (opts.techLead !== false) await store.setProductRole(p.id, "tech_lead", true);
  await store.setProductRole(p.id, "architect", true);
  if (opts.standard !== null) await store.createDoc({ productId: p.id, roleJob: "tech_lead" }, "Verification standard", opts.standard ?? "# Verification standard\n\n## 1. Proof\n\nEvery change carries a test.\n");
  const views = opts.views ?? "edges";
  if (views !== "none") {
    const doc = await store.createDoc({ productId: p.id, roleJob: "architect" }, "Architecture", VIEWS(views === "edges"));
    if (views !== "waiting") await store.setDocAccepted(doc.id, true);
  }
  return (await store.getProduct(p.id))!;
}

function world(starters: readonly Starter[] = ALL) {
  const heard: OpsSaid[] = [];
  const answer: { r: OpsSettled; thenFails?: boolean } = { r: { woke: "s-1" } };
  const tell: OpsTell = async (_productId, _how, say, settled) => {
    const said = await say(null);
    if (!said) return { dropped: true };
    heard.push(said);
    await settled(answer.r);
    // The door's own order where a woken session never comes up: `woke`, then `start-failed` (AFK-2569).
    if (answer.thenFails) await settled({ refused: "start-failed" });
    return answer.r;
  };
  const w: StarterWaveWorld = {
    products: async () => await store.listProducts("active"),
    standardOf: async (productId) => {
      const meta = (await store.policyDocsFor(productId)).find((d) => d.title === "Verification standard");
      const doc = meta ? await store.getDoc(meta.id) : null;
      return doc ? { id: doc.id, content: doc.content } : null;
    },
    architectureOf: async (productId) => {
      const meta = await store.signedDocFor(productId, "architect");
      const doc = meta?.acceptedAt ? await store.getDoc(meta.id) : null;
      return doc ? { id: doc.id, content: doc.content } : null;
    },
    starters: () => starters.map((starter) => ({ starter, ...starter.read() })),
    getSetting: store.getSetting,
    setSetting: async (k, v) => void (await store.setSetting(k, v)),
    deleteSetting: store.deleteSetting,
    tell,
  };
  return { w, heard, answer };
}

describe("the retrofit wave (AFK-3338)", () => {
  it("wakes a product with accepted views marking edges to adopt every starter, whole, once", async () => {
    const p = await product();
    const { w, heard } = world();
    await sweepStarterWaves(w);
    const ours = heard.filter((h) => String(h.message).includes(p.name));
    expect(ours).toHaveLength(1);
    const words = String(ours[0].message);
    expect(words).toContain("**Test shape, starter version 2:** not yet adopted.");
    expect(words).toContain("**Dependency direction, starter version 1:** not yet adopted.");
    expect(words).toContain("> **Test shape** (starter version 2)");
    expect(words).toContain("Adopted from afk's starter version <n>.");
    expect(words).toContain("Test shape files list");
    expect(words).toContain("file one todo on " + p.name + "'s list to add one in its own tooling");
    expect(ours[0].event.type).toBe("starter_wave");
    expect(ours[0].event.payload).toMatchObject({
      sections: [
        { title: "Test shape", from: null, to: 2 },
        { title: "Dependency direction", from: null, to: 1 },
        { title: "Code health", from: null, to: 3 },
      ],
      told: { kind: "setting", key: waveToldKey(p.id), value: "Code health 3; Dependency direction 1; Test shape 2" },
    });

    await sweepStarterWaves(w);
    expect(heard.filter((h) => String(h.message).includes(p.name))).toHaveLength(1);
  });

  it("wakes nobody where there is no standard or tech lead", async () => {
    const waits = [
      [await product({ standard: null }), "no standard"],
      [await product({ techLead: false }), "tech lead off"],
    ] as const;
    const { w, heard } = world();
    for (const [p, why] of waits) expect(await readWave(p, w)).toEqual({ waits: why });
    await sweepStarterWaves(w);
    for (const [p] of waits) expect(heard.some((h) => String(h.message).includes(`${p.name}'s`))).toBe(false);
  });

  // Until AFK-10370 these products waited whole for their views: Code health
  // needs none, so each is now told it alone, and the starters needing the
  // views wait for them.
  it("tells Code health alone where the views aren't accepted or mark no edges, naming no Architecture", async () => {
    const held = [await product({ views: "waiting" }), await product({ views: "none" }), await product({ views: "plain" })];
    const { w, heard } = world();
    for (const p of held) {
      const r = await readWave(p, w);
      expect(r).toMatchObject({ wave: { architecture: null, sections: [{ title: "Code health", from: null, to: 3 }] }, stamp: "Code health 3" });
    }
    await sweepStarterWaves(w);
    for (const p of held) {
      const words = heard.filter((h) => String(h.message).includes(p.name)).map((h) => String(h.message));
      expect(words).toHaveLength(1);
      expect(words[0]).toContain("**Code health, starter version 3:** not yet adopted.");
      expect(words[0]).not.toMatch(/Test shape|Dependency direction|Architecture/);
    }
  });

  it("gives the views' wait, not adopted, where Code health is adopted and a text waiting for the views is behind", async () => {
    const standard = "# Verification standard\n\n## Code health\n\nAdopted from afk's starter version 3.\n";
    const { w } = world();
    expect(await readWave(await product({ standard, views: "waiting" }), w)).toEqual({ waits: "views not accepted" });
    expect(await readWave(await product({ standard, views: "plain" }), w)).toEqual({ waits: "edges unmarked" });
    const all = `${standard}\n## Test shape\n\nAdopted from afk's starter version 2.\n\n## Dependency direction\n\nAdopted from afk's starter version 1.\n`;
    expect(await readWave(await product({ standard: all, views: "waiting" }), w)).toEqual({ waits: "adopted" });
  });

  it("tells a product told Code health alone again once its views are accepted, with only the two that waited", async () => {
    const p = await product({ views: "none" });
    const { w, heard } = world();
    await sweepStarterWaves(w);
    const standard = (await store.policyDocsFor(p.id)).find((d) => d.title === "Verification standard")!;
    await store.updateDoc(standard.id, { content: "# Verification standard\n\n## Code health\n\nAdopted from afk's starter version 3.\n" });
    await sweepStarterWaves(w);
    expect(heard.filter((h) => String(h.message).includes(p.name))).toHaveLength(1);

    const views = await store.createDoc({ productId: p.id, roleJob: "architect" }, "Architecture", VIEWS(true));
    await store.setDocAccepted(views.id, true);
    await sweepStarterWaves(w);
    const ours = heard.filter((h) => String(h.message).includes(p.name));
    expect(ours).toHaveLength(2);
    expect(ours[1].event.payload).toMatchObject({
      sections: [
        { title: "Test shape", from: null, to: 2 },
        { title: "Dependency direction", from: null, to: 1 },
      ],
      told: { value: "Code health 3; Dependency direction 1; Test shape 2" },
    });
    const words = String(ours[1].message);
    expect({ views: words.includes(`(doc ${views.id})`), codeHealth: words.includes("For Code health") }).toEqual({ views: true, codeHealth: false });
  });

  it("wakes again on a raised version, with only what is behind and what changed since the version adopted", async () => {
    const standard = "# Verification standard\n\n## Test shape\n\nAdopted from afk's starter version 1.\n\n## Dependency direction\n\nAdopted from afk's starter version 1.\n\n## Code health\n\nAdopted from afk's starter version 3.\n";
    const p = await product({ standard });
    await store.setSetting(waveToldKey(p.id), versionsStamp([{ title: "Test shape", version: 1 }, { title: "Dependency direction", version: 1 }, { title: "Code health", version: 3 }]));
    const { w, heard } = world();
    await sweepStarterWaves(w);
    const ours = heard.filter((h) => String(h.message).includes(p.name));
    expect(ours).toHaveLength(1);
    const words = String(ours[0].message);
    expect(words).toContain("**Test shape, from starter version 1 to 2:** version 2 adds a ninth rule.");
    expect(words).not.toContain("Dependency direction, ");
    expect(words).not.toContain("For Dependency direction");
    expect(words).not.toContain("Code health");
  });

  it("wakes a standard at Code health 1, as afk's is, with what versions 2 and 3 changed and no retrofit steps", async () => {
    const standard = "# Verification standard\n\n## Test shape\n\nAdopted from afk's starter version 2.\n\n## Dependency direction\n\nAdopted from afk's starter version 1.\n\n## Code health\n\nAdopted from afk's starter version 1.\n";
    const p = await product({ standard });
    const { w, heard } = world();
    await sweepStarterWaves(w);
    const words = String(heard.find((h) => String(h.message).includes(p.name))!.message);
    expect(words).toContain("**Code health, from starter version 1 to 3:** version 2 gives each rule a heading. version 3 names an exception as the gate counts it.");
    expect(words).toContain("For Code health: bring the section to version 3 and mark it adopted at 3.");
    expect(words).not.toMatch(/read_code_health|Test shape, /);
  });

  it("is quiet once every section names afk's version", async () => {
    const standard = "# Verification standard\n\n## Test shape (starter version 2)\n\nRules.\n\n## Dependency direction\n\n*Adopted from afk's starter version 1.*\n\n## Code health\n\nAdopted from afk's starter version 3.\n";
    const p = await product({ standard });
    expect(await readWave(p, world().w)).toEqual({ waits: "adopted" });
  });

  it("stamps nothing where the wake is refused, so the next tick tries again", async () => {
    const p = await product();
    const { w, heard, answer } = world();
    answer.r = { refused: "paused" };
    await sweepStarterWaves(w);
    expect(await store.getSetting(waveToldKey(p.id))).toBeNull();
    answer.r = { woke: "s-2" };
    await sweepStarterWaves(w);
    expect(heard.filter((h) => String(h.message).includes(p.name))).toHaveLength(2);
  });

  it("puts its stamp back where a restart ends the woken tech lead before its first turn, and the next tick wakes it again", async () => {
    const p = await product();
    const { w, heard } = world();
    await sweepStarterWaves(w);
    const event = heard.find((h) => String(h.message).includes(p.name))!.event;
    expect(await store.getSetting(waveToldKey(p.id))).not.toBeNull();

    const row = await store.createSession("product", p.id, "Tech lead", "tech_lead");
    await store.appendSessionEvent(row.id, event.type, event.payload);
    await store.recordSessionStatus(row.id, "starting");
    const { ended, errored } = await store.reconcileDeadSessions([]);
    expect(await putBackLostTells([...ended, ...errored], store)).toBe(1);
    expect(await store.getSetting(waveToldKey(p.id))).toBeNull();

    await sweepStarterWaves(w);
    expect(heard.filter((h) => String(h.message).includes(p.name))).toHaveLength(2);
  });

  it("backs off after each start that never came up, longer each time, and resets once one does", async () => {
    expect([1, 2, 3, 5, 6].map((n) => retryGapMs(n) / 3_600_000)).toEqual([1, 2, 4, 16, 24]);
    const p = await product();
    const { w, heard, answer } = world();
    const at = (h: number) => new Date(Date.UTC(2026, 10, 9, h));
    const mine = () => heard.filter((h) => String(h.message).includes(p.name)).length;
    answer.thenFails = true;
    await sweepStarterWaves(w, at(0));
    expect(await store.getSetting(waveToldKey(p.id))).toBeNull();
    expect(await store.getSetting(waveFailedKey(p.id))).toBe(`1 ${at(0).toISOString()}`);
    await sweepStarterWaves(w, new Date(at(1).getTime() - 1));
    expect(mine()).toBe(1);
    await sweepStarterWaves(w, at(1));
    expect(mine()).toBe(2);
    expect(await store.getSetting(waveFailedKey(p.id))).toBe(`2 ${at(1).toISOString()}`);
    await sweepStarterWaves(w, at(2));
    expect(mine()).toBe(2);
    answer.thenFails = false;
    await sweepStarterWaves(w, at(3));
    expect(mine()).toBe(3);
    expect(await store.getSetting(waveFailedKey(p.id))).toBeNull();
    expect(await store.getSetting(waveToldKey(p.id))).not.toBeNull();
  });

  it("carries afk's Code health text whole in a first adoption's wake, with the retrofit steps", async () => {
    const p = await product({ views: "none" });
    const { w, heard } = world(STARTERS);
    const health = STARTERS.find((s) => s.title === "Code health")!.read();
    await sweepStarterWaves(w);
    const words = String(heard.find((h) => String(h.message).includes(p.name))!.message);
    expect(words).toContain(`**Code health, starter version ${health.version}:** not yet adopted.`);
    const quoted = health.text.trim().split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
    expect(words).toContain(quoted);
    for (const step of [
      "with read_code_health",
      "titled `Code health files list`, one row per file that changed in the last four weeks and carries findings: its findings, its landings in those four weeks (from git), then its todo or *when touched*",
      "count the other files carrying findings without listing them",
      "Link the list from the section's last paragraph",
      "at tier 5, each with add_todo's `apart` naming this wave, and leave the rest *when touched*",
    ])
      expect(words).toContain(step);
  });
});
