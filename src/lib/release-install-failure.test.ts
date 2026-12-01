import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "@/lib/domain/releases";

/**
 * AFK-5422: an Install now press whose confirming call fails before anything
 * runs, here the hub's install script in diff mode printing a line and
 * exiting 1. The delivery stays evaluated, its row keeps the script's tail
 * redacted under a `✗` line, the panel reads it from the row, the leader's
 * log line carries the same text, and the ops wake sweep's reader finds it.
 * A fresh evaluation that fails after the target moved is what the release
 * names next, so the panel shows that row's failure.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-install-failure-"));
  process.env.AFK_HOME = home;
  return { home };
});

const state = vi.hoisted(() => ({
  /** A confirming call scripted in place of the real one, where a case sets it. */
  confirm: null as null | (() => Promise<unknown>),
}));

vi.mock("@/lib/repo-path", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  IMAGES_ROOT: require("node:path").join(sandbox.home, "images"),
}));
vi.mock("@/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
// The hub's gates are met: what fails here is the confirming call's own diff.
vi.mock("@/lib/delivery/deliver", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/delivery/deliver")>();
  return {
    ...real,
    evidenceItemsNow: async () => ({ evidence: [], chained: true }),
    confirmDelivery: (...args: Parameters<typeof real.confirmDelivery>) => (state.confirm ? state.confirm() : real.confirmDelivery(...args)),
  };
});

const db = {
  ...(await import("@/lib/store/bound/deliveries")),
  ...(await import("@/lib/store/bound/products")),
  ...(await import("@/lib/store/bound/release-builds")),
  ...(await import("@/lib/store/bound/roles")),
  ...(await import("@/lib/store/bound/docs")),
};
const { bareRepoPath, prepareBare } = await import("@/lib/git-remote");
const { evaluateDelivery } = await import("@/lib/delivery/deliver");
const { hubReleaseSummary, installFailure, installRelease, pressUnderWay } = await import("@/lib/release-train");
const { log } = await import("@/lib/log");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=session", ...args], { cwd, encoding: "utf8" }).trim();

// Built at run time, so no scanner reads a token in this file: a GitHub token's shape, which afk's rules redact.
const TOKEN = `ghp_${"Q".repeat(36)}`;
const RUNNING = "1".repeat(40);
const SHA = "0123456789ab".padEnd(40, "c");

let product: Awaited<ReturnType<typeof db.getProduct>> & object;
let fail = "";
let version = "";
let buildId = "";

