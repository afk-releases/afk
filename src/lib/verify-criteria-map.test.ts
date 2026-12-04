import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

/**
 * A Do's criteria map through its Verify ask (AFK-10641): refused before the
 * round where it doesn't fit the todo's numbered criteria, its own or its
 * epic's, and kept on the round it opens, while the Verify's brief leaves
 * it out: on the verify eval cases the Do's claims pulled verdicts.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-verify-criteria-"));
  process.env.AFK_HOME = home;
  return { home };
});

const db = {
  ...(await import("./store/bound/products")),
  ...(await import("./store/bound/sessions")),
  ...(await import("./store/bound/todo-writes")),
  ...(await import("./store/bound/verifications")),
  ...(await import("./store/bound/verify-asks")),
  ...(await import("./store/bound/epics")),
};
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify, briefOf } = await import("./verify");
const { verifyTask } = await import("./wakes");
const { bareOf } = await import("./delivery/verdicts");
/** No gitleaks or code-health reading before the round: these cases are about the map. */
const noScan = async () => null;

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const CRITERIA = "1. The a file says a.\n2. It says nothing else.\nNo journey: nothing a person sees.";

/** A product whose repo lands through `land`, a Do's todo with `criteria` (none where null), and its branch pushed. */
async function world(criteria: string | null) {
  const p = await db.createProduct(`criteria ${Math.random().toString(36).slice(2)}`);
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
  if (criteria) await db.setTodoAcceptance(null, todo.id, criteria);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  writeFileSync(path.join(work, "a.txt"), "a\n");
  git(work, "add", "-A");
  git(work, ...AUTHOR, "commit", "-qm", "change a");
  git(bare, "fetch", "-q", work, `+HEAD:refs/heads/s/${todo.ref}/a`);
  return { product, todo, doSession };
}

type World = Awaited<ReturnType<typeof world>>;
type Map = { n: number; shownBy: string; atBase: string }[];

const ask = async (w: World, criteria?: Map) =>
  askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "the suite", ...(criteria ? { criteria } : {}) }, noScan, noScan);
const rounds = async (w: World) => (await db.verificationsOf(w.todo.id)).length;

const MAP: Map = [
  { n: 1, shownBy: "test/a.test.js: the a file says a", atBase: "failed: expected 'a', got undefined (no a.txt at the base)" },
  { n: 2, shownBy: "test/a.test.js: nothing else", atBase: "failed at the same read" },
];

describe("a criteria map before the round (AFK-10641)", () => {
  it("refuses an ask with no map, or one missing a number, naming each, and records no round", async () => {
    const w = await world(CRITERIA);
    expect(await ask(w)).toMatch(new RegExp(`^${w.todo.ref}'s acceptance criteria are numbered \\(1, 2\\), so its Verify ask needs \`criteria\``));
    const missing = await ask(w, [MAP[0], { ...MAP[1], n: 3 }]);
    expect(missing).toContain("no entry for criterion 2");
    expect(missing).toContain(`3 is no criterion of ${w.todo.ref}`);
    expect(missing).toContain("No Verify was asked for.");
    expect(await rounds(w)).toBe(0);
    // Each ask's record names the gate that refused it (AFK-11277).
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => [a.outcome, a.refusedBy])).toEqual([
      ["refused", ["criteria"]],
      ["refused", ["criteria"]],
    ]);
  });

  it("opens the round with every number mapped, and the round keeps the map", async () => {
    const w = await world(CRITERIA);
    const asked = await ask(w, MAP);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification).toMatchObject({ round: 1, state: "queued", criteria: MAP });
    expect((await db.verificationsOf(w.todo.id))[0].criteria).toEqual(MAP);
  });

  it("reads the epic's criteria where the todo has none of its own", async () => {
    const w = await world(null);
    const epic = await db.createEpic({ productId: w.product.id, title: "An epic" });
    await db.setEpicAcceptance(epic.id, "1. Every member says a.");
    await db.setTodoEpic(null, w.todo.id, epic.id);
    expect(await ask(w)).toMatch(/are numbered \(1\)/);
    expect(typeof (await ask(w, [MAP[0]]))).not.toBe("string");
  });

  it("needs no map where the criteria have no numbered line, or there are none", async () => {
    const plain = await world("Done when a.txt says a.\nNo journey: nothing a person sees.");
    const asked = await ask(plain);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.criteria).toEqual([]);
    const none = await world(null);
    expect(typeof (await ask(none))).not.toBe("string");
  });
});

describe("the Verify's brief (AFK-10641)", () => {
  it("briefs a round carrying a map word for word as one without", async () => {
    const w = await world(CRITERIA);
    const asked = await ask(w, MAP);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.criteria).toEqual(MAP);
    const brief = await briefOf(asked.verification);
    const task = String(verifyTask(w.todo.ref, asked.verification, brief!.earlier, { findings: brief!.findings, rules: brief!.rules }));
    expect(task).toBe(String(verifyTask(w.todo.ref, Object.assign({}, asked.verification, { criteria: [] }), brief!.earlier, { findings: brief!.findings, rules: brief!.rules })));
    expect(task).toContain("- The Do's proof, in its words:");
    expect(task).not.toContain(MAP[0].atBase);
  });
});
