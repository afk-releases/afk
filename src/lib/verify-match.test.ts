import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

/**
 * The change Verify's match is stated once (AFK-2558): `passHolds`, beside the
 * gate's read of the store. These cases change it there, and only there, and
 * watch the gate (`verifyPassFor`, which `land` meets) and the ask
 * (`askVerify`) both follow, so the ask can't say "already passed" while the
 * gate refuses.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-verify-match-"));
  process.env.AFK_HOME = home;
  return { home, strict: false };
});

vi.mock("./store/verify-passes", async (actual) => {
  const real = await actual<typeof import("./store/verify-passes")>();
  return {
    ...real,
    // Tightened: the same diff on another head no longer holds.
    passHolds: (change: import("./store/verify-passes").ChangeKey) =>
      sandbox.strict ? (v: { patchId: string; headSha: string }) => v.patchId === change.patchId && v.headSha === change.head : real.passHolds(change),
  };
});

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")) };
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify, recordVerify } = await import("./verify");
/** No gitleaks before the round: these cases are about what the round reads (AFK-3541). */
const noScan = async () => null;

const { verifyPassFor } = await import("./verify-gate");
const { bareOf } = await import("./delivery/verdicts");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A product whose repo lands through `land`, its bare repo on afk's remote, a Do's todo, and a work clone. */
async function world() {
  const p = await db.createProduct(`match ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { lander: true });
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "README.md"), "hi\n");
  git(repo.localPath, "add", "-A");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "init");
  const product = (await db.getProduct(p.id))!;
  const bare = await bareOf(product, "app");
  const work = path.join(sandbox.home, `work-${product.slug}`);
  execFileSync("git", ["clone", "-q", bare, work], { cwd: tmpdir() });
  const todo = await db.createTodo(product.id, "Change a", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  return { product, bare, work, todo, doSession };
}

/** Commit in the work clone and push it as the Do's branch. */
function pushChange(w: Awaited<ReturnType<typeof world>>, ref: string, amend = false) {
  if (!amend) {
    writeFileSync(path.join(w.work, "a.txt"), "a\n");
    git(w.work, "add", "-A");
  }
  // An amend keeps the message and moves the author date, so the head is new and the change, messages included, is the same.
  git(w.work, ...AUTHOR, "commit", "-q", ...(amend ? ["--amend", "--no-edit", "--date=2001-01-01T00:00:00Z"] : ["-m", "change a"]));
  git(w.bare, "fetch", "-q", w.work, `+HEAD:refs/heads/s/${ref}/a`);
  return git(w.work, "rev-parse", "HEAD");
}

/** A round asked on the branch and passed, as its Verify session would record it. */
async function passRound(w: Awaited<ReturnType<typeof world>>) {
  const todo = (await db.getTodo(w.todo.id))!;
  const asked = await askVerify(w.product, todo, w.doSession.id, { repo: "app", branch: "a", proof: "p" }, noScan, noScan);
  if (typeof asked === "string") throw new Error(asked);
  await db.setTodoWait(BY_PLATFORM, todo.id, { on: asked.wait, why: "its Verify" });
  const verify = await db.createSession("product", w.product.id, "Verify", "verify");
  expect(await db.startVerification(asked.verification.id, verify.id)).toBe(true);
  const r = await recordVerify(verify.id, { verdict: "pass", findings: [] });
  if (typeof r === "string") throw new Error(r);
}

describe("the change Verify's match, stated once (AFK-2558)", () => {
  it("lets the same diff on a new head through both the gate and the ask, as the match says", async () => {
    sandbox.strict = false;
    const w = await world();
    pushChange(w, w.todo.ref);
    await passRound(w);
    const head = pushChange(w, w.todo.ref, true);

    const gate = await verifyPassFor(w.product, w.todo, "app", "a");
    expect(gate).toMatchObject({ head, pass: { round: 1 } });
    expect(await askVerify(w.product, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p" }, noScan, noScan)).toMatch(/already passed this change in round 1/);
  });

  it("follows a match changed in that one place: the gate refuses and the ask opens a round, never 'already passed'", async () => {
    const w = await world();
    pushChange(w, w.todo.ref);
    sandbox.strict = false;
    await passRound(w);
    const head = pushChange(w, w.todo.ref, true);
    sandbox.strict = true;
    try {
      const gate = await verifyPassFor(w.product, w.todo, "app", "a");
      expect(gate).toMatch(new RegExp(`at ${head.slice(0, 7)}\\) has no Verify pass: its Verify passed round 1 on a different change`));
      const asked = await askVerify(w.product, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p" }, noScan, noScan);
      if (typeof asked === "string") throw new Error(asked);
      expect(asked.verification).toMatchObject({ round: 2, headSha: head, state: "queued" });
    } finally {
      sandbox.strict = false;
    }
  });

  it("refuses where main's name can't be read from afk's remote, rather than guess it", async () => {
    const w = await world();
    pushChange(w, w.todo.ref);
    // The bare repo's HEAD follows the checkout's branch (prepareBare), so both go detached.
    git(w.product.repos[0].localPath, "checkout", "-q", "--detach");
    git(w.bare, "update-ref", "--no-deref", "HEAD", git(w.bare, "rev-parse", "refs/heads/main"));
    expect(await verifyPassFor(w.product, w.todo, "app", "a")).toBe("main's name could not be read: the repo's HEAD on afk's remote names no branch");
  });
});
