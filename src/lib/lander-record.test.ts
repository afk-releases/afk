/**
 * The git of record (AFK-648): pushing main through afk's App or another
 * host's token, a stray write to the record, overlap between branches in
 * flight, and journeys at landing.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import type { HostRoute } from "./git-hosts";
import type { OpsSettled, OpsTell } from "./ops-tell";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { gitServer } from "./git-host-testing";
import * as storeJourneyAnswers from "./store/bound/journey-answers";
import * as storeJourneyRecordings from "./store/bound/journey-recordings";
import * as storeJourneyRuns from "./store/bound/journey-runs";
import * as storeJourneys from "./store/bound/journeys";
import * as storeProducts from "./store/bound/products";
import * as storeSettings from "./store/bound/settings";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { closedNamespaces, prepareBare } from "./git-remote";
import { recorded } from "./check-place";
import type { Product } from "./domain/products";
import type { RouteReads } from "./push-route";
import { catchUpMain, heldRecordReads, overlapsToTell, overlapsWith, pushFaultRetry, requestLanding, sharesWith } from "./lander";
import { checkDrift, checkScheduledRun, driftRaisedKey, scheduledFailedKey } from "./lander-sweep";
import type { CheckRun } from "./domain/chrome-status";
import type { RoleJob } from "./domain/jobs";
import { log } from "./log";
import { putBackStamp } from "./lost-tells";
import type { ToldStamp } from "./told-stamp";
import { fakePlace, OWN_CHECKS, theirRuns, AUTHOR, git, commit, world, viaApp, push, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { sandbox, gitHosts } = await vi.hoisted(async () => await import("./lander-stand-ins"));


// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468). In a cell pod at 2 CPUs beside eight busy
// loops, one run at 15 s timed out five cases at 15.07 to 15.16 s; two runs at
// 60 s passed whole, with 5 and 14 cases past 15 s, the slowest at 34 and 51 s.
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
// A hub's disk (AFK-5905): the lander's scratch is a disk of its own beside
// afk's home, so a rename from it into the clips fails as the kernel fails it.
// Paths as ./repo-path reads them under vitest, since this factory can't import it.
vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  const { tmpdir } = await import("node:os");
  const { default: path } = await import("node:path");
  const rename: typeof fs.rename = async (from, to) => {
    const under = (p: unknown, root: string) => path.resolve(String(p)).startsWith(root + path.sep);
    if (under(from, path.join(tmpdir(), "afk-test-lander")) && under(to, path.join(process.env.AFK_HOME!, "clips"))) {
      throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: "EXDEV", errno: -18, syscall: "rename" });
    }
    return fs.rename(from, to);
  };
  return { ...fs, rename, default: { ...fs, rename } };
});


/** A land route through a client's git connection (AFK-9811), its credential stood in rather than read from the store. */
const route = (over: Partial<HostRoute>): HostRoute => ({
  id: "h",
  connectionId: "k",
  clientId: "c",
  clientName: "Acme",
  name: "127.0.0.1",
  purpose: "land",
  productId: null,
  host: "127.0.0.1",
  repos: ["acme/x"],
  kind: "token",
  credentialRef: "unused",
  pin: null,
  // A fixture on this machine, as only an Admin at All clients makes one.
  fixture: true,
  ...over,
});

/**
 * A git of record cloned bare from a world's checkout, and, given `other`, a
 * clone of it someone else writes it from: copies of the clones git made
 * once for each main a fresh checkout holds (AFK-13115), as `world` copies
 * its repos, each origin pointed where `git clone` would have pointed it. A
 * checkout holding more than its main is cloned by git as before.
 */
const recordTemplates = new Map<string, Promise<{ checkout: string; record: string; other: string }>>();
async function cloneRecord(checkout: string, record: string, other?: string) {
  const heads = path.join(/*turbopackIgnore: true*/ checkout, ".git", "refs", "heads");
  const fresh = readdirSync(heads).join() === "main" && !existsSync(path.join(/*turbopackIgnore: true*/ checkout, ".git", "packed-refs"));
  if (!fresh) {
    execFileSync("git", ["clone", "-q", "--bare", checkout, record], { cwd: tmpdir() });
    if (other) execFileSync("git", ["clone", "-q", record, other], { cwd: tmpdir() });
    return;
  }
  const tip = readFileSync(path.join(/*turbopackIgnore: true*/ heads, "main"), "utf8").trim();
  let made = recordTemplates.get(tip);
  if (!made) {
    made = (async () => {
      const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ sandbox.home, "record-template-"));
      const t = { checkout, record: path.join(/*turbopackIgnore: true*/ dir, "record.git"), other: path.join(/*turbopackIgnore: true*/ dir, "other") };
      execFileSync("git", ["clone", "-q", "--bare", checkout, t.record], { cwd: tmpdir() });
      execFileSync("git", ["clone", "-q", t.record, t.other], { cwd: tmpdir() });
      return t;
    })();
    recordTemplates.set(tip, made);
  }
  const t = await made;
  const copy = (from: string, to: string, url: string, was: string) => {
    cpSync(/*turbopackIgnore: true*/ from, to, { recursive: true });
    const dotGit = path.join(/*turbopackIgnore: true*/ to, ".git");
    const file = path.join(/*turbopackIgnore: true*/ existsSync(dotGit) ? dotGit : to, "config");
    writeFileSync(file, readFileSync(/*turbopackIgnore: true*/ file, "utf8").replace(`url = ${was}\n`, `url = ${url}\n`));
  };
  copy(t.record, record, checkout, t.checkout);
  if (other) copy(t.other, other, record, t.record);
}

describe("the worlds' own repos (AFK-13115)", () => {
  // Each reads the stand-in against what git itself leaves: a fetch into a copy of the bare, a clone of the checkout.
  it("push leaves the bare holding the branch as a fetch of the work clone's HEAD does", async () => {
    const w = await world();
    commit(w.work, "a/b.txt", "b\n", "B");
    commit(w.work, "c.txt", "c\n", "C");
    const fetched = path.join(sandbox.home, `fetched-${w.product.slug}.git`);
    cpSync(w.bare, fetched, { recursive: true });
    git(fetched, "fetch", "-q", w.work, "+HEAD:refs/heads/s/AFK-1/b");
    push(w.bare, w.work, "AFK-1", "b");
    const objects = (bare: string) => git(bare, "rev-list", "--objects", "refs/heads/s/AFK-1/b");
    expect(git(w.bare, "rev-parse", "s/AFK-1/b", "s/AFK-1/b^{tree}")).toBe(git(fetched, "rev-parse", "s/AFK-1/b", "s/AFK-1/b^{tree}"));
    expect(objects(w.bare)).toBe(objects(fetched));
    expect(git(w.bare, "for-each-ref")).toBe(git(fetched, "for-each-ref"));
    // A clone of the bare, as the lander makes, reads the commit's files.
    const clone = path.join(sandbox.home, `clone-${w.product.slug}`);
    execFileSync("git", ["clone", "-q", "-b", "s/AFK-1/b", w.bare, clone], { cwd: tmpdir() });
    expect(readFileSync(path.join(clone, "a", "b.txt"), "utf8")).toBe("b\n");
  });

  it("a record and its writer's clone are as git clones them from the checkout", async () => {
    for (const w of [await world(), await world()]) {
      const record = path.join(sandbox.home, `record-${w.product.slug}.git`);
      const other = path.join(sandbox.home, `other-${w.product.slug}`);
      await cloneRecord(w.repo.localPath, record, other);
      const cloned = path.join(sandbox.home, `cloned-${w.product.slug}.git`);
      execFileSync("git", ["clone", "-q", "--bare", w.repo.localPath, cloned], { cwd: tmpdir() });
      const otherCloned = path.join(sandbox.home, `other-cloned-${w.product.slug}`);
      execFileSync("git", ["clone", "-q", cloned, otherCloned], { cwd: tmpdir() });
      const read = (repo: string) => ({ refs: git(repo, "for-each-ref"), origin: git(repo, "config", "remote.origin.url") });
      expect({ record: read(record), other: { ...read(other), status: git(other, "status", "--porcelain") } }).toEqual({
        record: { ...read(cloned), origin: w.repo.localPath },
        other: { ...read(otherCloned), origin: record, status: "" },
      });
    }
  });
});

