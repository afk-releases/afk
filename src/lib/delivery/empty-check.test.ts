import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A helm delivery whose change set reads empty (AFK-4115): where its line
 * doesn't reserve the target to the user, as `ask-destructive` or no `ask`
 * doesn't, it goes, execute installs nothing, and verify runs the script's
 * check mode where its diff printed `### afk-check`, recording the check's
 * outcome. Under `ask` it is recorded with nothing executed, its check
 * included, and no card is put (AFK-3125).
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-empty-check-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../repo-path", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  IMAGES_ROOT: require("node:path").join(sandbox.home, "images"),
}));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=session", ...args], { cwd, encoding: "utf8" }).trim();

afterEach(() => {
  vi.unstubAllEnvs();
});

const DO = { sessionId: "sess-do", job: "do" };

/** A fence-like target whose install script writes each mode it runs in, prints `### afk-check` in diff mode unless told not to, and fails its check where told to. */
async function world() {
  const p = await db.createProduct(`empty check ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "fixture-deploy");
  const state = mkdtempSync(path.join(sandbox.home, "state-"));
  mkdirSync(path.join(repo.localPath, "deploy"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(
    path.join(repo.localPath, "deploy/install.sh"),
    [
      "#!/bin/sh",
      `echo "$AFK_DELIVERY_MODE" >> "${state}/modes"`,
      'case "$AFK_DELIVERY_MODE" in',
      `  diff) [ -e "${state}/no-check" ] || echo '### afk-check' ;;`,
      `  check) [ -e "${state}/fail" ] && { echo "✗ a route from the fixture's sessions didn't hold"; exit 1; }; echo "✓ every route from the fixture's sessions held" ;;`,
      "esac",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "install");
  const version = git(repo.localPath, "rev-parse", "HEAD");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "fixture-deploy");
  await prepareBare(bare, repo.localPath);
  git(bare, "fetch", "-q", repo.localPath, "+refs/heads/*:refs/heads/*");
  const credential = path.join(state, "kube.json");
  writeFileSync(credential, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
  const kubectl = path.join(state, "kubectl");
  writeFileSync(kubectl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("AFK_KUBECTL", kubectl);
  await db.putDeliveryTarget(product.id, "fence", { kind: "helm", repo: "fixture-deploy", script: "deploy/install.sh", context: "fixture", credential, health: null });
  const modes = () => (existsSync(path.join(state, "modes")) ? readFileSync(path.join(state, "modes"), "utf8").trim().split("\n") : []);
  return { product, version, state, modes };
}

const policy = (line: string) => ({
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
  getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\ndeliver: ${line}\n\`\`\`\n` }) as never,
});

/** Evaluates the target and confirms it under `line`, with a card surface that counts what it is shown; the modes the script ran in from the confirming call on. */
async function deliverEmpty(w: Awaited<ReturnType<typeof world>>, line: string) {
  const ops = policy(line);
  const cards: unknown[] = [];
  const approve = async (card: unknown) => (cards.push(card), { approved: true });
  const d = await evaluateDelivery(w.product, "fence", w.version, DO, ops);
  expect(d.changes).toEqual([]);
  const before = w.modes().length;
  const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the fence, unchanged" }, DO, approve, { world: ops });
  return { out, cards, ran: w.modes().slice(before) };
}

describe("an empty helm change set (AFK-4115)", () => {
  for (const line of ["fence by do, ask-destructive", "fence by do"]) {
    it(`under \`${line}\` goes with no card, installs nothing, and is proved by the check mode`, async () => {
      const w = await world();
      const { out, cards, ran } = await deliverEmpty(w, line);
      expect(out.state).toBe("delivered");
      expect(cards).toEqual([]);
      // The turn phase's look, verify's diff, then the check: never an apply.
      expect(ran).toEqual(["diff", "diff", "check"]);
      expect(out.delivery.output).toContain("✓ every route from the fixture's sessions held");
      expect(out.delivery.judgement).not.toMatch(/recorded with nothing executed/);
    });
  }

  it("is recorded failed with the check's own lines where the check doesn't hold", async () => {
    const w = await world();
    writeFileSync(path.join(w.state, "fail"), "");
    const { out, ran } = await deliverEmpty(w, "fence by do, ask-destructive");
    expect(out.state).toBe("failed");
    expect(ran).toEqual(["diff", "diff", "check"]);
    expect(out.delivery.output).toContain("✗ a route from the fixture's sessions didn't hold");
  });

  it("runs no check where the diff printed no `### afk-check`, and is still delivered", async () => {
    const w = await world();
    writeFileSync(path.join(w.state, "no-check"), "");
    const { out, ran } = await deliverEmpty(w, "fence by do, ask-destructive");
    expect(out.state).toBe("delivered");
    expect(ran).toEqual(["diff", "diff"]);
  });

  it("under `ask` is recorded with nothing executed, its check included, and puts no card", async () => {
    const w = await world();
    const { out, cards, ran } = await deliverEmpty(w, "fence by do, ask");
    expect(out.state).toBe("delivered");
    expect(cards).toEqual([]);
    // Only the turn phase's look at the target: no execute, no verify, no check.
    expect(ran).toEqual(["diff"]);
    expect(out.delivery.judgement).toMatch(/nothing changes, so it was recorded with nothing executed and needed no card$/);
    expect(out.delivery.output).toMatch(/nothing was executed/);
  });
});
