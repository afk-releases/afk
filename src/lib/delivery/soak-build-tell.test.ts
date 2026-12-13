import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import type { OpsSaid, OpsSettled, OpsTell } from "../ops-tell";
import { getSetting } from "../store/bound/settings";
import { TOLD_EVENTS } from "../told-stamp";
import type { LoadBuild } from "../load-spec";
import { buildToldKey, setupToldKey, tellBuildUnrun, tellSetupUnrun } from "./soak-build-tell";
import { soakSetupUnrunOpsTask } from "../wakes";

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

describe("a staging run of afk's setup that couldn't reach a verdict (AFK-14021)", () => {
  const setup = (state: "passed" | "failed" | "running" | "unrun", cause: "staging" | "agent" | null = "staging") => ({ state, pods: [], cause, why: null, tail: null });

  it("tells the ops manager once for each version, under keys of its own apart from the build's", async () => {
    const p = product();
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const { tell, said } = teller();
    await tellSetupUnrun(p, { target, version: V1 }, setup("unrun"), { tell });
    await tellSetupUnrun(p, { target, version: V1 }, setup("unrun"), { tell });
    expect(said).toHaveLength(1);
    const words = String(said[0].message);
    for (const s of [target, "0123456", "soak:setup holds", "redeliver", "override", "each try was lost to staging itself"]) expect(words).toContain(s);
    expect(said[0].event).toMatchObject({ type: "soak_setup_unrun", payload: { target, version: V1 } });
    expect([await getSetting(setupToldKey(target)), await getSetting(buildToldKey(target))]).toEqual([V1, null]);
    // The build of the same version is told apart.
    await tellBuildUnrun(p, { target, version: V1 }, { state: "unrun", limitBytes: null, peakMib: null }, { tell });
    expect(said).toHaveLength(2);
  });

  it("tells nothing of a run that passed, failed or runs, or of none, and words an agent that never came up as possibly the candidate's", async () => {
    const p = product();
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const quiet = teller();
    for (const state of ["passed", "failed", "running"] as const) await tellSetupUnrun(p, { target, version: V1 }, setup(state), { tell: quiet.tell });
    await tellSetupUnrun(p, { target, version: V1 }, null, { tell: quiet.tell });
    expect(quiet.said).toHaveLength(0);
    const { tell, said } = teller();
    await tellSetupUnrun(p, { target, version: V2 }, setup("unrun", "agent"), { tell });
    expect(String(said[0].message)).toContain("can be the candidate's own cell agent failing to come up");
  });

  it("says each cause in words of its own, and offers an override only where staging's own fault is a cause", () => {
    const words = (cause: "staging" | "quiet" | "agent" | "commit" | null) => String(soakSetupUnrunOpsTask("stg-hub", V1, cause));
    expect({
      staging: words("staging").includes("each try was lost to staging itself (a pod with no room, preempted, evicted or drained"),
      quiet: words("quiet").includes("reached no verdict: no try could start in time. So no check pod"),
      agent: words("agent").includes("never ran the afk-cell chart this candidate names"),
      commit: words("commit").includes("names no whole commit (AFK_BUILD_COMMIT), at which the source's setup is read, so no try was asked"),
      unsaid: words(null).includes("the place didn't say why"),
      override: (["staging", "quiet", "commit", null] as const).every((c) => words(c).includes("override soak:setup for this version")) && !words("agent").includes("override"),
    }).toEqual({ staging: true, quiet: true, agent: true, commit: true, unsaid: true, override: true });
  });

  it("gives the claim back where nobody heard, so the next load run's reading tells again, under a told-once event the lost-tells sweep reads", async () => {
    const p = product();
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    await tellSetupUnrun(p, { target, version: V1 }, setup("unrun"), { tell: teller(false).tell });
    expect(await getSetting(setupToldKey(target))).toBe("");
    const { tell, said } = teller();
    await tellSetupUnrun(p, { target, version: V1 }, setup("unrun"), { tell });
    expect(said).toHaveLength(1);
    expect(TOLD_EVENTS).toContain("soak_setup_unrun");
  });
});