describe("the git of record", () => {
  it("refuses a workflow change on a repo the App pushes before main moves", async () => {
    const w = await world();
    commit(w.work, ".github/workflows/ci.yml", "on: push\n", "CI");
    push(w.bare, w.work, "AFK-22", "wf");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    viaApp(w);
    const done = await land(w.product.id, "AFK-22", "wf");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/can't push a workflow change \(\.github\/workflows\/ci\.yml\).*the user's own act/);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    expect(git(w.bare, "rev-parse", "main")).toBe(before);
  });

  it("lands every repo straight onto main through the App, and never opens a pull request", async () => {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    commit(w.work, "z.txt", "z\n", "Z");
    push(w.bare, w.work, "AFK-23", "direct");
    const app = viaApp(w);
    const done = await land(w.product.id, "AFK-23", "direct");
    expect(done.state).toBe("landed");
    expect(done.result?.what).toBe("land direct");
    expect(app.pushed).toEqual([done.landedSha]);
    // With no release branch, it is main the App pushes (AFK-1060).
    expect(app.pushedTo).toEqual(["main"]);
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("Z");
  });

  /** Another client's product naming a repo under `owner`. */
  async function theirsUnder(owner: string) {
    const { createClient } = await import("./store/bound/clients");
    const theirs = await storeProducts.createProduct(`theirs ${owner}`, { clientId: (await createClient(`other ${owner}`)).id });
    await storeProducts.createProductRepo(theirs.id, "api", { remoteUrl: `https://github.com/${owner}/api` });
  }

  it("never lands as the App a repo under a GitHub owner another client's product named first (AFK-7629)", async () => {
    const owner = `globex-${Math.random().toString(36).slice(2)}`;
    await theirsUnder(owner);
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: `https://github.com/${owner}/x` });
    commit(w.work, "z.txt", "z\n", "Z");
    push(w.bare, w.work, "AFK-23", "fenced");
    const app = viaApp(w);
    await land(w.product.id, "AFK-23", "fenced");
    expect(app.pushed).toEqual([]);
  });

  it("lands as the App under an owner this client named first, though another client names it since (AFK-7629)", async () => {
    const owner = `globex-${Math.random().toString(36).slice(2)}`;
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: `https://github.com/${owner}/x` });
    await theirsUnder(owner);
    commit(w.work, "z.txt", "z\n", "Z");
    push(w.bare, w.work, "AFK-23", "first");
    const app = viaApp(w);
    const done = await land(w.product.id, "AFK-23", "first");
    expect(app.pushed).toEqual([done.landedSha]);
  });

  it("calls a refused push failed, and puts main back in the checkout and on afk's remote", async () => {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    commit(w.work, "r.txt", "r\n", "R");
    push(w.bare, w.work, "AFK-24", "refused");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    viaApp(w, { refuse: "GitHub refused acme/x main" });
    const done = await land(w.product.id, "AFK-24", "refused");
    expect(done.state).toBe("failed");
    expect(done.landedSha).toBeNull();
    expect(done.result?.error).toMatch(/refused the push, so nothing landed: GitHub refused/);
    expect(done.result?.main).toBe(`put back at ${before.slice(0, 7)}`);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    expect(git(w.bare, "rev-parse", "main")).toBe(before);
    // The branch stays, to land again.
    expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe("refs/heads/s/AFK-24/refused");
  });
  describe("a push the git of record answers with a server error (AFK-4946)", () => {
    const FAULT = "GitHub answered the push of acme/x main → 0000000 with a server error: !\trefs/heads/main:refs/heads/main\t[remote rejected] (Internal Server Error)";
    function noPauses() {
      const was = pushFaultRetry.delaysMs;
      pushFaultRetry.delaysMs = [0, 0, 0];
      onTestFinished(() => void (pushFaultRetry.delaysMs = was));
    }
    /** Send a landing back to its Do the first time it fails on the lander's side, so `land` sees the end. */
    function noRequeue() {
      const was = process.env.AFK_LANDER_REQUEUE_FOR_MS;
      process.env.AFK_LANDER_REQUEUE_FOR_MS = "0";
      onTestFinished(() => {
        if (was === undefined) delete process.env.AFK_LANDER_REQUEUE_FOR_MS;
        else process.env.AFK_LANDER_REQUEUE_FOR_MS = was;
      });
    }
    async function faulted() {
      let checked = 0;
      const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, fakePlace({ outcome: (c) => (c === "ok" && checked++, null) }));
      await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
      git(w.work, "pull", "-q");
      commit(w.work, "f.txt", "f\n", "F");
      return { w, checked: () => checked };
    }

    it("tries the push again within the landing, and lands with each check run once", async () => {
      noPauses();
      const { w, checked } = await faulted();
      push(w.bare, w.work, "AFK-4946", "once");
      const app = viaApp(w, { faults: [FAULT] });
      const done = await land(w.product.id, "AFK-4946", "once");
      expect(done.state).toBe("landed");
      expect(app.pushCalls).toBe(2);
      expect(app.pushed).toEqual([done.landedSha]);
      expect(checked()).toBe(1);
      // The row lists the faulted push, landed or not.
      expect(done.result?.pushFaults).toEqual([{ at: expect.any(String), reason: "Internal Server Error", requestId: null }]);
    });

    it("ends a push that met a server error on every try failed on the lander's side, naming the error, with main put back", async () => {
      noPauses();
      noRequeue();
      const { w, checked } = await faulted();
      push(w.bare, w.work, "AFK-4946", "every");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const app = viaApp(w, { faults: [FAULT, FAULT, FAULT, FAULT] });
      const done = await land(w.product.id, "AFK-4946", "every");
      expect(done.state).toBe("failed");
      expect(app.pushCalls).toBe(4);
      expect(checked()).toBe(1);
      expect(done.result?.infrastructure).toBe("push");
      expect(done.result?.error).toMatch(/^the git of record answered the push with a server error on each of 4 tries \(Internal Server Error\), its fault, not your change's, so nothing landed\. Call land again with the same branch; there is nothing to fix/);
      expect(done.result?.error).not.toContain("never force or follow it");
      expect(done.result?.tries).toEqual([{ at: expect.any(String), kind: "push", error: expect.stringMatching(/^the git of record answered the push with a server error/) }]);
      expect(done.result?.pushFaults).toHaveLength(4);
      expect(done.result?.main).toBe(`put back at ${before.slice(0, 7)}`);
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(git(w.bare, "rev-parse", "main")).toBe(before);
    });

    it("lands where GitHub took the push despite answering every try with a server error", async () => {
      noPauses();
      noRequeue();
      const { w } = await faulted();
      const record = mkdtempSync(path.join(tmpdir(), "afk-record-"));
      await cloneRecord(w.repo.localPath, record);
      push(w.bare, w.work, "AFK-4946", "taken");
      const app = viaApp(w, { record, faults: [FAULT, FAULT, FAULT, FAULT], takenDespite: [4] });
      const done = await land(w.product.id, "AFK-4946", "taken");
      expect(done.state).toBe("landed");
      expect(app.pushCalls).toBe(4);
      expect(git(record, "rev-parse", "main")).toBe(done.landedSha);
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(done.landedSha);
      expect(done.result?.pushed).toMatch(/the git of record holds it, though it answered every push with a server error/);
    });

    it("stops trying where the kill switch is thrown between tries, with the switch's words and nothing to run again", async () => {
      noPauses();
      const { recordKillSwitch, killSwitchRefusal } = await import("./kill-switch");
      onTestFinished(async () => void (await recordKillSwitch({ act: "release", person: null, personName: "ops on call", why: "drill over" })));
      const { w } = await faulted();
      push(w.bare, w.work, "AFK-4946", "thrown");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const app = viaApp(w, { faults: [FAULT, FAULT, FAULT, FAULT], onFault: async () => void (await recordKillSwitch({ act: "engage", person: null, personName: "ops on call", why: "a drill" })) });
      const done = await land(w.product.id, "AFK-4946", "thrown");
      expect(done.state).toBe("failed");
      expect(app.pushCalls).toBe(1);
      expect(done.result?.error).toBe(await killSwitchRefusal("This landing"));
      expect(done.result?.infrastructure).toBeUndefined();
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    });

    it("stamps the main it moved from beside its commit as it moves main, and clears both as it puts main back (AFK-11423)", async () => {
      noPauses();
      const { w } = await faulted();
      push(w.bare, w.work, "AFK-11423", "stamped");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const { landingsOfRef } = await import("./store/bound/landings");
      let seen: { landedSha: string | null; movedFrom: string | null } | null = null;
      const app = viaApp(w, {
        faults: ["GitHub refused acme/x main → 0000000: !\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)"],
        onFault: async () => void (seen = (await landingsOfRef(w.product.id, "AFK-11423"))[0]),
      });
      const done = await land(w.product.id, "AFK-11423", "stamped");
      expect(app.pushCalls).toBe(1);
      expect(seen).toMatchObject({ landedSha: expect.stringMatching(/^[0-9a-f]{40}$/), movedFrom: before });
      expect(done).toMatchObject({ state: "failed", landedSha: null, movedFrom: null });
      expect(done.result?.main).toBe(`put back at ${before.slice(0, 7)}`);
    });

    it("ends a non-fast-forward as before, after one try", async () => {
      noPauses();
      const { w } = await faulted();
      push(w.bare, w.work, "AFK-4946", "nff");
      const app = viaApp(w, { faults: ["GitHub refused acme/x main → 0000000: !\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward). A rejected non-fast-forward means something other than afk's App wrote main on GitHub: never force or follow it"] });
      const done = await land(w.product.id, "AFK-4946", "nff");
      expect(done.state).toBe("failed");
      expect(app.pushCalls).toBe(1);
      expect(done.result?.infrastructure).toBeUndefined();
      expect(done.result?.tries).toBeUndefined();
      expect(done.result?.error).toMatch(/^the git of record refused the push, so nothing landed: GitHub refused[\s\S]*never force or follow it/);
    });
  });

  describe("on another host, with a token (AFK-2635)", () => {
    const TOKEN = `fixture-${Math.random().toString(36).slice(2)}`;
    /** A git host on loopback holding the repo's main, and an entry naming it. */
    async function onHost(w: Awaited<ReturnType<typeof world>>) {
      const root = mkdtempSync(path.join(tmpdir(), "afk-lander-host-"));
      const record = path.join(root, "acme", "x.git");
      mkdirSync(path.dirname(record), { recursive: true });
      await cloneRecord(w.repo.localPath, record);
      const server = await gitServer(root, TOKEN);
      onTestFinished(() => void server.close());
      await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: server.url("acme/x") });
      gitHosts.list = [route({ host: "127.0.0.1", kind: "token", credential: { kind: "token", user: null, token: TOKEN }, pin: null })];
      onTestFinished(() => void (gitHosts.list = []));
      return record;
    }

    it("lands straight onto main and pushes it to the host, fast-forward", async () => {
      const w = await world();
      const record = await onHost(w);
      commit(w.work, "h.txt", "h\n", "H");
      push(w.bare, w.work, "AFK-25", "host");
      const done = await land(w.product.id, "AFK-25", "host");
      expect(done.state).toBe("landed");
      expect(done.result?.pushed).toBe(`127.0.0.1/acme/x main → ${done.landedSha!.slice(0, 7)} as afk`);
      expect(git(record, "rev-parse", "main")).toBe(done.landedSha);
      // Only main reached the host.
      expect(git(record, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    });

    it("calls a push the host refuses failed, and puts main back", async () => {
      const w = await world();
      const record = await onHost(w);
      writeFileSync(path.join(record, "hooks", "pre-receive"), "#!/bin/sh\necho 'main is protected' >&2\nexit 1\n");
      chmodSync(path.join(record, "hooks", "pre-receive"), 0o755);
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      commit(w.work, "r.txt", "r\n", "R");
      push(w.bare, w.work, "AFK-26", "refused");
      const done = await land(w.product.id, "AFK-26", "refused");
      expect(done.state).toBe("failed");
      expect(done.landedSha).toBeNull();
      expect(done.result?.error).toMatch(/refused the push, so nothing landed: 127\.0\.0\.1 refused acme\/x main[\s\S]*main is protected/);
      expect(done.result?.error).not.toContain(TOKEN);
      expect(done.result?.main).toBe(`put back at ${before.slice(0, 7)}`);
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(git(w.bare, "rev-parse", "main")).toBe(before);
      expect(git(record, "rev-parse", "main")).toBe(before);
    });

    it("refuses a landing when the host's main holds a commit afk's lacks, read with the entry's token", async () => {
      const w = await world();
      const record = await onHost(w);
      const other = mkdtempSync(path.join(tmpdir(), "afk-lander-host-other-"));
      execFileSync("git", ["clone", "-q", record, other], { cwd: tmpdir() });
      const stray = commit(other, "bot.txt", "bot\n", "chore: bot");
      git(other, "push", "-q", "origin", "HEAD:main");
      commit(w.work, "s.txt", "s\n", "S");
      push(w.bare, w.work, "AFK-27", "stray");
      const done = await land(w.product.id, "AFK-27", "stray");
      expect(done.state).toBe("failed");
      expect(done.result?.record).toMatchObject({ record: stray, count: 1, catchUp: true });
      expect(done.result?.error).toMatch(/Only afk may write main there/);
      expect(git(record, "rev-parse", "main")).toBe(stray);
    });

    it("pushes to the repo's push branch in place of main, guards it, and pushes main again once it is cleared (AFK-10294)", async () => {
      const w = await world();
      const record = await onHost(w);
      await storeProducts.updateProductRepo(w.product.id, "app", { pushBranch: "afk/line" });
      const mainBefore = git(record, "rev-parse", "main");
      commit(w.work, "p.txt", "p\n", "P");
      push(w.bare, w.work, "AFK-28", "line");
      const done = await land(w.product.id, "AFK-28", "line");
      expect(done.state).toBe("landed");
      // The branch is made where it was missing, and main there stays put.
      expect(done.result?.pushed).toBe(`127.0.0.1/acme/x afk/line → ${done.landedSha!.slice(0, 7)} as afk`);
      expect(git(record, "rev-parse", "afk/line")).toBe(done.landedSha);
      expect(git(record, "rev-parse", "main")).toBe(mainBefore);

      // A commit on the record's main is the client's own, and stops no landing.
      const other = mkdtempSync(path.join(tmpdir(), "afk-lander-host-other-"));
      execFileSync("git", ["clone", "-q", record, other], { cwd: tmpdir() });
      const theirs = commit(other, "ci.txt", "ci\n", "chore: their CI");
      git(other, "push", "-q", "origin", "HEAD:main");
      commit(w.work, "q.txt", "q\n", "Q");
      push(w.bare, w.work, "AFK-28", "past-main");
      const past = await land(w.product.id, "AFK-28", "past-main");
      expect(past.state).toBe("landed");
      expect(git(record, "rev-parse", "afk/line")).toBe(past.landedSha);
      expect(git(record, "rev-parse", "main")).toBe(theirs);

      // A commit on the push branch by anything but afk stops the next landing, naming the branch.
      git(other, "fetch", "-q", "origin");
      git(other, "checkout", "-q", "-B", "line", "origin/afk/line");
      const stray = commit(other, "stray.txt", "s\n", "Stray");
      git(other, "push", "-q", "origin", "HEAD:afk/line");
      commit(w.work, "r.txt", "r\n", "R");
      push(w.bare, w.work, "AFK-28", "stray");
      const refused = await land(w.product.id, "AFK-28", "stray");
      expect(refused.state).toBe("failed");
      expect(refused.result?.record).toMatchObject({ record: stray, branch: "afk/line", catchUp: true });
      expect(refused.result?.error).toMatch(/on afk\/line that afk's main lacks.*Only afk may write afk\/line there/);

      // Cleared, the record's main is guarded again: it holds a commit afk's main lacks, so today's words stop the landing.
      await storeProducts.updateProductRepo(w.product.id, "app", { pushBranch: null });
      const cleared = await land(w.product.id, "AFK-28", "stray");
      expect(cleared.state).toBe("failed");
      expect(cleared.result?.record).toMatchObject({ record: theirs, catchUp: false });
      expect(cleared.result?.record).not.toHaveProperty("branch");
      expect(cleared.result?.error).toMatch(/on main that afk's main lacks.*Only afk may write main there/);
    });

    it("pushes main to the host once a cleared push branch leaves main aligned (AFK-10294)", async () => {
      const w = await world();
      const record = await onHost(w);
      await storeProducts.updateProductRepo(w.product.id, "app", { pushBranch: "afk/line" });
      commit(w.work, "s.txt", "s\n", "S");
      push(w.bare, w.work, "AFK-29", "line");
      const first = await land(w.product.id, "AFK-29", "line");
      expect(first.state).toBe("landed");
      await storeProducts.updateProductRepo(w.product.id, "app", { pushBranch: null });
      git(w.work, "fetch", "-q");
      git(w.work, "reset", "-q", "--hard", "origin/main");
      commit(w.work, "t.txt", "t\n", "T");
      push(w.bare, w.work, "AFK-29", "main");
      const done = await land(w.product.id, "AFK-29", "main");
      expect(done.state).toBe("landed");
      expect(done.result?.pushed).toBe(`127.0.0.1/acme/x main → ${done.landedSha!.slice(0, 7)} as afk`);
      expect(git(record, "rev-parse", "main")).toBe(done.landedSha);
      expect(git(record, "rev-parse", "afk/line")).toBe(first.landedSha);
    });
  });
});

