import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import type { OpsSaid, OpsSettled, OpsTell } from "../ops-tell";
import { getSetting } from "../store/bound/settings";
import { TOLD_EVENTS } from "../told-stamp";
import type { LoadBuild } from "../load-spec";
import { buildToldKey, tellBuildUnrun } from "./soak-build-tell";

/** The ops manager told once staging couldn't build a candidate's release in its cell (AFK-12618). */

function teller(heard = true, answer?: OpsSettled): { tell: OpsTell; said: OpsSaid[] } {
  const said: OpsSaid[] = [];
  const tell: OpsTell = async (_p, _how, say, settled) => {
    const words = await say(null);
    if (words) said.push(words);
    const r = answer ?? (heard ? { told: "s1" } : { refused: "off" });
    await settled(r);
    return r;
  };
  return { tell, said };
}

const product = (): Product => ({ id: `p-${Math.random().toString(36).slice(2)}`, slug: "afk", name: "afk", rolesOn: ["ops_manager"] }) as unknown as Product;
const V1 = "0123456789abcdef0123456789abcdef01234567";
const V2 = "fedcba9876543210fedcba9876543210fedcba98";

describe("a staging build that couldn't run (AFK-12618)", () => {
  it("tells the ops manager once for each version that stands unrun, naming the place, the version and the way out", async () => {
    const p = product();
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const { tell, said } = teller();
    await tellBuildUnrun(p, { target, version: V1 }, { state: "unrun", limitBytes: 1073741824, peakMib: 400 }, { tell });
    expect(said).toHaveLength(1);
    const words = String(said[0].message);
    for (const s of [target, "0123456", "soak:build holds", "redeliver", "override"]) expect(words).toContain(s);
    expect(said[0].event).toMatchObject({ type: "soak_build_unrun", payload: { target, version: V1 } });
    expect(await getSetting(buildToldKey(target))).toBe(V1);
    await tellBuildUnrun(p, { target, version: V1 }, { state: "unrun", limitBytes: 1073741824, peakMib: 400 }, { tell });
    expect(said).toHaveLength(1);
    await tellBuildUnrun(p, { target, version: V2 }, { state: "unrun", limitBytes: null, peakMib: null }, { tell });
    expect(said).toHaveLength(2);
  });

  it("tells nothing of a build that passed, failed or runs, of none, or where the ops manager is off, and again where nobody heard", async () => {
    const p = product();
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const quiet = teller();
    for (const state of ["passed", "failed", "running"] as const) await tellBuildUnrun(p, { target, version: V1 }, { state, limitBytes: 1073741824, peakMib: 400 }, { tell: quiet.tell });
    await tellBuildUnrun(p, { target, version: V1 }, null, { tell: quiet.tell });
    await tellBuildUnrun({ ...p, rolesOn: [] } as Product, { target, version: V1 }, { state: "unrun", limitBytes: 1073741824, peakMib: 400 }, { tell: quiet.tell });
    expect(quiet.said).toHaveLength(0);
    const deaf = teller(false);
    await tellBuildUnrun(p, { target, version: V1 }, { state: "unrun", limitBytes: 1073741824, peakMib: 400 }, { tell: deaf.tell });
    expect(await getSetting(buildToldKey(target))).toBe("");
    const { tell, said } = teller();
    await tellBuildUnrun(p, { target, version: V1 }, { state: "unrun", limitBytes: 1073741824, peakMib: 400 }, { tell });
    expect(said).toHaveLength(1);
  });

  it("says what kept the build from a verdict, and never words the candidate's own agent as staging's fault", async () => {
    const words = async (cause: LoadBuild["cause"]) => {
      const { tell, said } = teller();
      await tellBuildUnrun(product(), { target: `stg-${cause}-${Math.random().toString(36).slice(2)}`, version: V1 }, { state: "unrun", limitBytes: null, peakMib: null, cause }, { tell });
      return String(said[0].message);
    };
    const [staging, quiet, agent, commit, unsaid] = await Promise.all((["staging", "quiet", "agent", "commit", null] as const).map(words));
    expect({
      staging: [staging.includes("each try was lost to staging itself"), staging.includes("override soak:build for this version where the cause is staging's own")],
      quiet: [quiet.includes("the cell's agent was ready"), quiet.includes("a session was still mid-turn on the board")],
      agent: [agent.includes("never ran the afk-cell chart this candidate names"), agent.includes("can be the candidate's own cell agent failing to come up"), agent.includes("don't read it as staging's fault"), agent.includes("override")],
      commit: commit.includes("names no whole commit (AFK_BUILD_COMMIT)"),
      unsaid: unsaid.includes("the place didn't say why"),
    }).toEqual({ staging: [true, true], quiet: [true, true], agent: [true, true, true, false], commit: true, unsaid: true });
  });

  it("says its words under a told-once event the lost-tells sweep reads", () => {
    expect(TOLD_EVENTS).toContain("soak_build_unrun");
  });
});
