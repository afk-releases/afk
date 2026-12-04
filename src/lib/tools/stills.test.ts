import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createProduct, createProductRepo, getProduct, setTodoAcceptance } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { openStills } from "../store/bound/stills";
import { createTodo } from "../store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { bareRepoPath } from "../git-remote";
import { stillTools } from "./stills";

/*
 * name_still (AFK-1866): a Do names the product's own test and the screenshot
 * it attaches, for its todo's Still: line, against a check main declares.
 */

const CHECKS = "checks:\n  e2e:\n    image: mcr.microsoft.com/playwright:v1.64.1-noble\n    run: npx playwright test\n  readme:\n    where: mac\n    mac: { kind: test, swift_package: . }\n";

async function aDo(criteria: string | null = "1. The form is empty.\nStill: the order form, empty") {
  const p = await createProduct(`still-${Math.random().toString(36).slice(2, 8)}`);
  await createProductRepo(p.id, "app");
  const work = mkdtempSync(path.join(tmpdir(), "afk-still-tool-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: work });
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(work, ".afk"));
  writeFileSync(path.join(work, ".afk", "checks.yaml"), CHECKS);
  git("add", ".");
  git("commit", "-q", "-m", "Checks");
  const product = (await getProduct(p.id))!;
  mkdirSync(path.dirname(bareRepoPath(product.slug, "app")), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", work, bareRepoPath(product.slug, "app")], { cwd: tmpdir() });
  const todo = await createTodo(product.id, "The order form, empty", BY_HUMAN);
  if (criteria) await setTodoAcceptance(BY_PLATFORM, todo.id, criteria);
  const session = await createSession("todo", todo.id, "Do", "do");
  const [tool] = stillTools({ productId: product.id, sessionId: session.id, todoId: todo.id, job: "do", rolesOn: [] });
  const call = async (args: Record<string, unknown>) => JSON.parse(await (tool as unknown as { run: (a: unknown) => Promise<string> }).run(args));
  return { product, todo, call };
}

const ARGS = { repo: "app", check: "e2e", test: { file: "e2e/s.spec.js", name: "the order form, empty" }, attachment: "still" };

describe("name_still", () => {
  it("names the still against the todo, and naming it again replaces it", async () => {
    const { todo, call } = await aDo();
    const first = await call(ARGS);
    expect(first.line).toBe("the order form, empty");
    const again = await call({ ...ARGS, attachment: "screen" });
    expect(again.still).toBe(first.still);
    const mine = (await openStills()).filter((s) => s.todoId === todo.id);
    expect(mine).toEqual([expect.objectContaining({ state: "named", check: "e2e", attachment: "screen", test: ARGS.test, line: "the order form, empty" })]);
  });

  it("refuses a todo whose criteria name no Still: line", async () => {
    const { call } = await aDo("1. It works.\nJourney: none");
    await expect(call(ARGS)).rejects.toThrow(/criteria name no `Still:` line/);
  });

  it("refuses a check main doesn't declare, one that runs on a Mac, a repo it doesn't have and a file outside the repo", async () => {
    const { call } = await aDo();
    await expect(call({ ...ARGS, check: "nope" })).rejects.toThrow(/declares no check nope/);
    await expect(call({ ...ARGS, check: "readme" })).rejects.toThrow(/doesn't run a command in an image/);
    await expect(call({ ...ARGS, repo: "web" })).rejects.toThrow(/has no repo web/);
    await expect(call({ ...ARGS, test: { file: "../x.spec.js", name: "x" } })).rejects.toThrow(/inside it/);
  });
});