describe("on another host, over SSH, when its key isn't the pinned one (AFK-10007)", () => {
  // A host on this machine, as only a fixture an Admin at All clients named is, so no lookup stands before the scan.
  const PINNED = "127.0.0.1 ssh-ed25519 Zml4dHVyZS1waW5uZWQta2V5";
  const SHOWN = "127.0.0.1 ssh-ed25519 Zml4dHVyZS1zaG93bi1rZXk=";
  async function onSshHost(w: Awaited<ReturnType<typeof world>>, pin: string | null, shown: string) {
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "git@127.0.0.1:acme/x.git" });
    gitHosts.list = [route({ host: "127.0.0.1", kind: "deploy-key", credential: { kind: "deploy-key", privateKey: "fixture" }, pin })];
    gitHosts.scan = async () => shown;
    onTestFinished(() => void ((gitHosts.list = []), (gitHosts.scan = undefined)));
  }

  it("fails the landing at once, naming both keys and the Admin's confirm, and holds no queue", async () => {
    const w = await world();
    await onSshHost(w, PINNED, SHOWN);
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    commit(w.work, "k.txt", "k\n", "K");
    push(w.bare, w.work, "AFK-28", "rotated");
    const done = await land(w.product.id, "AFK-28", "rotated");
    expect(done.state).toBe("failed");
    expect(done.landedSha).toBeNull();
    expect(done.result?.infrastructure).toBeUndefined();
    expect(done.result?.tries).toBeUndefined();
    expect(done.result?.error).toMatch(/127\.0\.0\.1's ssh-ed25519 key is SHA256:\S+, not the pinned SHA256:\S+: refused before any push/);
    expect(done.result?.error).toMatch(/Check the connection in Acme's Settings › Connections, and confirm the new key/);
    expect(done.result?.error).not.toMatch(/there is nothing to fix/);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    // The next landing on the repo isn't held behind it, and meets the same refusal at once.
    commit(w.work, "l.txt", "l\n", "L");
    push(w.bare, w.work, "AFK-29", "next");
    const next = await land(w.product.id, "AFK-29", "next");
    expect(next.state).toBe("failed");
    expect(next.result?.infrastructure).toBeUndefined();
  });

  it("fails a landing at once where the host's key was never pinned", async () => {
    const w = await world();
    await onSshHost(w, null, SHOWN);
    commit(w.work, "u.txt", "u\n", "U");
    push(w.bare, w.work, "AFK-30", "unpinned");
    const done = await land(w.product.id, "AFK-30", "unpinned");
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBeUndefined();
    expect(done.result?.error).toMatch(/key isn't pinned yet: Check the connection in Acme's Settings › Connections, and confirm the key it shows[\s\S]*ask an Admin/);
  });
});

// Each case builds a world of real repos and lands through them: about a
// second alone, and past the 5 s default under a full suite on the Mac, so
// it takes the file's bound.

