import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DocMeta } from "../domain/documents";
import type { HelmTargetSpec } from "../domain/releases";
import { REFUSED_LINE, REFUSED_RENDER, VALUES_AFTER, VALUES_BEFORE } from "./fence-rollback.fixture";
import { helmRun } from "./helm-template.fixture";

/**
 * A cell fence's rollback that Helm won't render under the chart the live
 * hub names (AFK-7419): refused, not failed, naming the chart, Helm's line
 * and the way back through the chain. Real git; the fence's install script
 * is a stand-in that prints what deploy/cell/install.sh printed for
 * delivery dc7381fb wherever the values name no egress hosts.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-fence-rollback-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/chains")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { evaluateDelivery } = await import("./deliver");
const { fenceRollbackRefusal, helmRenderRefusal, isCellFence, renderedChart } = await import("./fence-rollback");

const helm = spawnSync("helm", ["version", "--short"]).status === 0;

describe("Helm's refusal of a fence's render", () => {
  it("is read from what the script printed for dc7381fb, with the chart it rendered", () => {
    expect(helmRenderRefusal(REFUSED_RENDER)).toBe(REFUSED_LINE);
    expect(renderedChart(REFUSED_RENDER)).toBe("0.2.302");
    // Where the tail lost the release line, the script's own line still names the chart.
    expect(renderedChart(REFUSED_RENDER.split("\n").slice(3).join("\n"))).toBe("0.2.302");
  });

  it("reads a template that can't be read, and the schema's refusal with what it lists", () => {
    expect(helmRenderRefusal('Error: template: afk-cell/templates/agent.yaml:3:9: executing "x" at <.Values.a.b>: nil pointer evaluating interface {}.b')).toMatch(/^Error: template: afk-cell\/templates\/agent\.yaml/);
    const schema = "Error: values don't meet the specifications of the schema(s) in the following chart(s):\nafk-cell:\n- sessionsKube: fencedEgress is required\n\nmore";
    expect(helmRenderRefusal(schema)).toBe("Error: values don't meet the specifications of the schema(s) in the following chart(s): afk-cell: - sessionsKube: fencedEgress is required");
  });

  it("is nothing where the script died of something a retry can pass", () => {
    for (const out of [
      "no port-forward to the hub's Zot on hub-ctx: it didn't answer in 30 s",
      "afk/charts/afk-cell:0.2.302 isn't in the hub's Zot",
      "the chart pulled is sha256:aa, not the sha256:bb the hub names: not installed",
      "the cell's release afk-cell reads 'afk-cell-0.2.301 deployed', not afk-cell-0.2.302 deployed: deliver once its agent has upgraded to the chart the hub names",
      "afk/runner:abc, the runner the live hub names, couldn't be checked against this release's key: not delivered (AFK-6787)",
      "Error: Kubernetes cluster unreachable: Get \"https://10.0.0.1/version\": dial tcp 10.0.0.1:443: i/o timeout",
    ]) {
      expect(helmRenderRefusal(out)).toBeNull();
    }
  });

  it.skipIf(!helm)("is what Helm prints for 9ce382b-shaped values under this checkout's chart, and the values that name the hosts render", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-fence-render-"));
    try {
      const render = (values: string) => {
        writeFileSync(path.join(dir, "values.yaml"), values);
        const example = path.join(process.cwd(), "examples/azure/cells/example/values.yaml");
        const args = ["template", "afk-cell-fence", path.join(process.cwd(), "deploy/cell/chart"), "--namespace", "afk-cell-example", "-f", example, "-f", path.join(dir, "values.yaml"), "--set", "part=fence"];
        return helmRun(args);
      };
      const before = render(VALUES_BEFORE);
      expect(before.status).toBe(1);
      // The line and column move as the template is edited; the refusal is the fixture's.
      const at = (line: string | null) => line?.replace(/sessions-kube\.yaml:\d+:\d+/, "sessions-kube.yaml:L:C");
      expect(at(helmRenderRefusal(before.stderr))).toBe(at(REFUSED_LINE));
      expect(render(VALUES_AFTER).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the refusal's words", () => {
  it("name the chart, Helm's line and each step before the target, in order", () => {
    const why = fenceRollbackRefusal({ target: "devsquad-cell-fence", version: "9ce382b7416a", runs: "99edfc6d5a8c", chart: "0.2.302", helm: REFUSED_LINE, before: ["stg-cell-fence"] });
    expect(why).toBe(
      "a rollback of devsquad-cell-fence to 9ce382b, which it ran before, can't render under afk-cell 0.2.302, the chart the live hub names: " +
        `${REFUSED_LINE}. 9ce382b's values are from before that chart required them, so no retry renders them. ` +
        "The way back is a commit on main that reverts what devsquad-cell-fence's newest delivery (99edfc6) changed, keeping the values afk-cell 0.2.302 requires, delivered to stg-cell-fence, then to devsquad-cell-fence.",
    );
    expect(fenceRollbackRefusal({ target: "stg-cell-fence", version: "9ce382b", runs: "99edfc6", chart: null, helm: REFUSED_LINE, before: [] })).toMatch(/under the afk-cell chart, the chart the live hub names: .* delivered to stg-cell-fence\.$/);
  });

  it("are only for a target that installs a cell's fence", () => {
    const spec = (script: string) => ({ spec: { kind: "helm", script } as HelmTargetSpec });
    expect(isCellFence(spec("deploy/cell/install.sh devsquad"))).toBe(true);
    expect(isCellFence(spec("deploy/hub/install.sh hub"))).toBe(false);
  });
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const world = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-11-01T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg-cell-fence by ops_manager\ndeliver: prd-cell-fence by ops_manager\n```\n" }),
};
const OPS = { sessionId: "sess-ops", job: "ops_manager" };

/**
 * A stand-in for deploy/cell/install.sh in diff mode: what it printed for
 * dc7381fb where the cell's values name no egress hosts, otherwise nothing to
 * change; and the Zot's lost port-forward where the values say so.
 */