beforeAll(async () => {
  const tag = Math.random().toString(36).slice(2);
  const p = await db.createProduct(`afk install ${tag}`);
  await db.createProductRepo(p.id, "afk");
  const repo = await db.createProductRepo(p.id, "afk-deploy");
  const dir = mkdtempSync(path.join(sandbox.home, "state-"));
  fail = path.join(dir, "fail");
  mkdirSync(path.join(repo.localPath, "deploy/hub"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  // Diff mode prints a line and exits 1 while the fail file stands, as `helm repo update` failing near the script's top would.
  writeFileSync(
    path.join(repo.localPath, "deploy/hub/install.sh"),
    [
      "#!/bin/sh",
      `if [ "$AFK_DELIVERY_MODE" = diff ] && [ -e "${fail}" ]; then`,
      `  echo "Error: looks like \\"https://openbao.example/charts\\" is not a valid chart repository (token ${TOKEN})"`,
      "  exit 1",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "install");
  version = git(repo.localPath, "rev-parse", "HEAD");
  product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "afk-deploy");
  await prepareBare(bare, repo.localPath);
  git(bare, "fetch", "-q", repo.localPath, "+refs/heads/*:refs/heads/*");
  const credential = path.join(dir, "kube.json");
  writeFileSync(credential, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
  const kubectl = path.join(dir, "kubectl");
  writeFileSync(kubectl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("AFK_KUBECTL", kubectl);
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "hub", credential, health: null };
  await db.putDeliveryTarget(product.id, "hub", spec);
  // Install now is a person's press, so the policy reserves the hub to the user.
  const doc = await db.createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "```ops-schedule\ndeliver: hub by ops_manager, ask\n```\n");
  await db.setDocAccepted(doc.id, true);

  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", RUNNING);
  vi.stubEnv("AFK_RELEASE_TARGET", `${product.slug}/hub`);
  const build = await db.startReleaseBuild({ productId: product.id, sha: SHA, cellId: "cell-1" });
  await db.finishReleaseBuild(build.id, { state: "built" });
  buildId = build.id;
});
afterAll(() => vi.unstubAllEnvs());

/** Prepare the release afresh: the ops manager's evaluation of the hub, named by the build. */
async function prepared() {
  rmSync(fail, { force: true });
  const d = await evaluateDelivery(product, "hub", version, { sessionId: null, job: "ops_manager" });
  await db.prepareReleaseBuild(buildId, { deployCommit: version, deliveryId: d.id });
  return d;
}

/** Press Install now and wait for the press to end. */
async function press(deliveryId: string) {
  await installRelease(deliveryId, { id: "p-lee", name: "Lee Hart" });
  await vi.waitFor(() => expect(pressUnderWay(deliveryId)).toBe(false), { timeout: 20_000, interval: 50 });
  // The press's end runs a tick behind the flag.
  await new Promise((r) => setTimeout(r, 50));
}

describe("an Install now whose confirming call's diff exits 1 (AFK-5422)", () => {
  it("keeps the script's redacted tail on the evaluated row, the panel, the log line and the ops manager's reading", async () => {
    const d = await prepared();
    expect(await installFailure(product)).toBeNull();
    writeFileSync(fail, "");
    const warn = vi.spyOn(log, "warn");
    await press(d.id);

    // Nothing ran, so the delivery is still evaluated, and its row keeps what the script said, as a failed evaluation's does.
    const row = (await db.getDelivery(d.id))!;
    expect(row.state).toBe("evaluated");
    expect(row.output).toContain("✗ deploy/hub/install.sh hub (diff) exited 1");
    expect(row.output).toContain("is not a valid chart repository");
    expect(row.output).not.toContain(TOKEN);
    expect(row.output).toMatch(/GitHub token/);

    // The panel reads it from the row, with no press error held beside it, so a restart keeps it.
    const summary = await hubReleaseSummary();
    expect(summary?.phase).toBe("available");
    expect(summary?.hub?.pressed ?? null).toBeNull();
    const failure = summary?.hub?.prepared?.pressFailure;
    expect(failure?.why).toBe("deploy/hub/install.sh hub (diff) exited 1");
    expect(failure?.tail.join("\n")).toContain("is not a valid chart repository");
    expect(failure?.tail.join("\n")).not.toContain(TOKEN);

    // The leader's log line carries the same redacted text.
    const line = warn.mock.calls.map((c) => String(c[1])).find((m) => m.startsWith("installing afk 0123456 failed"));
    expect(line).toContain("is not a valid chart repository");
    expect(line).not.toContain(TOKEN);
    warn.mockRestore();

    // What the ops wake sweep reads: once per delivery and failed line.
    const found = await installFailure(product);
    expect(found).toMatchObject({ subject: `${d.id}:deploy/hub/install.sh hub (diff) exited 1`, deliveryId: d.id, sha: SHA, state: "evaluated" });
    expect(found?.tail.join("\n")).toContain("is not a valid chart repository");

    // Pressed again for the same cause, the reading is the same, so the sweep tells nothing new.
    await press(d.id);
    expect((await installFailure(product))?.subject).toBe(found?.subject);
  }, 60_000);

  it("names the fresh evaluation that failed after the target moved, so the panel shows its failure", async () => {
    const d = await prepared();
    let failed = { id: "" };
    // The confirming call's diff found the target moved, superseded the delivery, and its fresh evaluation failed.
    state.confirm = async () => {
      await db.updateDelivery(d.id, { state: "superseded", finishedAt: new Date().toISOString() });
      failed = await db.recordEvaluation({ productId: product.id, target: "hub", version, changes: [], changeText: "(evaluation failed: nothing was judged)", pins: {}, sessionId: null, job: null });
      await db.updateDelivery(failed.id, { state: "failed", output: "✗ deploy/hub/install.sh hub (diff) exited 1\nError: the Zot port-forward didn't come up", finishedAt: new Date().toISOString() });
      throw Object.assign(new Error(`evaluating hub at ${version.slice(0, 7)} failed (delivery ${failed.id}): deploy/hub/install.sh hub (diff) exited 1`), { deliveryId: failed.id, failure: "deploy/hub/install.sh hub (diff) exited 1" });
    };
    try {
      await press(d.id);
    } finally {
      state.confirm = null;
    }
    const summary = await hubReleaseSummary();
    expect(summary?.hub?.prepared?.deliveryId).toBe(failed.id);
    expect(summary?.phase).toBe("failed");
    expect(summary?.failure?.reason).toBe("The hub delivery failed: deploy/hub/install.sh hub (diff) exited 1");
    expect(summary?.failure?.tail).toContain("Error: the Zot port-forward didn't come up");
    expect(await installFailure(product)).toMatchObject({ deliveryId: failed.id, state: "failed" });
  }, 60_000);
});
