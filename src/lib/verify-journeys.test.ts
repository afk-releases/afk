import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * A Verify's brief gains a journeys row (AFK-1852): the journeys a Do's
 * change touches, read from main's .afk/journeys.yaml and the branch's in a
 * real git repo, and those its todo's Journey: line names.
 */
vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/journeys")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { journeysOfChange } = await import("./verify-journeys");
const { verifyTask } = await import("./wakes");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(dir: string, files: Record<string, string>, message: string): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

const entry = (ref: string, file: string, name: string) => `  ${ref}:\n    test: { file: ${file}, name: ${name} }\n    fast: e2e\n    slow: npx playwright test ${file}\n    surfaces: [{ kind: browser, name: Desk }]\n`;

describe("journeysOfChange", () => {
  it("shows each journey the change touches, where it stands and what the change does to it, in the brief", async () => {
    const p = await db.createProduct(`verify journeys ${Math.random().toString(36).slice(2)}`);
    const pays = await db.addJourney({ productId: p.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const tips = await db.addJourney({ productId: p.id, title: "A guest tips", roles: ["Guest"], why: "Thanks." });
    const books = await db.addJourney({ productId: p.id, title: "A guest books", roles: ["Guest"], why: "Tables." });
    const quiet = await db.addJourney({ productId: p.id, title: "A manager closes", roles: ["Manager"], why: "Night." });
    const todo = await db.createTodo(p.id, "Pay faster", { creator: "agent" });
    await db.setTodoAcceptance(BY_PLATFORM, todo.id, `1. Paying is faster.\nJourney: ${books.ref}`);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-verify-journeys-"));
    git(dir, "init", "-q", "-b", "main");
    commit(dir, { "e2e/pay.spec.ts": "pays\n", "e2e/close.spec.ts": "closes\n", ".afk/journeys.yaml": `journeys:\n${entry(pays.ref, "e2e/pay.spec.ts", "a guest pays")}${entry(quiet.ref, "e2e/close.spec.ts", "a manager closes")}` }, "main");
    git(dir, "checkout", "-q", "-b", "change");
    const head = commit(
      dir,
      { "e2e/pay.spec.ts": "pays faster\n", ".afk/journeys.yaml": `journeys:\n${entry(pays.ref, "e2e/pay.spec.ts", "a guest pays")}${entry(quiet.ref, "e2e/close.spec.ts", "a manager closes")}${entry(tips.ref, "e2e/tip.spec.ts", "a guest tips")}` },
      "the change",
    );
    git(dir, "checkout", "-q", "main");
    const row = await journeysOfChange((await db.getProduct(p.id))!, (await db.getTodo(todo.id))!, dir, head, ["e2e/pay.spec.ts", ".afk/journeys.yaml"]);
    expect(row).toContain(`${pays.ref} "A guest pays", being built, no result on main yet: this change "changes its test file, e2e/pay.spec.ts"`);
    expect(row).toContain(`${tips.ref} "A guest tips", being built, no result on main yet: this change "adds its entry to .afk/journeys.yaml"`);
    expect(row).toContain(`${books.ref} "A guest books", being built, no result on main yet: this change "named on its todo's Journey: line"`);
    expect(row).not.toContain(quiet.ref);
    const brief = verifyTask(todo.ref, { round: 1, repoName: "app", branch: "change", headSha: head, proof: "the suite", disputes: [], rulings: [] }, [], { findings: { tests: "nothing found", dependencies: "nothing found", longFiles: "nothing found", journeys: row } });
    expect(brief).toContain("- Journeys this change touches (AFK-1852)");
  });

  it("says in one line that a change touches none", async () => {
    const p = await db.createProduct(`verify journeys ${Math.random().toString(36).slice(2)}`);
    await db.addJourney({ productId: p.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const todo = await db.createTodo(p.id, "Words", { creator: "agent" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-verify-journeys-"));
    git(dir, "init", "-q", "-b", "main");
    commit(dir, { "README.md": "a\n" }, "main");
    git(dir, "checkout", "-q", "-b", "change");
    const head = commit(dir, { "README.md": "b\n" }, "the change");
    git(dir, "checkout", "-q", "main");
    expect(await journeysOfChange((await db.getProduct(p.id))!, (await db.getTodo(todo.id))!, dir, head, ["README.md"])).toMatch(/^- Journeys: this change touches none/);
  });
});