const SCRIPT = `#!/bin/sh
V="cells/$1/values.yaml"
if grep -q zot-down "$V"; then echo "no port-forward to the hub's Zot on hub-ctx: it didn't answer in 30 s" >&2; exit 2; fi
grep -q fencedEgress "$V" && exit 0
cat <<'EOF'
${REFUSED_RENDER.split("\n").slice(0, 2).join("\n")}
EOF
cat >&2 <<'EOF'
${REFUSED_RENDER.split("\n").slice(3).join("\n")}
EOF
exit 1
`;

/** A product whose installation repo holds a cell's values before and after the chart required its egress hosts, staging's fence then the cell's in a chain. */
async function installation() {
  const p = await db.createProduct(`fence ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "afk-deploy");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const commit = (values: string, message: string) => {
    mkdirSync(path.join(repo.localPath, "deploy/cell"), { recursive: true });
    mkdirSync(path.join(repo.localPath, "cells/fixture"), { recursive: true });
    writeFileSync(path.join(repo.localPath, "deploy/cell/install.sh"), SCRIPT, { mode: 0o755 });
    writeFileSync(path.join(repo.localPath, "cells/fixture/values.yaml"), values);
    git(repo.localPath, "add", ".");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", message);
    return git(repo.localPath, "rev-parse", "HEAD");
  };
  const old = commit(VALUES_BEFORE, "values before the hosts");
  const now = commit(VALUES_AFTER, "the drill's egress hosts");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "afk-deploy");
  await prepareBare(bare, repo.localPath);
  const land = (values: string, message: string) => {
    const sha = commit(values, message);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/cell/install.sh fixture", context: "fixture", credential: null, health: null };
  for (const t of ["stg-cell-fence", "prd-cell-fence"]) await db.putDeliveryTarget(product.id, t, spec);
  await db.putDeliveryChain(product.id, "cell-fences", { artefact: "cell-fences", steps: [{ target: "stg-cell-fence", gates: [] }, { target: "prd-cell-fence", gates: [] }] }, "afk-deploy", old);
  const ran = async (target: string, version: string) => {
    const d = await db.recordEvaluation({ productId: product.id, target, version, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager" });
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
  };
  for (const t of ["stg-cell-fence", "prd-cell-fence"]) {
    await ran(t, old);
    await ran(t, now);
  }
  return { product, old, now, land };
}

describe("evaluating a cell fence's rollback the live hub's chart won't render (AFK-7419)", () => {
  it("is refused, on the record, with the chart, Helm's line and the way back, and no evaluation stands", async () => {
    const w = await installation();
    await expect(evaluateDelivery(w.product, "prd-cell-fence", w.old, OPS, world)).rejects.toThrow(
      new RegExp(`^prd-cell-fence at ${w.old.slice(0, 7)} is refused \\(delivery .+\\): a rollback of prd-cell-fence to ${w.old.slice(0, 7)}, which it ran before, can't render under afk-cell 0\\.2\\.302`),
    );
    const [d] = await db.listDeliveries(w.product.id, { target: "prd-cell-fence" });
    expect(d.state).toBe("refused");
    expect(d.version).toBe(w.old);
    expect(d.changes).toEqual([]);
    expect(d.changeText).toMatch(/^\(not evaluated: /);
    expect(d.judgement).toContain(REFUSED_LINE);
    expect(d.judgement).toContain(`reverts what prd-cell-fence's newest delivery (${w.now.slice(0, 7)}) changed, keeping the values afk-cell 0.2.302 requires, delivered to stg-cell-fence, then to prd-cell-fence.`);
    expect(d.output).toContain("✗ deploy/cell/install.sh fixture (diff) exited 1");
  });

  it("fails as before where the version is one the target never ran", async () => {
    const w = await installation();
    const fresh = w.land(`${VALUES_BEFORE}# a fresh commit that drops the hosts again\n`, "drop the hosts");
    await expect(evaluateDelivery(w.product, "stg-cell-fence", fresh, OPS, world)).rejects.toThrow(/^evaluating stg-cell-fence at [0-9a-f]{7} failed/);
    expect((await db.listDeliveries(w.product.id, { target: "stg-cell-fence" }))[0].state).toBe("failed");
  });

  it("fails as before where the script died of something a retry can pass", async () => {
    const w = await installation();
    const down = w.land(`${VALUES_AFTER}# zot-down\n`, "a Zot that won't answer");
    // Delivered once, then moved on from: a rollback to it that dies on the Zot is a failure.
    const d = await db.recordEvaluation({ productId: w.product.id, target: "stg-cell-fence", version: down, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager" });
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
    const after = w.land(VALUES_AFTER, "the hosts again");
    const d2 = await db.recordEvaluation({ productId: w.product.id, target: "stg-cell-fence", version: after, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager" });
    await db.updateDelivery(d2.id, { state: "delivered", finishedAt: new Date().toISOString() });
    await expect(evaluateDelivery(w.product, "stg-cell-fence", down, OPS, world)).rejects.toThrow(/failed [^]*no port-forward to the hub's Zot/);
    expect((await db.listDeliveries(w.product.id, { target: "stg-cell-fence" }))[0].state).toBe("failed");
  });
});
