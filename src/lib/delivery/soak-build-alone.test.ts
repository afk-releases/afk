import { describe, expect, it } from "vitest";
import type { EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { OpsSchedule } from "../ops-schedule-types";
import type { OpsSaid, OpsSettled, OpsTell } from "../ops-tell";
import { getSetting } from "../store/bound/settings";
import type { SoakBuildReport } from "../store/soak-events";
import { TOLD_EVENTS } from "../told-stamp";
import { aloneKey, aloneToldKey, tellBuildAlone, type BuildAloneWorld } from "./soak-build-alone";

/** The ops manager told once where soak:build alone keeps a candidate from the step after staging (AFK-12646). */

function teller(answer: OpsSettled = { told: "s1" }): { tell: OpsTell; said: OpsSaid[] } {
  const said: OpsSaid[] = [];
  const tell: OpsTell = async (_p, _how, say, settled) => {
    const words = await say(null);
    if (words) said.push(words);
    await settled(answer);
    return answer;
  };
  return { tell, said };
}

const product = (rolesOn = ["ops_manager"]): Product => ({ id: `p-${Math.random().toString(36).slice(2)}`, slug: "afk", name: "afk", rolesOn }) as unknown as Product;
const V1 = "0123456789abcdef0123456789abcdef01234567";
const V2 = "fedcba9876543210fedcba9876543210fedcba98";
const GiB = 2 ** 30;
const MIN = 60_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const LINE = "build: the release built on stg-hub, but its agent peaked at 900 MiB, past three quarters of the 1024 MiB the train's cell gives its agent (768 MiB)";

const met = (key: string): EvidenceItem => ({ key, label: `${key}: met`, met: true, overridable: true });
const unmet = (key: string, label = `${key}: unmet`): EvidenceItem => ({ key, label, met: false, overridable: true });
const ALONE = [met("step"), met("soak"), met("soak:rounds"), met("soak:load"), unmet("soak:build", LINE)];

/** A world with one `hub` step after `stg-hub`, whose evidence and clock the test moves. */
function world(o: { evidence?: EvidenceItem[]; build?: SoakBuildReport | null; build_clause?: boolean; version?: string } = {}) {
  const t = teller();
  const state = { now: T0, evidence: o.evidence ?? ALONE, version: o.version ?? V1, build: o.build === undefined ? ({ state: "passed", limitBytes: GiB, peakMib: 900 } as SoakBuildReport) : o.build, evidenceReads: 0 };
  const schedule = { soaks: [{ target: "stg-hub", floorMs: 7_200_000, rounds: 3, load: 4, restarts: null, ...(o.build_clause === false ? {} : { build: true }) }] } as unknown as OpsSchedule;
  const w: BuildAloneWorld = {
    schedule: async () => schedule,
    steps: async (_p, places) => (places.has("stg-hub") ? [{ target: "hub", place: "stg-hub", version: state.version }] : []),
    evidence: async () => {
      state.evidenceReads++;
      return state.evidence;
    },
    build: async () => state.build,
    trainLimit: async () => 2 * GiB,
    tell: t.tell,
    now: () => state.now,
  };
  return { w, said: t.said, state };
}

/** Ticks at each minute after T0 given, five minutes apart as the promote sweep's are. */
async function ticks(p: Product, x: ReturnType<typeof world>, minutes: number[]) {
  for (const m of minutes) {
    x.state.now = T0 + m * MIN;
    await tellBuildAlone(p, x.w);
  }
}

describe("soak:build alone holding a candidate from hub (AFK-12646)", () => {
  it("tells nothing at 29 minutes, once at 30, and nothing at the next tick", async () => {
    const p = product();
    const x = world();
    await ticks(p, x, [0, 29]);
    expect(x.said).toHaveLength(0);
    expect(await getSetting(aloneKey(p.id, "hub"))).toBe(`${V1} 2026-12-01T10:00:00.000Z`);
    await ticks(p, x, [30]);
    expect(x.said).toHaveLength(1);
    expect(x.said[0].event).toMatchObject({ type: "soak_build_alone", payload: { target: "hub", place: "stg-hub", version: V1 } });
    expect(await getSetting(aloneToldKey(p.id, "hub"))).toBe(V1);
    await ticks(p, x, [35, 120]);
    expect(x.said).toHaveLength(1);
  });

  it("tells nothing where another gate is unmet beside it, and counts its half hour afresh once it stands alone", async () => {
    const p = product();
    const x = world({ evidence: [...ALONE, unmet("window")] });
    await ticks(p, x, [0, 30, 60]);
    expect(x.said).toHaveLength(0);
    expect(await getSetting(aloneKey(p.id, "hub"))).toBeFalsy();
    x.state.evidence = ALONE;
    await ticks(p, x, [65, 90]);
    expect(x.said).toHaveLength(0);
    await ticks(p, x, [95]);
    expect(x.said).toHaveLength(1);
  });

  it("tells nothing where soak:build is met, and forgets a spell alone once it is", async () => {
    const p = product();
    const x = world({ evidence: [met("step"), met("soak"), met("soak:build")] });
    await ticks(p, x, [0, 30, 60]);
    expect(x.said).toHaveLength(0);
    const y = world();
    await ticks(p, y, [0, 20]);
    y.state.evidence = [met("soak"), met("soak:build")];
    await ticks(p, y, [25]);
    expect(await getSetting(aloneKey(p.id, "hub"))).toBe("");
    y.state.evidence = ALONE;
    await ticks(p, y, [30, 50]);
    expect(y.said).toHaveLength(0);
  });

  it("names the reason, both limits and the peak in its words", async () => {
    const p = product();
    const x = world();
    await ticks(p, x, [0, 30]);
    const words = String(x.said[0].message);
    for (const s of [LINE, "afk 0123456", "stg-hub", "hub", "since 2026-12-01 10:00 UTC", "The building agent's memory limit: 1024 MiB", "the cell the release train builds in: 2048 MiB", "peak: 900 MiB"]) expect(words).toContain(s);
    const unsaid = world({ build: null });
    const q = product();
    await ticks(q, unsaid, [0, 30]);
    expect(String(unsaid.said[0].message)).toContain("The building agent's memory limit: unsaid");
    expect(String(unsaid.said[0].message)).toContain("peak: unsaid");
    expect(TOLD_EVENTS).toContain("soak_build_alone");
  });

  it("counts a new candidate's half hour afresh, and tells of each version once", async () => {
    const p = product();
    const x = world();
    await ticks(p, x, [0, 30]);
    x.state.version = V2;
    await ticks(p, x, [35, 60]);
    expect(x.said).toHaveLength(1);
    await ticks(p, x, [65]);
    expect(x.said).toHaveLength(2);
    expect(x.said[1].event).toMatchObject({ payload: { version: V2 } });
  });

  it("leaves an unrun build to its own tell, reads nothing without a build clause or the ops manager, and tells again where nobody heard", async () => {
    const p = product();
    const unrun = world({ build: { state: "unrun", limitBytes: null, peakMib: null } });
    await ticks(p, unrun, [0, 30, 60]);
    expect(unrun.said).toHaveLength(0);
    const noClause = world({ build_clause: false });
    await ticks(product(), noClause, [0, 30]);
    const noOps = world();
    await ticks(product([]), noOps, [0, 30]);
    expect(noClause.said).toHaveLength(0);
    expect(noOps.said).toHaveLength(0);
    expect(noClause.state.evidenceReads + noOps.state.evidenceReads).toBe(0);
    const q = product();
    const deaf = world();
    deaf.w.tell = teller({ refused: "off" }).tell;
    await ticks(q, deaf, [0, 30]);
    expect(await getSetting(aloneToldKey(q.id, "hub"))).toBe("");
    const heard = teller();
    deaf.w.tell = heard.tell;
    await ticks(q, deaf, [35]);
    expect(heard.said).toHaveLength(1);
  });
});