describe("a stray write to the git of record (AFK-737)", () => {
  /** A git of record (a local bare standing in for GitHub) the checkout pushes to, and a clone someone else writes it from. */
  async function recorded(w: Awaited<ReturnType<typeof world>>) {
    const record = path.join(sandbox.home, `record-${w.product.slug}.git`);
    const other = path.join(sandbox.home, `other-${w.product.slug}`);
    await cloneRecord(w.repo.localPath, record, other);
    git(w.repo.localPath, "remote", "add", "origin", record);
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    const write = (file: string, message: string) => {
      const sha = commit(other, file, `${file}\n`, message);
      git(other, "push", "-q", "origin", "HEAD:main");
      return sha;
    };
    return { record, write, product: (await storeProducts.getProduct(w.product.id))! };
  }

  it("lands an aligned repo as before, and pushes it", async () => {
    const w = await world();
    const r = await recorded(w);
    commit(w.work, "a.txt", "a\n", "A");
    push(w.bare, w.work, "AFK-30", "aligned");
    const done = await land(w.product.id, "AFK-30", "aligned");
    expect(done.state).toBe("landed");
    expect(done.result?.pushed).toBe("origin main");
    expect(git(r.record, "rev-parse", "main")).toBe(done.landedSha);
  });

  it("refuses a landing when the record has commits afk's main lacks, naming both tips and the commits", async () => {
    const w = await world();
    const r = await recorded(w);
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const foreign = r.write("bot.txt", "chore(release): 1.2.3");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-31", "refused");

    const done = await land(w.product.id, "AFK-31", "refused");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toContain(`record at ${foreign.slice(0, 7)}, afk at ${before.slice(0, 7)}`);
    expect(done.result?.error).toMatch(/Only afk may write main there.*catch_up_main\(app\)/);
    expect(done.result?.record).toMatchObject({
      record: foreign,
      main: before,
      count: 1,
      catchUp: true,
      foreign: [{ sha: foreign, author: "session <s@afk.invalid>", subject: "chore(release): 1.2.3" }],
    });
    // No check ran, nothing moved, nothing was forced or followed.
    expect(await theirRuns(done.id)).toEqual([]);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    expect(git(w.bare, "rev-parse", "main")).toBe(before);
    expect(git(r.record, "rev-parse", "main")).toBe(foreign);

    // Caught up verbatim, the same branch lands on top of it.
    expect(await catchUpMain(r.product, r.product.repos[0])).toMatchObject({ state: "caught_up", from: before, to: foreign, count: 1 });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(foreign);
    expect(git(w.bare, "rev-parse", "main")).toBe(foreign);
    expect(await catchUpMain(r.product, r.product.repos[0])).toEqual({ state: "aligned", main: foreign });
    const again = await land(w.product.id, "AFK-31", "refused");
    expect(again.state).toBe("landed");
    expect(git(r.record, "rev-parse", "main")).toBe(again.landedSha);
    expect(git(r.record, "rev-parse", "main~1")).toBe(foreign);
  });

  it("refuses a diverged main, and will not catch it up", async () => {
    const w = await world();
    const r = await recorded(w);
    const foreign = r.write("bot.txt", "Merge pull request #1");
    const ours = commit(w.repo.localPath, "held.txt", "h\n", "Ours");
    await prepareBare(w.bare, w.repo.localPath);
    git(w.work, "pull", "-q");
    commit(w.work, "c.txt", "c\n", "C");
    push(w.bare, w.work, "AFK-32", "diverged");

    const done = await land(w.product.id, "AFK-32", "diverged");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/have diverged, so a person decides/);
    expect(done.result?.record).toMatchObject({ record: foreign, main: ours, catchUp: false });
    await expect(catchUpMain(r.product, r.product.repos[0])).rejects.toThrow(
      new RegExp(`afk's main \\(${ours.slice(0, 7)}\\) and the git of record's \\(${foreign.slice(0, 7)}\\) have diverged`),
    );
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(ours);
  });

  it("reads GitHub's main as the App on a repo the App pushes", async () => {
    const w = await world();
    const r = await recorded(w);
    const foreign = r.write("ui.txt", "Edit on github.com");
    commit(w.work, "d.txt", "d\n", "D");
    push(w.bare, w.work, "AFK-33", "app");
    const app = viaApp(w, { record: r.record });
    const done = await land(w.product.id, "AFK-33", "app");
    expect(done.state).toBe("failed");
    expect(done.result?.record).toMatchObject({ record: foreign, catchUp: true });
    expect(app.pushed).toEqual([]);
  });

  describe("catching up a repo that holds its push (AFK-7640)", () => {
    /** The Push button's reads, stood in: the App reaching acme/x where `app`, and the products another client has. */
    const reads = (app: boolean, products: Product[] = []): RouteReads => ({
      installs: async () => (app ? [{ id: 1, owner: "acme", selection: "selected", repos: ["x"] }] : []),
      held: async () => [1],
      hosts: async () => [],
      products: async () => products,
      clientName: async () => "Acme",
    });
    async function held(w: Awaited<ReturnType<typeof world>>) {
      const r = await recorded(w);
      await storeProducts.updateProductRepo(w.product.id, "app", { autoPush: false });
      return { ...r, product: (await storeProducts.getProduct(w.product.id))! };
    }

    it("takes a commit a person added to the record, exactly as it is, by the checkout's own remote", async () => {
      const w = await world();
      const r = await held(w);
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const release = r.write("release.txt", "Release 1.4");
      expect(await catchUpMain(r.product, r.product.repos[0], reads(false))).toMatchObject({
        state: "caught_up",
        from: before,
        to: release,
        count: 1,
        commits: [{ sha: release, author: "session <s@afk.invalid>", subject: "Release 1.4" }],
      });
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(release);
      expect(git(w.bare, "rev-parse", "main")).toBe(release);
      expect(git(r.record, "rev-parse", "main")).toBe(release);
      expect(await catchUpMain(r.product, r.product.repos[0], reads(false))).toEqual({ state: "aligned", main: release });
    });

    it("refuses a held repo whose main has diverged from the record's, naming both tips", async () => {
      const w = await world();
      const r = await held(w);
      const foreign = r.write("release.txt", "Release 1.4");
      const ours = commit(w.repo.localPath, "held.txt", "h\n", "Ours");
      await prepareBare(w.bare, w.repo.localPath);
      await expect(catchUpMain(r.product, r.product.repos[0], reads(false))).rejects.toThrow(
        new RegExp(`afk's main \\(${ours.slice(0, 7)}\\) and the git of record's \\(${foreign.slice(0, 7)}\\) have diverged`),
      );
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(ours);
      expect(git(w.bare, "rev-parse", "main")).toBe(ours);
    });

    it("reads the record as afk's App where it reaches the repo, opted in or not", async () => {
      const w = await world();
      const r = await held(w);
      const release = r.write("release.txt", "Release 1.4");
      // No remote of the checkout's own to fall back on: only the App reads it.
      git(w.repo.localPath, "remote", "remove", "origin");
      viaApp(w, { record: r.record });
      expect(await catchUpMain(r.product, r.product.repos[0], reads(true))).toMatchObject({ state: "caught_up", to: release });
      expect(git(w.bare, "rev-parse", "main")).toBe(release);
    });

    it("never reads as the App a place another client's product names, and reads the checkout's own remote", async () => {
      const w = await world();
      const r = await held(w);
      const release = r.write("release.txt", "Release 1.4");
      viaApp(w, { record: r.record, readFails: 1, readError: "read as the App" });
      const theirs = { clientId: "another-client", repos: [{ remoteUrl: "https://github.com/acme/y" }] } as unknown as Product;
      expect(await catchUpMain(r.product, r.product.repos[0], reads(true, [theirs]))).toMatchObject({ state: "caught_up", to: release });
    });
  });

  describe("landing on a repo that holds its push (AFK-7659)", () => {
    /** The Push button's reads, stood in: the App reaching acme/x where `app`. */
    const reads = (app: boolean): RouteReads => ({
      installs: async () => (app ? [{ id: 1, owner: "acme", selection: "selected", repos: ["x"] }] : []),
      held: async () => [1],
      hosts: async () => [],
      products: async () => [],
      clientName: async () => "Acme",
    });
    async function held(w: Awaited<ReturnType<typeof world>>, app = false) {
      const r = await recorded(w);
      await storeProducts.updateProductRepo(w.product.id, "app", { autoPush: false });
      heldRecordReads.reads = reads(app);
      onTestFinished(() => void (heldRecordReads.reads = undefined));
      return { ...r, product: (await storeProducts.getProduct(w.product.id))! };
    }

    it("lands where afk's main is the one ahead, and pushes nothing", async () => {
      const w = await world();
      const r = await held(w);
      const at = git(r.record, "rev-parse", "main");
      commit(w.work, "e.txt", "e\n", "E");
      push(w.bare, w.work, "AFK-34", "ahead");
      const first = await land(w.product.id, "AFK-34", "ahead");
      expect(first.state).toBe("landed");
      expect(first.result?.pushed).toMatch(/^held/);
      expect(first.result?.recordUnread).toBeUndefined();
      // afk's main is ahead of the record now, which is no drift.
      git(w.work, "fetch", "-q");
      git(w.work, "reset", "-q", "--hard", "origin/main");
      commit(w.work, "f.txt", "f\n", "F");
      push(w.bare, w.work, "AFK-34", "ahead-again");
      expect((await land(w.product.id, "AFK-34", "ahead-again")).state).toBe("landed");
      expect(git(r.record, "rev-parse", "main")).toBe(at);
    });

    it("refuses a landing over a person's release commit, naming catch_up_main, and lands once caught up", async () => {
      const w = await world();
      const r = await held(w);
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const release = r.write("release.txt", "Release 1.4");
      commit(w.work, "g.txt", "g\n", "G");
      push(w.bare, w.work, "AFK-35", "over");

      const done = await land(w.product.id, "AFK-35", "over");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toContain(`record at ${release.slice(0, 7)}, afk at ${before.slice(0, 7)}`);
      expect(done.result?.error).toMatch(/app holds its push, so a person pushes it.*catch_up_main\(app\)/);
      expect(done.result?.record).toMatchObject({ record: release, main: before, count: 1, catchUp: true, held: true });
      expect(await theirRuns(done.id)).toEqual([]);
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(git(w.bare, "rev-parse", "main")).toBe(before);

      expect(await catchUpMain(r.product, r.product.repos[0], reads(false))).toMatchObject({ state: "caught_up", to: release });
      const again = await land(w.product.id, "AFK-35", "over");
      expect(again.state).toBe("landed");
      expect(git(w.repo.localPath, "rev-parse", "HEAD~1")).toBe(release);
      expect(git(r.record, "rev-parse", "main")).toBe(release);
    });

    it("refuses a landing where the two mains have diverged, leaving it to a person", async () => {
      const w = await world();
      const r = await held(w);
      const release = r.write("release.txt", "Release 1.4");
      const ours = commit(w.repo.localPath, "held.txt", "h\n", "Ours");
      await prepareBare(w.bare, w.repo.localPath);
      git(w.work, "pull", "-q");
      commit(w.work, "h.txt", "h\n", "H");
      push(w.bare, w.work, "AFK-36", "diverged");

      const done = await land(w.product.id, "AFK-36", "diverged");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toMatch(/app holds its push.*have diverged, so a person decides/);
      expect(done.result?.record).toMatchObject({ record: release, main: ours, catchUp: false, held: true });
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(ours);
    });

    it("reads the record as afk's App where it reaches the repo", async () => {
      const w = await world();
      const r = await held(w, true);
      const release = r.write("release.txt", "Release 1.4");
      // No remote of the checkout's own to fall back on: only the App reads it.
      git(w.repo.localPath, "remote", "remove", "origin");
      const app = viaApp(w, { record: r.record });
      commit(w.work, "i.txt", "i\n", "I");
      push(w.bare, w.work, "AFK-37", "app");
      const done = await land(w.product.id, "AFK-37", "app");
      expect(done.state).toBe("failed");
      expect(done.result?.record).toMatchObject({ record: release, catchUp: true, held: true });
      expect(app.pushed).toEqual([]);
    });

    it("lands when the record can't be read, and says it went unread", async () => {
      const w = await world();
      const r = await held(w);
      r.write("release.txt", "Release 1.4");
      // A remote afk holds no way into, as the hub's checkout of a person's repo is.
      git(w.repo.localPath, "remote", "set-url", "origin", path.join(sandbox.home, "nowhere.git"));
      commit(w.work, "j.txt", "j\n", "J");
      push(w.bare, w.work, "AFK-38", "unread");
      const done = await land(w.product.id, "AFK-38", "unread");
      expect(done.state).toBe("landed");
      expect(done.result?.pushed).toMatch(/^held/);
      expect(done.result?.recordUnread).toMatch(/reading app's git of record failed/);
    });
  });

  it("on a repo releasing into a protected main, pushes only the line's branch and guards it, never the record's main (AFK-1060)", async () => {
    const w = await world();
    const r = await recorded(w);
    await storeProducts.updateProductRepo(w.product.id, "app", { releaseBranch: "afk/line" });
    const app = viaApp(w, { record: r.record });
    const mainBefore = git(r.record, "rev-parse", "main");
    commit(w.work, "f.txt", "f\n", "F");
    push(w.bare, w.work, "AFK-35", "line");
    const done = await land(w.product.id, "AFK-35", "line");
    expect(done.state).toBe("landed");
    expect(done.result?.pushed).toBe(`acme/x afk/line → ${done.landedSha!.slice(0, 7)} as afk's App`);
    expect(app.pushedTo).toEqual(["afk/line"]);
    expect(git(r.record, "rev-parse", "afk/line")).toBe(done.landedSha);
    expect(git(r.record, "rev-parse", "main")).toBe(mainBefore);

    // A person's approved release merges into the record's main with a merge
    // commit afk's main never holds: that is no stray write.
    const merger = path.join(sandbox.home, `merger-${w.product.slug}`);
    execFileSync("git", ["clone", "-q", r.record, merger], { cwd: tmpdir() });
    git(merger, ...AUTHOR, "merge", "--no-ff", "-q", "-m", "Merge pull request #1", "origin/afk/line");
    git(merger, "push", "-q", "origin", "HEAD:main");
    commit(w.work, "g.txt", "g\n", "G");
    push(w.bare, w.work, "AFK-35", "after");
    const after = await land(w.product.id, "AFK-35", "after");
    expect(after.state).toBe("landed");
    expect(git(r.record, "rev-parse", "afk/line")).toBe(after.landedSha);

    // A write to the line's branch by anything but the App is.
    const other = path.join(sandbox.home, `other-${w.product.slug}`);
    git(other, "fetch", "-q", "origin");
    git(other, "checkout", "-q", "-B", "line", "origin/afk/line");
    const stray = commit(other, "stray.txt", "s\n", "Stray");
    git(other, "push", "-q", "origin", "HEAD:afk/line");
    commit(w.work, "h.txt", "h\n", "H");
    push(w.bare, w.work, "AFK-35", "stray");
    const refused = await land(w.product.id, "AFK-35", "stray");
    expect(refused.state).toBe("failed");
    expect(refused.result?.record).toMatchObject({ record: stray, branch: "afk/line", catchUp: true });
    expect(refused.result?.error).toMatch(/on afk\/line that afk's main lacks.*Only afk may write afk\/line there/);
  });

  it("on a repo with a push branch, pushes it to its own remote's branch, and the App to the same, never main (AFK-10294)", async () => {
    const w = await world();
    const r = await recorded(w);
    await storeProducts.updateProductRepo(w.product.id, "app", { pushBranch: "afk/line" });
    const mainBefore = git(r.record, "rev-parse", "main");
    commit(w.work, "k.txt", "k\n", "K");
    push(w.bare, w.work, "AFK-39", "own");
    const own = await land(w.product.id, "AFK-39", "own");
    expect(own.state).toBe("landed");
    expect(own.result?.pushed).toBe("origin afk/line");
    expect(git(r.record, "rev-parse", "afk/line")).toBe(own.landedSha);
    expect(git(r.record, "rev-parse", "main")).toBe(mainBefore);

    const app = viaApp(w, { record: r.record });
    git(w.work, "fetch", "-q");
    git(w.work, "reset", "-q", "--hard", "origin/main");
    commit(w.work, "l.txt", "l\n", "L");
    push(w.bare, w.work, "AFK-39", "app");
    const done = await land(w.product.id, "AFK-39", "app");
    expect(done.state).toBe("landed");
    expect(done.result?.pushed).toBe(`acme/x afk/line → ${done.landedSha!.slice(0, 7)} as afk's App`);
    expect(app.pushedTo).toEqual(["afk/line"]);
    expect(git(r.record, "rev-parse", "main")).toBe(mainBefore);
  });

  it("catches a held repo with a push branch up to that branch, never the record's main (AFK-10294)", async () => {
    const w = await world();
    const r = await recorded(w);
    await storeProducts.updateProductRepo(w.product.id, "app", { autoPush: false, pushBranch: "afk/line" });
    heldRecordReads.reads = { installs: async () => [], hosts: async () => [], products: async () => [], held: async () => [], clientName: async () => "Acme" };
    onTestFinished(() => void (heldRecordReads.reads = undefined));
    const product = (await storeProducts.getProduct(w.product.id))!;
    const reads = heldRecordReads.reads;
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    // The client's main moves, which afk never takes.
    r.write("ci.txt", "chore: their CI");
    expect(await catchUpMain(product, product.repos[0], reads)).toEqual({ state: "aligned", main: before });
    // A person's release commit on the push branch is taken.
    git(r.record, "branch", "afk/line", before);
    const other = path.join(sandbox.home, `other-${w.product.slug}`);
    git(other, "fetch", "-q", "origin");
    git(other, "checkout", "-q", "-B", "line", "origin/afk/line");
    const release = commit(other, "release.txt", "r\n", "Release 1.5");
    git(other, "push", "-q", "origin", "HEAD:afk/line");
    expect(await catchUpMain(product, product.repos[0], reads)).toMatchObject({ state: "caught_up", from: before, to: release, count: 1 });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(release);
  });

  it("is raised by the sweep once per foreign tip, and again only when the wake went out", async () => {
    const w = await world();
    const r = await recorded(w);
    const raised: string[] = [];
    // The ops manager's door (AFK-4905), scripted: `say`, then what the words came to.
    let reply: OpsSettled = { refused: "paused" };
    const raise: OpsTell = async (_p, _how, say, settled) => {
      const said = await say(null);
      if (said) raised.push((said.event.payload as { record: string }).record);
      await settled(said ? reply : { dropped: true });
      return said ? reply : { dropped: true };
    };
    const repo = () => r.product.repos[0];
    expect(await checkDrift(r.product, repo(), raise)).toBeNull();
    const first = r.write("one.txt", "One");
    await checkDrift(r.product, repo(), raise);
    reply = { told: "ops" };
    await checkDrift(r.product, repo(), raise);
    await checkDrift(r.product, repo(), raise);
    // The wake was refused the first time, so it didn't count.
    expect(raised).toEqual([first, first]);
    const second = r.write("two.txt", "Two");
    expect(await checkDrift(r.product, repo(), raise)).toMatchObject({ record: second, count: 2 });
    await checkDrift(r.product, repo(), raise);
    expect(raised).toEqual([first, first, second]);
  });

  it("is raised again once a restart takes the session it woke before its first turn (AFK-5305)", async () => {
    const w = await world();
    const r = await recorded(w);
    const told: ToldStamp[] = [];
    const raise: OpsTell = async (_p, _how, say, settled) => {
      const said = await say(null);
      if (said) told.push((said.event.payload as { told: ToldStamp }).told);
      await settled(said ? { woke: "ops" } : { dropped: true });
      return said ? { woke: "ops" } : { dropped: true };
    };
    const repo = () => r.product.repos[0];
    const tip = r.write("one.txt", "One");
    await checkDrift(r.product, repo(), raise);
    await checkDrift(r.product, repo(), raise);
    expect(told).toEqual([{ kind: "setting", key: driftRaisedKey(r.product.id, repo().name), value: tip }]);
    // The boot sweep reads the stamp off the woken session's event, and the next tick raises the tip again.
    await putBackStamp(r.product.id, told[0]);
    await checkDrift(r.product, repo(), raise);
    expect(told).toHaveLength(2);
  });
});

describe("a scheduled check that fails on main (AFK-9583)", () => {
  const run = (id: string, state: CheckRun["state"], sha = "a".repeat(40)): CheckRun => ({
    id, productId: "", repoName: "app", landingId: null, name: "e2e", trigger: "schedule", sha, state,
    output: `${"setup\n".repeat(2_000)}1 failed: stills.spec.ts`, startedAt: "2026-11-23T03:00:00.000Z", endedAt: "2026-11-23T03:20:00.000Z",
  });
  /** The door, scripted per role: `say`, then what the words came to. */
  const door = () => {
    const told: { job: RoleJob; payload: { check: string; sha: string; run: string; told: ToldStamp }; message: string }[] = [];
    let reply: OpsSettled = { woke: "s" };
    const teller = (job: RoleJob): OpsTell => async (_p, _how, say, settled) => {
      const said = await say(null);
      if (said) told.push({ job, payload: said.event.payload as never, message: String(said.message) });
      const r = said ? reply : { dropped: true as const };
      await settled(r);
      return r;
    };
    return { told, teller, set: (r: OpsSettled) => void (reply = r) };
  };

  it("tells the tech lead once a failing streak, and again only after a passing run ends it", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead", "ops_manager"] as RoleJob[] };
    const d = door();
    await checkScheduledRun(product, w.repo, run("r0", "running"), d.teller);
    await checkScheduledRun(product, w.repo, null, d.teller);
    expect(d.told).toEqual([]);
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    await checkScheduledRun(product, w.repo, run("r2", "timed_out", "b".repeat(40)), d.teller);
    expect(d.told.map((t) => [t.job, t.payload.run])).toEqual([["tech_lead", "r1"]]);
    // It names the check, the commit and its output's tail, never the whole of it.
    const words = d.told[0].message;
    expect(words).toContain("`e2e` failed: the scheduled run on app's main at aaaaaaa, which ended at 03:20 UTC on 23 Nov 2026.");
    expect(words).toContain("1 failed: stills.spec.ts");
    expect(words.length).toBeLessThan(6_000);
    // A pass ends the streak, so the next failure is a new one.
    await checkScheduledRun(product, w.repo, run("r3", "passed"), d.teller);
    expect(await storeSettings.getSetting(scheduledFailedKey(product.id, "app", "e2e"))).toBeNull();
    await checkScheduledRun(product, w.repo, run("r4", "error"), d.teller);
    await checkScheduledRun(product, w.repo, run("r4", "error"), d.teller);
    expect(d.told.map((t) => t.payload.run)).toEqual(["r1", "r4"]);
  });

  it("leaves a run the line ended alone: no tell, and a streak's stamp stays", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead"] as RoleJob[] };
    const d = door();
    const key = scheduledFailedKey(product.id, "app", "e2e");
    for (const state of ["interrupted", "stopped", "skipped"] as const) await checkScheduledRun(product, w.repo, run(`x-${state}`, state), d.teller);
    expect(d.told).toEqual([]);
    expect(await storeSettings.getSetting(key)).toBeNull();
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    for (const state of ["interrupted", "stopped", "skipped"] as const) await checkScheduledRun(product, w.repo, run(`y-${state}`, state), d.teller);
    expect(JSON.parse((await storeSettings.getSetting(key))!)).toEqual({ run: "r1", files: [] });
    expect(d.told.map((t) => t.payload.run)).toEqual(["r1"]);
  });

  it("says how a run ended that timed out, could not run or left no output", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead"] as RoleJob[] };
    const d = door();
    await checkScheduledRun(product, w.repo, run("r1", "timed_out"), d.teller);
    await checkScheduledRun(product, w.repo, run("r2", "passed"), d.teller);
    await checkScheduledRun(product, w.repo, { ...run("r3", "error"), output: null }, d.teller);
    expect(d.told[0].message).toContain("`e2e` timed out: the scheduled run");
    expect(d.told[1].message).toContain("`e2e` could not run: the scheduled run");
    expect(d.told[1].message).toContain("It left no output.");
  });

  it("tells again where a run fails a file its streak hadn't, naming it beside the first run (AFK-12919)", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead"] as RoleJob[] };
    const d = door();
    const key = scheduledFailedKey(product.id, "app", "e2e");
    const summary = (failed: string[], flaky: string[] = []) =>
      [
        "  1) e2e/install-now-no-prepare.still.spec.ts:98:5 › Settings' Version card at phone widths ",
        "",
        `  ${failed.length} failed`,
        ...failed.map((f) => `    e2e/${f}:11:5 › a still `),
        ...(flaky.length ? [`  ${flaky.length} flaky`, ...flaky.map((f) => `    e2e/${f}:98:5 › a still `)] : []),
        "  80 passed (7.9m)",
      ].join("\n");
    const failing = (id: string, failed: string[], flaky: string[] = []) => ({ ...run(id, "failed"), output: summary(failed, flaky) });
    // 27 Nov: the held account's still begins the streak.
    await checkScheduledRun(product, w.repo, failing("r27", ["held-account.still.spec.ts"]), d.teller);
    // 28 to 30 Nov: the same file again tells nothing.
    await checkScheduledRun(product, w.repo, failing("r28", ["held-account.still.spec.ts"]), d.teller);
    expect(d.told.map((t) => t.payload.run)).toEqual(["r27"]);
    // 1 Dec: a second still fails beside it, and only it is new.
    await checkScheduledRun(product, w.repo, failing("r1d", ["held-account.still.spec.ts", "role-default-kiro.still.spec.ts"]), d.teller);
    expect(d.told.map((t) => t.payload.run)).toEqual(["r27", "r1d"]);
    const again = d.told[1];
    expect(again.payload).toMatchObject({ firstRun: "r27", newly: ["e2e/role-default-kiro.still.spec.ts"] });
    expect(again.message).toContain("now fails a file its streak hadn't: `e2e/role-default-kiro.still.spec.ts`. The streak began with run r27");
    // 3 Dec: the same two, and a third that passed on its retry, which is flaky, not failed: nothing new.
    await checkScheduledRun(product, w.repo, failing("r3d", ["held-account.still.spec.ts", "role-default-kiro.still.spec.ts"], ["install-now-no-prepare.still.spec.ts"]), d.teller);
    expect(d.told).toHaveLength(2);
    expect(JSON.parse((await storeSettings.getSetting(key))!)).toEqual({ run: "r27", files: ["e2e/held-account.still.spec.ts", "e2e/role-default-kiro.still.spec.ts"] });
    // A pass clears the streak and the files told with it.
    await checkScheduledRun(product, w.repo, run("r4d", "passed"), d.teller);
    expect(await storeSettings.getSetting(key)).toBeNull();
    await checkScheduledRun(product, w.repo, failing("r5d", ["held-account.still.spec.ts"]), d.teller);
    expect(d.told.map((t) => t.payload.run)).toEqual(["r27", "r1d", "r5d"]);
    expect(d.told[2].payload).not.toHaveProperty("firstRun");
  });

  it("names every file a run newly fails, in the plural, where it fails several (AFK-12919)", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead"] as RoleJob[] };
    const d = door();
    const failing = (id: string, files: string[]) => ({ ...run(id, "failed"), output: [`  ${files.length} failed`, ...files.map((f) => `    e2e/${f}:11:5 › a still `), "  80 passed"].join("\n") });
    await checkScheduledRun(product, w.repo, failing("r1", ["held-account.still.spec.ts"]), d.teller);
    await checkScheduledRun(product, w.repo, failing("r2", ["held-account.still.spec.ts", "role-default-kiro.still.spec.ts", "install-now-no-prepare.still.spec.ts"]), d.teller);
    expect(d.told[1].payload).toMatchObject({ firstRun: "r1", newly: ["e2e/install-now-no-prepare.still.spec.ts", "e2e/role-default-kiro.still.spec.ts"] });
    const words = d.told[1].message;
    expect(words).toContain("now fails files its streak hadn't: `e2e/install-now-no-prepare.still.spec.ts`, `e2e/role-default-kiro.still.spec.ts`.");
    expect(words).toContain("these are new breaks on main");
    expect(words).toContain("Find what broke each.");
  });

  it("reads a stamp written before AFK-12919, a bare run id, as a streak that told no file", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead"] as RoleJob[] };
    const d = door();
    const key = scheduledFailedKey(product.id, "app", "e2e");
    await storeSettings.setSetting(key, "r-old");
    await checkScheduledRun(product, w.repo, { ...run("r1", "failed"), output: "  1 failed\n    e2e/held-account.still.spec.ts:92:5 › a still \n  80 passed" }, d.teller);
    expect(d.told.map((t) => [t.payload.run, (t.payload as unknown as { firstRun: string }).firstRun])).toEqual([["r1", "r-old"]]);
    expect(JSON.parse((await storeSettings.getSetting(key))!)).toEqual({ run: "r-old", files: ["e2e/held-account.still.spec.ts"] });
  });

  it("tells the ops manager where the tech lead is off, and tries again where the wake was refused", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["ops_manager"] as RoleJob[] };
    const d = door();
    d.set({ refused: "paused" });
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    d.set({ told: "s" });
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    expect(d.told.map((t) => [t.job, t.payload.run])).toEqual([["ops_manager", "r1"], ["ops_manager", "r1"]]);
  });

  it("logs once, telling nobody, where neither role is on", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: [] as RoleJob[] };
    const d = door();
    d.set({ refused: "role-off" });
    const warn = vi.spyOn(log, "warn");
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    expect(warn.mock.calls.filter(([, m]) => String(m).includes("scheduled check e2e failed"))).toHaveLength(1);
  });

  it("is told again once a restart takes the session it woke before its first turn", async () => {
    const w = await world();
    const product = { ...w.product, rolesOn: ["tech_lead"] as RoleJob[] };
    const d = door();
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    expect(d.told[0].payload.told).toEqual({ kind: "setting", key: scheduledFailedKey(product.id, "app", "e2e"), value: JSON.stringify({ run: "r1", files: [] }) });
    await putBackStamp(product.id, d.told[0].payload.told);
    await checkScheduledRun(product, w.repo, run("r1", "failed"), d.teller);
    expect(d.told).toHaveLength(2);
  });
});

