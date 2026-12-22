/**
 * The git processes a landing starts (AFK-14743): its ask reads main and
 * the branch once for both calls, and its turn reads from git's files and
 * afk's copy what it already holds. Counted through the exec relay, as
 * `startsOf` counts them, on real git.
 *
 * One of the lander's test files; the stand-ins every one of them opens
 * with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { holdLanding, requestLanding } from "./lander";
import { startsOf } from "./exec-relay-testing";
import { commit, git, push, world } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

// Each case runs real git, so a starved host takes it past the suite's 15 s (AFK-2468).
vi.setConfig({ testTimeout: 60_000 });

vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const FILES = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n", "shared.txt": "one\ntwo\nthree\n" };

/** A branch of its own off main as the work clone last fetched it, pushed. */
function pushed(w: Awaited<ReturnType<typeof world>>, ref: string, name: string, text: string) {
  git(w.work, "fetch", "-q", "origin");
  git(w.work, "checkout", "-q", "-B", name, "origin/main");
  commit(w.work, "shared.txt", text, `Change ${name}`);
  push(w.bare, w.work, ref, name);
}

const ask = (productId: string, ref: string, branch: string) => ({ productId, repoName: "app", sessionId: null, ref, todoRef: ref, branch });

describe("the git a landing starts (AFK-14743)", () => {
  it("starts none for a second preview, nor for the confirming call's own reads, of the same main and branch", async () => {
    const w = await world(FILES);
    pushed(w, "AFK-1", "mine", "one\nMINE\nthree\n");
    const first = await requestLanding(ask(w.product.id, "AFK-1", "mine"));
    if (!("preview" in first)) throw new Error("the first call should only preview");
    // 13 at main a48ffb8: the tip, HEAD, the merge-base, its roots, the branches, main's checks, two diffs, the trial's four and the subjects.
    const again = await startsOf("git", () => requestLanding(ask(w.product.id, "AFK-1", "mine")));
    expect(again.result).toEqual(first);
    expect(again.forked + again.relayed).toBe(0);
  });

  it("reads a preview again where its trial couldn't say, keeping nothing of it", async () => {
    const w = await world(FILES);
    // A branch whose every commit main already carries as a patch: the trial replays nothing, so it says nothing.
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "same", "origin/main");
    commit(w.work, "shared.txt", "one\nSAME\nthree\n", "Same");
    push(w.bare, w.work, "AFK-4", "same");
    commit(w.repo.localPath, "shared.txt", "one\nSAME\nthree\n", "Same, on main");
    const first = await requestLanding(ask(w.product.id, "AFK-4", "same"));
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const again = await startsOf("git", () => requestLanding(ask(w.product.id, "AFK-4", "same")));
    expect(again.result).toEqual(first);
    // The preview's own diff, read again, where a kept ask would have started none.
    expect(again.forked + again.relayed).toBeGreaterThan(0);
  });

  it("reads main anew where it moved between the preview and the confirming call, and hears the conflict it meets now", async () => {
    const w = await world(FILES);
    pushed(w, "AFK-2", "mine", "one\nMINE\nthree\n");
    const first = await requestLanding(ask(w.product.id, "AFK-2", "mine"));
    if (!("preview" in first)) throw new Error("the first call should only preview");
    expect(first.conflict).toBeUndefined();
    commit(w.repo.localPath, "shared.txt", "one\nTHEIRS\nthree\n", "Theirs");
    const second = await requestLanding({ ...ask(w.product.id, "AFK-2", "mine"), confirm: { what: "land mine", paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should make a landing");
    expect(second.landing.state).toBe("conflict");
    expect(second.landing.result).toMatchObject({ conflict: { files: ["shared.txt"], met: [{ subject: "Theirs" }] } });
  });

  it("lands a plain change, confirming call and turn together, in at most half the git it started before", async () => {
    const w = await world(FILES);
    pushed(w, "AFK-3", "mine", "one\nMINE\nthree\n");
    const first = await requestLanding(ask(w.product.id, "AFK-3", "mine"));
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const { result, forked, relayed } = await startsOf("git", async () => {
      const second = await requestLanding({ ...ask(w.product.id, "AFK-3", "mine"), confirm: { what: "land mine", paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should make a landing");
      return await holdLanding(second.landing.id, 60_000);
    });
    expect(result?.state).toBe("landed");
    // 55 at main a48ffb8, the confirming call's 13 among them; 20 at AFK-14743's change, the bare's mirror of the new main among them.
    expect(forked + relayed).toBeLessThanOrEqual(27);
  });
});