describe("overlap", () => {
  it("names other sessions' branches in flight that change the same files", async () => {
    const w = await world();
    commit(w.work, "same.txt", "one\n", "One");
    push(w.bare, w.work, "AFK-10", "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "same.txt", "two\n", "Two");
    commit(w.work, "other.txt", "o\n", "Other");
    push(w.bare, w.work, "AFK-11", "b");
    const sha = git(w.bare, "rev-parse", "refs/heads/s/AFK-11/b");
    expect(await overlapsWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-11/", sha)).toEqual([
      { branch: "s/AFK-10/a", ref: "AFK-10", files: ["same.txt"] },
    ]);
    // Its own namespace never overlaps itself, and a landed branch drops out.
    expect(await overlapsWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-1", sha)).toEqual([]);
  });

  /** A world whose main has a 40-line file, and two branches off it that change `long.txt`'s lines by `a` and `b`. */
  async function twoBranches(a: (lines: string[]) => void, b: (lines: string[]) => void, files: Record<string, string> = {}) {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const w = await world({ "long.txt": `${lines.join("\n")}\n`, ...files });
    const edit = (f: (l: string[]) => void, message: string) => {
      const mine = [...lines];
      f(mine);
      return commit(w.work, "long.txt", `${mine.join("\n")}\n`, message);
    };
    edit(a, "A");
    push(w.bare, w.work, "AFK-30", "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    const sha = edit(b, "B");
    push(w.bare, w.work, "AFK-31", "b");
    return { w, sha };
  }

  it("owes no message for changes to one file far apart, and lists the share apart (AFK-2565)", async () => {
    const { w, sha } = await twoBranches(
      (l) => l.unshift("added at the top"),
      (l) => l.push("added at the foot"),
    );
    expect(await sharesWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", sha)).toEqual({
      overlaps: [],
      shares: [{ branch: "s/AFK-30/a", ref: "AFK-30", files: ["long.txt"] }],
    });
    expect(await overlapsWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", sha)).toEqual([]);
    // Four lines apart is still apart.
    const four = await twoBranches(
      (l) => (l[9] = "changed 10"),
      (l) => (l[13] = "changed 14"),
    );
    expect(await overlapsWith(four.w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", four.sha)).toEqual([]);
  });

  it("owes a message where two changes touch neighbouring lines, or would conflict (AFK-2565)", async () => {
    const near = await twoBranches(
      (l) => (l[19] = "changed 20"),
      (l) => (l[20] = "changed 21"),
    );
    expect(await sharesWith(near.w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", near.sha)).toEqual({
      overlaps: [{ branch: "s/AFK-30/a", ref: "AFK-30", files: ["long.txt"] }],
      shares: [],
    });
    // Within three lines meets, as does an insertion beside a changed line.
    const three = await twoBranches(
      (l) => (l[9] = "changed 10"),
      (l) => (l[12] = "changed 13"),
    );
    expect((await overlapsWith(three.w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", three.sha)).map((o) => o.ref)).toEqual(["AFK-30"]);
    const same = await twoBranches(
      (l) => (l[4] = "theirs"),
      (l) => (l[4] = "mine"),
    );
    expect((await overlapsWith(same.w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", same.sha)).map((o) => o.ref)).toEqual(["AFK-30"]);
  });

  it("splits by file, and judges each branch on main as it stands (AFK-2565)", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const w = await world({ "long.txt": `${lines}\n`, "other.txt": `${lines}\n` });
    const edit = (file: string, from: string, to: string, message: string) => {
      const text = readFileSync(path.join(w.work, file), "utf8");
      return commit(w.work, file, text.replace(from, to), message);
    };
    edit("long.txt", "line 1\n", "top\n", "A long");
    edit("other.txt", "line 30\n", "theirs 30\n", "A other");
    push(w.bare, w.work, "AFK-30", "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~2");
    // Main moves under both: their line numbers no longer agree with main's.
    commit(w.repo.localPath, "other.txt", `${Array.from({ length: 10 }, (_, i) => `new ${i}`).join("\n")}\n${lines}\n`, "Main grew");
    await prepareBare(w.bare, w.repo.localPath);
    git(w.work, "pull", "-q", "--rebase", "origin", "main");
    edit("long.txt", "line 40\n", "foot\n", "B long");
    const sha = edit("other.txt", "line 31\n", "mine 31\n", "B other");
    push(w.bare, w.work, "AFK-31", "b");
    expect(await sharesWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", sha)).toEqual({
      overlaps: [{ branch: "s/AFK-30/a", ref: "AFK-30", files: ["other.txt"] }],
      shares: [{ branch: "s/AFK-30/a", ref: "AFK-30", files: ["long.txt"] }],
    });
  });

  it("leaves out a path a check on main hands back (AFK-2565)", async () => {
    const checks = "image: alpine:3\nchecks:\n  copies: { run: \"true\", hands_back: [gen] }\n";
    const w = await world({ ".afk/checks.yaml": checks, "gen/tools.json": "{}\n" });
    commit(w.work, "gen/tools.json", '{"a":1}\n', "A");
    push(w.bare, w.work, "AFK-30", "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    const sha = commit(w.work, "gen/tools.json", '{"b":1}\n', "B");
    push(w.bare, w.work, "AFK-31", "b");
    expect(await sharesWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", sha)).toEqual({ overlaps: [], shares: [] });
  });

  it("keeps a path a check hands back where that check runs only on some paths, and may not run (AFK-2565)", async () => {
    const checks = "image: alpine:3\nchecks:\n  copies: { run: \"true\", paths: [src/**], hands_back: [gen] }\n";
    const w = await world({ ".afk/checks.yaml": checks, "gen/tools.json": "{}\n" });
    commit(w.work, "gen/tools.json", '{"a":1}\n', "A");
    push(w.bare, w.work, "AFK-30", "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    const sha = commit(w.work, "gen/tools.json", '{"b":1}\n', "B");
    push(w.bare, w.work, "AFK-31", "b");
    expect((await overlapsWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-31/", sha)).map((o) => o.files)).toEqual([["gen/tools.json"]]);
  });

  it("names the live session to message about each, or none (AFK-1405)", async () => {
    const { productSessionName } = await import("./session-name");
    const overlaps = [
      { branch: "s/AFK-10/a", ref: "AFK-10", files: ["same.txt"] },
      { branch: "s/AFK-12/c", ref: "AFK-12", files: ["same.txt"] },
      { branch: "s/AFK-13/d", ref: "AFK-13", files: ["same.txt"] },
    ];
    const live = new Set([productSessionName("afk", "do", "AFK-10"), productSessionName("afk", "chat", "AFK-12"), productSessionName("other", "do", "AFK-13")]);
    expect(overlapsToTell(overlaps, "afk", live)).toEqual([
      { branch: "s/AFK-10/a", ref: "AFK-10", session: productSessionName("afk", "do", "AFK-10"), messaged: false, files: ["same.txt"] },
      { branch: "s/AFK-12/c", ref: "AFK-12", session: productSessionName("afk", "chat", "AFK-12"), messaged: false, files: ["same.txt"] },
      // another product's session of the same ref is not this branch's
      { branch: "s/AFK-13/d", ref: "AFK-13", session: null, files: ["same.txt"] },
    ]);
  });

  it("says which live sessions the caller hasn't messaged yet, and to message them (AFK-1696)", async () => {
    const { productSessionName } = await import("./session-name");
    const { unmessagedLine } = await import("./lander");
    const overlaps = [
      { branch: "s/AFK-1561/a", ref: "AFK-1561", files: ["orders.ts"] },
      { branch: "s/AFK-1562/b", ref: "AFK-1562", files: ["orders.ts"] },
      { branch: "s/AFK-156/c", ref: "AFK-156", files: ["orders.ts"] },
      { branch: "s/AFK-9/d", ref: "AFK-9", files: ["orders.ts"] },
    ];
    const live = new Set(["AFK-1561", "AFK-1562", "AFK-156"].map((r) => productSessionName("afk", "do", r)));
    // AFK-1573's record: it messaged AFK-1561, with a [ref] suffix, and never AFK-1562
    const told = overlapsToTell(overlaps, "afk", live, [`${productSessionName("afk", "do", "AFK-1561")} [3fa9c1]`, "afk/role/AFK-1451"]);
    expect(told.map((o) => [o.ref, o.messaged])).toEqual([
      ["AFK-1561", true],
      ["AFK-1562", false],
      // a prefix of a messaged ref is not that ref
      ["AFK-156", false],
      // nobody live on it, so nothing to message
      ["AFK-9", undefined],
    ]);
    const unmessaged = [productSessionName("afk", "do", "AFK-1562"), productSessionName("afk", "do", "AFK-156")];
    expect(unmessagedLine(told, "confirm")).toBe(
      `${unmessaged.join(", ")} change the same lines as you, or near them, and haven't heard from you: message each with SendMessage before you confirm.`,
    );
    expect(unmessagedLine(told.slice(1, 2), "conflict")).toBe(
      `${unmessaged[0]} changes the same lines as you, or near them, and hasn't heard from you: message it with SendMessage before you land again.`,
    );
    expect(unmessagedLine(told.filter((o) => o.messaged !== false), "confirm")).toBeNull();
  });

  it("is said at push, by afk's remote's hook", async () => {
    const w = await world();
    const hook = path.join(w.bare, "hooks", "post-receive");
    commit(w.work, "same.txt", "one\n", "One");
    push(w.bare, w.work, "AFK-12", "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    const sha = commit(w.work, "same.txt", "two\n", "Two");
    git(w.bare, "fetch", "-q", w.work, `+HEAD:refs/heads/s/AFK-13/b`);
    const out = execFileSync("sh", ["-c", `echo "0000000000000000000000000000000000000000 ${sha} refs/heads/s/AFK-13/b" | "${hook}" 2>&1`], {
      cwd: w.bare,
      env: { ...process.env, AFK_PUSH_PREFIX: "refs/heads/s/AFK-13/", GIT_DIR: w.bare },
      encoding: "utf8",
    });
    expect(out).toContain("afk: overlap: s/AFK-12/a is in flight and also changes same.txt");
  });

  /** What the hook says to a push of `sha` as `s/<ref>/b`. */
  function hookSays(w: { bare: string }, ref: string, sha: string, closed = ""): string {
    const hook = path.join(w.bare, "hooks", "post-receive");
    git(w.bare, "update-ref", `refs/heads/s/${ref}/b`, sha);
    return execFileSync("sh", ["-c", `echo "0000000000000000000000000000000000000000 ${sha} refs/heads/s/${ref}/b" | "${hook}" 2>&1`], {
      cwd: w.bare,
      env: { ...process.env, AFK_PUSH_PREFIX: `refs/heads/s/${ref}/`, AFK_CLOSED_PREFIXES: closed, GIT_DIR: w.bare },
      encoding: "utf8",
    });
  }

  it("leaves out a pre-rebase copy of a commit main already carries (AFK-935)", async () => {
    const w = await world();
    commit(w.work, "same.txt", "one\n", "One");
    commit(w.work, "kept.txt", "k\n", "Kept");
    push(w.bare, w.work, "AFK-14", "a");
    // It landed rebased, over a commit of somebody else's, so main carries
    // its content but not its commit; kept.txt never made it.
    commit(w.repo.localPath, "else.txt", "e\n", "Else");
    commit(w.repo.localPath, "same.txt", "one\n", "One, rebased");
    await prepareBare(w.bare, w.repo.localPath);
    git(w.work, "reset", "-q", "--hard", "HEAD~2");
    commit(w.work, "same.txt", "two\n", "Two");
    const sha = commit(w.work, "kept.txt", "mine\n", "Mine");
    git(w.bare, "fetch", "-q", w.work, `+HEAD:refs/heads/s/AFK-15/b`);
    expect(await overlapsWith(w.bare, "refs/heads/main", "refs/heads/s/AFK-15/", sha)).toEqual([
      { branch: "s/AFK-14/a", ref: "AFK-14", files: ["kept.txt"] },
    ]);
    const out = hookSays(w, "AFK-15", sha);
    expect(out).toContain("afk: overlap: s/AFK-14/a is in flight and also changes kept.txt");
    expect(out).not.toContain("same.txt");
  });

  it("leaves out a closed todo's branches, through land and at push (AFK-935)", async () => {
    const w = await world();
    const closed = await storeTodoWrites.createTodo(w.product.id, "Won't do", { creator: "agent" });
    await storeTodoWrites.setTodoState(BY_PLATFORM, closed.id, "closed", "wont_do");
    const open = await storeTodoWrites.createTodo(w.product.id, "Going", { creator: "agent" });
    const other = await storeTodoWrites.createTodo(w.product.id, "Also going", { creator: "agent" });
    commit(w.work, "same.txt", "one\n", "One");
    push(w.bare, w.work, closed.ref, "a");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "same.txt", "two\n", "Two");
    push(w.bare, w.work, other.ref, "c");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    const sha = commit(w.work, "same.txt", "three\n", "Three");
    push(w.bare, w.work, open.ref, "b");

    const preview = await requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: open.ref, todoRef: open.ref, branch: "b" });
    expect(preview.overlaps.map((o) => o.ref)).toEqual([other.ref]);
    const prefixes = await closedNamespaces(w.bare, storeProducts.getTodo);
    expect(prefixes).toEqual([`refs/heads/s/${closed.ref}/`]);
    const out = hookSays(w, open.ref, sha, prefixes.join(" "));
    expect(out).toContain(`s/${other.ref}/c`);
    expect(out).not.toContain(closed.ref);
    expect(hookSays(w, open.ref, sha)).toContain(`s/${closed.ref}/a`);
  });
});

describe("journeys at landing (AFK-1852)", { timeout: 60_000 }, () => {
  /** Playwright's JSON report of one run of e2e/pay.spec.ts, its tests each with the status given. */
  const playwright = (tests: Record<string, string>) =>
    JSON.stringify({
      suites: [{ title: "pay.spec.ts", file: "pay.spec.ts", specs: Object.entries(tests).map(([title, status]) => ({ title, file: "pay.spec.ts", tests: [{ projectName: "chromium", status, results: [{ status: status === "skipped" ? "skipped" : "passed" }] }] })), suites: [] }],
    });
  const CHECKS = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  e2e: { run: npx playwright test, report: test-results/e2e.json, paths: [e2e/**] }\n  unit: { run: npx vitest run, paths: [src/**] }\n" };
  /** The work clone at main as landed, since the lander rewrote each commit it landed. */
  const toMain = (w: { work: string }) => {
    git(w.work, "fetch", "-q");
    git(w.work, "reset", "-q", "--hard", "origin/main");
  };
  /** A branch off main under the todo's namespace, as a Do's unlanded work stands: what holds a journey's recording (AFK-14355). */
  const offMain = (w: { bare: string }, ref: string) => git(w.bare, "update-ref", `refs/heads/s/${ref}/wip`, git(w.bare, ...AUTHOR, "commit-tree", "main^{tree}", "-p", "main", "-m", "Work in progress"));
  const entry = (ref: string, name: string) => `  ${ref}:\n    test: { file: e2e/pay.spec.ts, name: ${name} }\n    fast: e2e\n    slow: npx playwright test e2e/pay.spec.ts\n    surfaces: [{ kind: browser, name: Desk }]\n`;

  /** A world whose e2e check reports the tests as `statuses` holds them when it runs, with two journeys declared on main: one complete, one still being built. */
  async function journeyWorld(opts: { report?: () => { text: string } | { missing: string } } = {}) {
    const statuses: Record<string, string> = { "a guest pays": "expected", "a guest tips": "skipped" };
    const place = fakePlace({ outcome: (c) => (c === "e2e" ? { report: opts.report?.() ?? { text: playwright(statuses) } } : null) });
    const w = await world(CHECKS, place);
    git(w.work, "pull", "-q");
    const pays = await storeJourneys.addJourney({ productId: w.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const tips = await storeJourneys.addJourney({ productId: w.product.id, title: "A guest tips", roles: ["Guest"], why: "Thanks." });
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\ntest.fixme('a guest tips')\n", "The tests");
    commit(w.work, ".afk/journeys.yaml", `journeys:\n${entry(pays.ref, "a guest pays")}${entry(tips.ref, "a guest tips")}`, "Declare the journeys");
    push(w.bare, w.work, "AFK-1859", "declare");
    const declared = await land(w.product.id, "AFK-1859", "declare");
    return { w, place, statuses, pays, tips, declared };
  }

  it("records each journey's result against the commit checked, and completes one whose test passed on main", async () => {
    const { w, pays, tips, declared } = await journeyWorld();
    expect(declared.state).toBe("landed");
    expect(declared.result!.journeys).toEqual([
      { ref: pays.ref, check: "e2e", result: "passed", why: null },
      { ref: tips.ref, check: "e2e", result: "skipped", why: null },
    ]);
    expect((await storeJourneyRuns.journeyRunsOfLanding(declared.id)).map((r) => [r.ref, r.result, r.sha])).toEqual([
      [pays.ref, "passed", declared.landedSha],
      [tips.ref, "skipped", declared.landedSha],
    ].sort());
    expect((await storeJourneys.getJourney(pays.ref))!.state).toBe("complete");
    expect((await storeJourneys.getJourney(tips.ref))!.state).toBe("being_built");
    const onMain = await storeJourneyRuns.journeysOnMain(w.product.id, [pays.ref, tips.ref]);
    expect(onMain.get(pays.ref)).toMatchObject({ result: "passed", landedSha: declared.landedSha });
  });

  it("lands where journey-record won't load, and logs the journeys it couldn't mark (AFK-3794)", async () => {
    const { w } = await journeyWorld();
    toMain(w);
    const warn = vi.spyOn(log, "warn");
    vi.doMock("./journey-record", () => {
      throw new Error("journey-record didn't load");
    });
    try {
      commit(w.work, "src/a.ts", "export const a = 1;\n", "A");
      push(w.bare, w.work, "AFK-9", "unmarked");
      expect((await land(w.product.id, "AFK-9", "unmarked")).state).toBe("landed");
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("lander", `${w.product.slug}/${w.repo.name}'s changed journeys weren't marked`, expect.anything()));
    } finally {
      vi.doUnmock("./journey-record");
      warn.mockRestore();
    }
  });

  it("keeps a journey's named steps and the fix todo its flaky test took, off the hand-back (AFK-3504)", async () => {
    const text = JSON.stringify({
      suites: [
        {
          title: "pay.spec.ts",
          file: "pay.spec.ts",
          specs: [
            {
              title: "a guest pays",
              file: "pay.spec.ts",
              tests: [
                {
                  projectName: "chromium",
                  status: "flaky",
                  results: [
                    { status: "failed", error: { message: "Error: the card reader answered late" }, steps: [{ title: "Opens the bill" }] },
                    { status: "passed", steps: [{ title: "Opens the bill" }, { title: "Pays by card", steps: [{ title: "types the card" }] }] },
                  ],
                },
              ],
            },
            { title: "a guest tips", file: "pay.spec.ts", tests: [{ projectName: "chromium", status: "skipped", results: [{ status: "skipped" }] }] },
          ],
          suites: [],
        },
      ],
    });
    const { w, pays, tips, declared } = await journeyWorld({ report: () => ({ text }) });
    expect(declared.state).toBe("landed");
    expect(declared.result!.journeys).toEqual([
      { ref: pays.ref, check: "e2e", result: "flaky", why: null },
      { ref: tips.ref, check: "e2e", result: "skipped", why: null },
    ]);
    const fix = (declared.result!.flaky as { todo: string }[])[0].todo;
    const onMain = await storeJourneyRuns.journeysOnMain(w.product.id, [pays.ref, tips.ref], { steps: true });
    expect(onMain.get(pays.ref)).toMatchObject({ landingId: declared.id, result: "flaky", steps: ["Opens the bill", "Pays by card"], fixRef: fix });
    expect(onMain.get(tips.ref)).toMatchObject({ landingId: declared.id, steps: null, fixRef: null });
  });

  it("fails a landing that switches a complete journey's test off, naming it, and lets one still being built stay off", async () => {
    const { w, statuses, pays } = await journeyWorld();
    toMain(w);
    commit(w.work, "e2e/pay.spec.ts", "test.fixme('a guest pays')\ntest.fixme('a guest tips')\n", "Switch paying off");
    push(w.bare, w.work, "AFK-9", "off");
    statuses["a guest pays"] = "skipped";
    const off = await land(w.product.id, "AFK-9", "off");
    expect(off.state).toBe("failed");
    expect(off.result!.error).toContain(`${pays.ref} (A guest pays) is complete, and e2e reports its test skipped`);
    expect((await storeJourneyRuns.journeyRunsOfLanding(off.id)).find((r) => r.ref === pays.ref)?.result).toBe("skipped");

    statuses["a guest pays"] = "expected";
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\ntest.fixme('a guest tips')\n", "Switch paying back on");
    push(w.bare, w.work, "AFK-9", "on");
    expect((await land(w.product.id, "AFK-9", "on")).state).toBe("landed");
  });

  it("runs a complete journey's fast check where the change touches its test, whatever its paths", async () => {
    const { w, place } = await journeyWorld();
    toMain(w);
    place.asked.length = 0;
    commit(w.work, "src/a.ts", "export {};\n", "Not the journey's");
    push(w.bare, w.work, "AFK-9", "elsewhere");
    expect((await land(w.product.id, "AFK-9", "elsewhere")).state).toBe("landed");
    expect(place.asked.filter((c) => !OWN_CHECKS.includes(c))).toEqual(["unit"]);
    place.asked.length = 0;
    commit(w.work, ".afk/journeys.yaml", readFileSync(path.join(w.work, ".afk/journeys.yaml"), "utf8").replace("npx playwright test e2e/pay.spec.ts", "npx playwright test --headed e2e/pay.spec.ts"), "Run it slow, headed");
    push(w.bare, w.work, "AFK-9", "slow");
    expect((await land(w.product.id, "AFK-9", "slow")).state).toBe("landed");
    expect(place.asked.filter((c) => !OWN_CHECKS.includes(c))).toEqual(["e2e"]);
  });

  it("refuses removing a complete journey's entry, or pointing it at another test, before any check runs", async () => {
    const { w, place, pays, tips } = await journeyWorld();
    toMain(w);
    place.asked.length = 0;
    commit(w.work, ".afk/journeys.yaml", `journeys:\n${entry(tips.ref, "a guest tips")}`, "Drop paying");
    push(w.bare, w.work, "AFK-9", "drop");
    const dropped = await land(w.product.id, "AFK-9", "drop");
    expect(dropped.state).toBe("failed");
    expect(dropped.result!.error).toContain(`${pays.ref} (A guest pays) is complete, and this change removes its entry from .afk/journeys.yaml`);
    expect(place.asked.filter((c) => !OWN_CHECKS.includes(c))).toEqual([]);

    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, ".afk/journeys.yaml", `journeys:\n${entry(pays.ref, "a guest pays by card")}${entry(tips.ref, "a guest tips")}`, "Point paying elsewhere");
    push(w.bare, w.work, "AFK-9", "repoint");
    const repointed = await land(w.product.id, "AFK-9", "repoint");
    expect(repointed.state).toBe("failed");
    expect(repointed.result!.error).toContain(`${pays.ref} (A guest pays) is complete, and this change points it from e2e/pay.spec.ts › a guest pays at e2e/pay.spec.ts › a guest pays by card`);

    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    git(w.work, "rm", "-q", ".afk/journeys.yaml");
    git(w.work, ...AUTHOR, "commit", "-q", "-m", "Drop every journey");
    push(w.bare, w.work, "AFK-9", "none");
    expect((await land(w.product.id, "AFK-9", "none")).result!.error).toContain(`${pays.ref} (A guest pays) is complete, and this change removes its entry`);
  });

  it("marks a complete journey changed as it lands, and records it once no todo naming it is in flight (AFK-1861)", async () => {
    const { w, place, pays, tips } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const only = { productId: w.product.id };
    const recordings = async () => (await storeJourneyRecordings.recordingsOf((await storeJourneys.getJourney(pays.ref))!.id)).map((r) => ({ state: r.state, reasons: r.reasons, failedStep: r.failedStep }));
    // The landing that switched its test on made it complete, and marked it; the one still being built has nothing to record.
    await vi.waitFor(async () => expect(await recordings()).toEqual([{ state: "waiting", reasons: ["it became complete"], failedStep: null }]));
    expect(await storeJourneyRecordings.recordingsOf((await storeJourneys.getJourney(tips.ref))!.id)).toEqual([]);

    // A todo naming it is being built, its work off main: the sweep waits for it.
    const naming = await storeTodoWrites.createTodo(w.product.id, "Paying by card", BY_HUMAN);
    await storeProducts.setTodoAcceptance(BY_PLATFORM, naming.id, `1. A guest pays by card.\nJourney: ${pays.ref}`);
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    offMain(w, naming.ref);
    expect(await sweepRecordings(only)).toBeNull();

    // Its test changes in a landing: the waiting recording takes the reason too.
    toMain(w);
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\ntest.fixme('a guest tips')\n// by card\n", "Pay by card");
    push(w.bare, w.work, "AFK-9", "card");
    const card = await land(w.product.id, "AFK-9", "card");
    expect(card.state).toBe("landed");
    await vi.waitFor(async () => expect((await recordings())[0].reasons).toEqual(["it became complete", "its test changed (e2e/pay.spec.ts)"]));
    expect(await sweepRecordings(only)).toBeNull();

    // Still on Activity, but parked with nothing off main (AFK-14355): it is recorded at main's head, as the journey's fast check run slow with afk's kit beside it.
    // It asks its place to read a pull or tree its pod lost as the line's (AFK-14722), since it waits again once on a loss.
    const ran: { sha: string; run: string | null; kit: string[]; lostAgain?: true }[] = [];
    place.record = async (ctx, _file, check, mounts) => {
      ran.push({ sha: ctx.sha, run: check.run, kit: readdirSync(mounts.kit!).sort(), lostAgain: mounts.lostAgain });
      return { state: "failed", output: "no browser here" };
    };
    git(w.bare, "update-ref", "-d", `refs/heads/s/${naming.ref}/wip`);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect(ran).toEqual([{ sha: card.landedSha, run: "npx playwright test e2e/pay.spec.ts --reporter=list,blob --trace off", kit: ["cursor.js", "pace.cjs", "preload.cjs", "rec.cjs"], lostAgain: true }]);
    const [failed] = await storeJourneyRecordings.recordingsOf((await storeJourneys.getJourney(pays.ref))!.id);
    expect(failed).toMatchObject({ state: "failed", sha: card.landedSha });
    expect(failed.error).toContain("its slow run never ran the test a guest pays (it failed):\nno browser here");

    // Its failure keeps one fix todo, whose Journey: line names it, so landing the fix records it again.
    const fixes = async () => (await storeProducts.searchTodos(w.product.id, pays.ref, 50)).filter((t) => t.body.includes(`- **Journey recording:** ${pays.ref}`));
    const [fix] = await fixes();
    expect(fix.title).toBe("Fix “A guest pays” failing its recording on app's main");
    expect((await storeProducts.getTodo(fix.id))!.acceptance).toBe(`1. Every journey named here records again.\nJourney: ${pays.ref}`);
    // Not run again until it changes again; then a second failure is a dated line on the same todo.
    expect(await sweepRecordings(only)).toBeNull();
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: `${fix.ref} landed` }]);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect(await fixes()).toHaveLength(1);
    expect((await storeProducts.getTodo(fix.id))!.body.match(new RegExp(`: ${pays.ref} at \`[0-9a-f]{12}\`: its slow run never ran`, "g"))).toHaveLength(2);

    // A place that composes where it ran, as a cell does (AFK-3519), hands back the clip and what it came to: afk reads no run of its own.
    place.record = async (_ctx, _file, _check, mounts) => {
      writeFileSync(path.join(mounts.out, "clip.mp4"), "composed in the cell");
      return { state: "passed", output: "2 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Order", offsetMs: 1000 }, { title: "Pay", offsetMs: 4000 }] } };
    };
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    const recorded = (await storeJourneyRecordings.recordingsOf((await storeJourneys.getJourney(pays.ref))!.id)).find((r) => r.state === "recorded")!;
    expect(recorded).toMatchObject({ durationMs: 9000, steps: [{ title: "Order", offsetMs: 1000 }, { title: "Pay", offsetMs: 4000 }] });
    const { journeyClipPath } = await import("./repo-path");
    expect(readFileSync(journeyClipPath((await storeJourneys.getJourney(pays.ref))!.id, recorded.file!), "utf8")).toBe("composed in the cell");
    // Recorded again, it closes the fix todo as done (AFK-7101).
    expect(await storeProducts.getTodo(fix.id)).toMatchObject({ state: "closed", outcome: "done" });

    // One that brings nothing back is a failed recording that says so, never one read from what it left.
    place.record = async (_ctx, _file, _check, mounts) => {
      mkdirSync(path.join(mounts.out, "blob"), { recursive: true });
      return { state: "error", output: "[afk] its recording never reached the hub", result: null };
    };
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect((await storeJourneyRecordings.recordingsOf((await storeJourneys.getJourney(pays.ref))!.id)).some((r) => r.state === "failed" && r.error?.startsWith("its recording didn't come back from where it ran (it error): its recording never reached the hub"))).toBe(true);
  });

  it("keeps a clip composed in a cell where the lander's scratch is a disk of its own, as on a hub (AFK-5905)", async () => {
    const { w, place, pays } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { journeyClipPath } = await import("./repo-path");
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    place.record = async (_ctx, _file, _check, mounts) => {
      writeFileSync(path.join(mounts.out, "clip.mp4"), "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay", offsetMs: 1000 }] } };
    };
    expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
    await recordingsSettled();
    const [rec] = await storeJourneyRecordings.recordingsOf(pays.id);
    expect(rec).toMatchObject({ state: "recorded", error: null, durationMs: 9000 });
    expect(readFileSync(journeyClipPath(pays.id, rec.file!), "utf8")).toBe("composed in the cell");
  });

  it("hands a recording to its cell only while it has room, and puts one its pod found no room for back to waiting in its place (AFK-8989)", async () => {
    const { w, place, pays } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const only = { productId: w.product.id };
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    let room: string | null = null;
    place.recordRoom = async () => room;
    const ran: string[] = [];
    place.record = async (ctx) => (ran.push(ctx.sha), { state: "error", output: "[afk] its cell's checks namespace had no room for its pod for 30 min", room: true });
    // Something waits for room in its cell: nothing is handed over, and the recording waits.
    expect(await sweepRecordings(only)).toBeNull();
    expect(ran).toEqual([]);
    expect((await storeJourneyRecordings.recordingsOf(pays.id))[0].state).toBe("waiting");
    // Room: it is handed over, and its pod finds none within its bound, so it waits again, never failed.
    room = "cell-1";
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect(ran).toHaveLength(1);
    expect(await storeJourneyRecordings.recordingsOf(pays.id)).toEqual([expect.objectContaining({ state: "waiting", error: null })]);
    // The next tick records it.
    place.record = async (_ctx, _file, _check, mounts) => {
      writeFileSync(path.join(mounts.out, "clip.mp4"), "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay", offsetMs: 1000 }] } };
    };
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect((await storeJourneyRecordings.recordingsOf(pays.id))[0]).toMatchObject({ state: "recorded" });
  });

  it("puts a recording the line lost back to waiting once in a row, and fails the second as afk's own loss, unless last or killed at its memory limit (AFK-12806)", async () => {
    const { w, place, pays } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { afkFaultOf } = await import("./journey-faults");
    const only = { productId: w.product.id };
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    const why = "its cell's agent restarted while it ran, and lost it: this agent didn't watch its pod again after its restart";
    let lineLost: { why: string; oom: boolean; last?: boolean } = { why, oom: false };
    // A kill at its memory limit keeps the run's own state, as a cell hands it back (AFK-13468).
    const lose = async () => ({ state: lineLost.oom ? ("failed" as const) : ("interrupted" as const), output: `[afk] lost to the line: ${lineLost.why}`, result: null, lineLost });
    const record = async (_ctx: unknown, _file: unknown, _check: unknown, mounts: { out: string }) => {
      writeFileSync(path.join(mounts.out, "clip.mp4"), "composed in the cell");
      return { state: "passed" as const, output: "1 passed", result: { kind: "recorded" as const, durationMs: 9000, steps: [{ title: "Pay", offsetMs: 1000 }] } };
    };
    const tick = async () => {
      expect(await sweepRecordings(only)).toBe(pays.ref);
      await recordingsSettled();
      return await storeJourneyRecordings.recordingsOf(pays.id);
    };
    // Lost once: it waits again in its place, nothing failed.
    place.record = lose;
    expect(await tick()).toEqual([expect.objectContaining({ state: "waiting", error: null })]);
    // Lost again in a row: it fails as afk's own loss.
    const [failed] = await tick();
    expect(failed.state).toBe("failed");
    expect(afkFaultOf(failed.error)).toBe("lost");
    expect(failed.error).toContain(why);
    // The failure ended the streak, so the next loss waits again, and a run that records ends it too.
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    expect((await tick()).filter((r) => r.state === "waiting")).toHaveLength(1);
    place.record = record as never;
    expect((await tick())[0]).toMatchObject({ state: "recorded" });
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    place.record = lose;
    expect((await tick()).filter((r) => r.state === "waiting")).toHaveLength(1);
    place.record = record as never;
    expect((await tick())[0]).toMatchObject({ state: "recorded" });
    // A pod no node took before its deadline, as the place hands it back: once it waits again, and the second in a row fails, since one no node can ever take never clears.
    lineLost = { why: "no node took its pod before its deadline", oom: false };
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    place.record = lose;
    expect((await tick()).filter((r) => r.state === "waiting")).toHaveLength(1);
    const [unplaced] = await tick();
    expect(unplaced).toMatchObject({ state: "failed" });
    expect(afkFaultOf(unplaced.error)).toBe("lost");
    // A loss the place calls last, or a pod killed at its memory limit, fails at once.
    for (const ended of [{ why: "its cell's own webhook went unanswered", oom: false, last: true }, { why: "its pod was killed at its memory limit", oom: true }]) {
      lineLost = ended;
      await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
      place.record = lose;
      const [now] = await tick();
      expect(now).toMatchObject({ state: "failed" });
      expect(now.error).toContain(ended.why);
      // The kill is the product's failure, never afk's loss (AFK-13468).
      expect(afkFaultOf(now.error)).toBe(ended.oom ? null : "lost");
    }
  });

  it("keeps a cell's terminal and http run as a cast and HAR, redacting what came back again (AFK-3699)", async () => {
    const { w, place, pays } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { journeyClipPath } = await import("./repo-path");
    const only = { productId: w.product.id };
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    // The journey moves to a terminal with http, which main's mapping lets a landing change.
    toMain(w);
    const yaml = readFileSync(path.join(w.work, ".afk/journeys.yaml"), "utf8").replace("surfaces: [{ kind: browser, name: Desk }]", "surfaces: [{ kind: terminal, name: Shell }, { kind: http, name: API }]");
    commit(w.work, ".afk/journeys.yaml", yaml, "Pay from the terminal");
    push(w.bare, w.work, "AFK-9", "terminal");
    expect((await land(w.product.id, "AFK-9", "terminal")).state).toBe("landed");
    const FAKE_AWS_KEY = ["AKIA", "BOGUSBOGUS234567"].join("");
    const asked: unknown[] = [];
    let terminal: unknown = {
      events: [
        { kind: "command", at: 1000, text: "fixture-cli pay", step: true },
        { kind: "output", at: 1100, data: `paid with ${FAKE_AWS_KEY.slice(0, 10)}` },
        { kind: "output", at: 1150, data: `${FAKE_AWS_KEY.slice(10)}\r\n` },
        { kind: "output", at: 1200, data: "" },
      ],
      clockOffsetMs: 0,
      exchanges: new Map([[1, 3]]),
    };
    const exchange = JSON.stringify({ kind: "request", seq: 1, started: 1190, ms: 3, request: { method: "POST", url: "http://127.0.0.1:3100/pay", httpVersion: "1.1", headers: [{ name: "Cookie", value: "s=1" }], body: FAKE_AWS_KEY, bodySize: 20 }, response: { status: 201, statusText: "Created", headers: [], body: "{}", bodySize: 2 } });
    place.record = async (_ctx, _file, _check, _mounts, surfaces) => {
      asked.push(surfaces);
      return { state: "passed", output: "ran", result: { kind: "read" }, read: { blob: null, terminal: terminal as never, exchanges: [exchange] } };
    };
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect(asked).toEqual([{ terminal: true, http: true, browser: false }]);
    const recorded = (await storeJourneyRecordings.recordingsOf(pays.id)).find((r) => r.state === "recorded")!;
    expect(recorded.steps.map((st) => st.title)).toEqual(["fixture-cli pay"]);
    // The pod's patterns missed the key cut across two chunks; the hub's redaction, a stretch at a time, did not.
    const cast = readFileSync(journeyClipPath(pays.id, recorded.castFile!), "utf8");
    expect(cast).not.toContain(FAKE_AWS_KEY);
    expect(cast).toContain("[redacted: AWS access key");
    const har = JSON.parse(readFileSync(journeyClipPath(pays.id, recorded.harFile!), "utf8"));
    expect(har.log.entries).toHaveLength(1);
    expect(har.log.entries[0]).toMatchObject({ request: { url: "http://127.0.0.1:3100/pay", headers: [] }, _afkStep: 0 });
    expect(JSON.stringify(har)).not.toContain(FAKE_AWS_KEY);

    // A cell whose pod had no pty sends no terminal, which fails saying why.
    terminal = null;
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect((await storeJourneyRecordings.recordingsOf(pays.id)).some((r) => r.state === "failed" && r.error?.startsWith("its terminal's output didn't come back from its cell: an afk-cell before AFK-3699 gives its pod no pty"))).toBe(true);
  });

  it("queues a recording for a complete journey that has never had one, once (AFK-1867)", async () => {
    const { w, pays, tips } = await journeyWorld();
    const { sweepRecordings } = await import("./journey-record");
    const only = { productId: w.product.id };
    // The declaring landing marks what it changed after it lands; let it, first.
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    // Made complete outside a landing, as a journey completed before recordings existed was: no row marks it.
    await storeJourneyRuns.completeJourneys(w.product.id, [tips.ref]);
    expect(await storeJourneyRecordings.recordingsOf(tips.id)).toEqual([]);
    // Todos naming both are in flight, their work off main, so the sweep marks it and starts nothing.
    const naming = await storeTodoWrites.createTodo(w.product.id, "Tipping", BY_HUMAN);
    await storeProducts.setTodoAcceptance(BY_PLATFORM, naming.id, `1. A guest tips.\nJourney: ${tips.ref}\nJourney: ${pays.ref}`);
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    offMain(w, naming.ref);
    expect(await sweepRecordings(only)).toBeNull();
    expect((await storeJourneyRecordings.recordingsOf(tips.id)).map((r) => [r.state, r.repoName, r.reasons])).toEqual([["waiting", "app", ["it has never been recorded"]]]);
    expect(await sweepRecordings(only)).toBeNull();
    expect(await storeJourneyRecordings.recordingsOf(tips.id)).toHaveLength(1);
  });

  it("records an unaccepted journey again once afk's recorder changes, and leaves one whose stamp matches or a person accepted (AFK-3738)", async () => {
    const { w, place, pays, tips } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { recorderStamp } = await import("./journey-kit");
    const only = { productId: w.product.id };
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    await storeJourneyRuns.completeJourneys(w.product.id, [tips.ref]);
    const now = await recorderStamp({ browser: true, simulator: false, terminal: false, http: false });
    const sha = "a".repeat(40);
    /** A journey's waiting recording run to its end by the recorder `recorder` stamps. */
    const recorded = async (journeyId: string, recorder: string | null) => {
      const [waiting] = (await storeJourneyRecordings.openRecordings()).filter((r) => r.journeyId === journeyId && r.state === "waiting");
      expect(await storeJourneyRecordings.startRecording(waiting.id, sha, recorder)).toBe(true);
      await storeJourneyRecordings.endRecording(waiting.id, { state: "recorded", file: "c.mp4", durationMs: 9000, steps: [] });
      return waiting.id;
    };
    const waiting = async (journeyId: string) => (await storeJourneyRecordings.recordingsOf(journeyId)).filter((r) => r.state === "waiting").map((r) => r.reasons);
    // Todos naming both are in flight, their work off main, so the sweep marks and starts nothing.
    const naming = await storeTodoWrites.createTodo(w.product.id, "Paying and tipping", BY_HUMAN);
    await storeProducts.setTodoAcceptance(BY_PLATFORM, naming.id, `1. A guest pays and tips.\nJourney: ${pays.ref}\nJourney: ${tips.ref}`);
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    offMain(w, naming.ref);
    // Recorded by this install's recorder: left alone, tick after tick.
    await recorded(pays.id, now);
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: tips.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    // A recording from before stamps has none: it counts as an earlier recorder's.
    await recorded(tips.id, null);
    expect(await sweepRecordings(only)).toBeNull();
    expect(await waiting(pays.id)).toEqual([]);
    expect(await waiting(tips.id)).toEqual([["afk's recorder changed"]]);
    expect(await sweepRecordings(only)).toBeNull();
    expect(await storeJourneyRecordings.recordingsOf(tips.id)).toHaveLength(2);
    // Started off Activity, it is stamped by the recorder now, so its recording, failed or not, isn't marked again.
    place.record = async () => ({ state: "failed", output: "no browser here" });
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, false);
    expect(await sweepRecordings(only)).toBe(tips.ref);
    await recordingsSettled();
    expect((await storeJourneyRecordings.recordingsOf(tips.id))[0]).toMatchObject({ state: "failed", recorder: now });
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    expect(await sweepRecordings(only)).toBeNull();
    expect(await waiting(tips.id)).toEqual([]);

    // An earlier recorder's stamp differs: marked, unless a person accepted that recording.
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    const accepted = await recorded(pays.id, "0123456789abcdef");
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: tips.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    await recorded(tips.id, "0123456789abcdef");
    await storeJourneyAnswers.acceptJourneyRecording({ journeyId: pays.id, version: sha, recording: accepted, personId: "p-avery" });
    expect(await sweepRecordings(only)).toBeNull();
    expect(await waiting(pays.id)).toEqual([]);
    expect(await waiting(tips.id)).toEqual([["afk's recorder changed"]]);
  });

  it("records a journey afk failed again once the place it failed in changes, once a change, and never one its test failed (AFK-5607)", async () => {
    const { w, place, pays, tips } = await journeyWorld();
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { PLACE_CHANGED } = await import("./journey-place");
    const { RECORDER_FAILED } = await import("./journey-faults");
    const { recorderStamp } = await import("./journey-kit");
    const recorder = await recorderStamp({ browser: true, simulator: false, terminal: false, http: false });
    const only = { productId: w.product.id };
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(1));
    await storeJourneyRuns.completeJourneys(w.product.id, [tips.ref]);
    const sha = "a".repeat(40);
    /** A journey's waiting recording failed with `error` by this install's recorder, in the place `at` stamps. */
    const failed = async (journeyId: string, error: string, at: string | null) => {
      const [waiting] = (await storeJourneyRecordings.openRecordings()).filter((r) => r.journeyId === journeyId && r.state === "waiting");
      expect(await storeJourneyRecordings.startRecording(waiting.id, sha, recorder, at)).toBe(true);
      await storeJourneyRecordings.endRecording(waiting.id, { state: "failed", failedStep: null, error });
    };
    const waiting = async (journeyId: string) => (await storeJourneyRecordings.recordingsOf(journeyId)).filter((r) => r.state === "waiting").map((r) => r.reasons);
    // Todos naming both are in flight, their work off main, so the sweep marks and starts nothing.
    const naming = await storeTodoWrites.createTodo(w.product.id, "Paying and tipping", BY_HUMAN);
    await storeProducts.setTodoAcceptance(BY_PLATFORM, naming.id, `1. A guest pays and tips.\nJourney: ${pays.ref}\nJourney: ${tips.ref}`);
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    offMain(w, naming.ref);
    // afk's own failure from before places were stamped counts as changed, once; a failed step of the product's test never does.
    await failed(pays.id, `${RECORDER_FAILED}EXDEV: cross-device link not permitted, rename`, null);
    await storeJourneyRecordings.markJourneysChanged(w.product.id, "app", [{ ref: tips.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    await failed(tips.id, "expect(received).toBeVisible() failed", null);
    expect(await sweepRecordings(only)).toBeNull();
    expect(await waiting(pays.id)).toEqual([[PLACE_CHANGED]]);
    expect(await waiting(tips.id)).toEqual([]);
    // Run where it ran before, and lost there again: stamped with that place, so nothing changed and it isn't marked again.
    place.record = async () => ({ state: "error", output: "[afk] the cell lost its pod", result: null });
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, false);
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    const [again] = await storeJourneyRecordings.recordingsOf(pays.id);
    expect(again).toMatchObject({ state: "failed", place: "afk dev · cell none" });
    expect(again.error).toMatch(/^its recording didn't come back from where it ran \(it error\)/);
    await storeProducts.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    expect(await sweepRecordings(only)).toBeNull();
    expect(await sweepRecordings(only)).toBeNull();
    expect(await waiting(pays.id)).toEqual([]);
    // afk installed again: the place changed, so it is marked, once.
    vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", "tier-1234567");
    onTestFinished(() => void vi.unstubAllEnvs());
    expect(await sweepRecordings(only)).toBeNull();
    expect(await sweepRecordings(only)).toBeNull();
    expect(await waiting(pays.id)).toEqual([[PLACE_CHANGED]]);
    expect(await storeJourneyRecordings.recordingsOf(pays.id)).toHaveLength(3);
    expect(await waiting(tips.id)).toEqual([]);
  });

  it("fails closed where a complete journey's report can't be read", async () => {
    let report: { text: string } | { missing: string } | undefined;
    const { w, pays } = await journeyWorld({ report: () => report ?? { text: playwright({ "a guest pays": "expected", "a guest tips": "skipped" }) } });
    toMain(w);
    report = { missing: "the check wrote no report at test-results/e2e.json" };
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\ntest.fixme('a guest tips')\n// faster\n", "Touch the test");
    push(w.bare, w.work, "AFK-9", "unread");
    const l = await land(w.product.id, "AFK-9", "unread");
    expect(l.state).toBe("failed");
    expect(l.result!.error).toContain(`${pays.ref} (A guest pays) is complete, and its result can't be read: e2e's report wasn't read: the check wrote no report`);
  });
});
