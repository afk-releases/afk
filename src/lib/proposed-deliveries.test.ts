/**
 * Deliveries work waits on are proposed (AFK-1925), on real git: which
 * targets a landing on an installation repo proposes, by the path test
 * AFK-1911 settled, a vercel target's by its app's tree; which proposals are
 * due while a delivery runs; and which evaluations of the ops manager's are
 * due a confirming wake. Split by subject from one file (AFK-9052): the
 * shared world is in proposed-deliveries-testing.ts.
 */

import { BY_PLATFORM } from "./domain/todos";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Delivery } from "./domain/declared-tools";
import type { HelmTargetSpec, TerraformJobTargetSpec, VercelTargetSpec } from "./domain/releases";

const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-proposals-"));
  process.env.AFK_HOME = home;
  return { home };
});

// The subject's git, through `run` in delivery/exec.ts, starts from a small process of the file's own (AFK-6046),
// since a fork of a worker holding PGlite costs several times one from a bare node: 663 of them a run (AFK-9667).
// The fixtures' two `execFileSync` calls stay forks of the worker.
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

// A prepare's keep asks the release's cell, which no case here has: kept at once (AFK-8275).
vi.mock("./cells/release", async (original) => ({ ...(await original<typeof import("./cells/release")>()), keepInCell: async () => "✓ kept", keepPinned: async () => null }));

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/ops")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/chains")) };
const { startRepos, idle, newerDeliveries, world, SPAWN_HEAVY_BOUND, SPAWN_HEAVIEST_BOUND } = await import("./proposed-deliveries-testing");
const { carriedBy, confirmDue, confirmHeld, EVALUATOR_GRACE_MS, heldCallOf, proposalHolds, proposalsDue, proposeAfterLanding, waitersMetBy } = await import("./proposed-deliveries");
const { JOB_SOURCES } = await import("./delivery/job-source");
/** The checkout's own list of what each install script reads at the pin (AFK-11046), as a pin's afk commits it. */
const LIST = readFileSync(path.join(process.cwd(), JOB_SOURCES), "utf8");
const { opsManagerTools } = await import("./tools/ops-manager");
const { evaluateDelivery, evidenceNow } = await import("./delivery/deliver");
const { holds } = await import("./target-holds");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
});

describe("a landing proposes the targets whose files it changed", () => {
  it("proposes a target its own paths changed, and only that one", async () => {
    const w = await world();
    expect((await w.landDeploy({ "terraform/main.tf": "# root, changed" })).proposed).toEqual(["hub-infra"]);
    expect((await w.landDeploy({ "devsquad/values.yaml": "a: 2" })).proposed).toEqual(["fence"]);
    expect((await w.landDeploy({ "README.md": "# nothing a target runs" })).proposed).toEqual([]);
    const proposals = await db.listDeliveryProposals(w.product.id);
    expect(proposals.map((p) => p.target).sort()).toEqual(["fence", "hub-infra"]);
    expect(proposals.every((p) => p.wokenAt === null)).toBe(true);
  });

  it("reads what a landing changed once for all its repo's targets, never once a target (AFK-4701)", async () => {
    const w = await world();
    const log = path.join(sandbox.home, `git-${w.product.slug}.log`);
    const counting = path.join(sandbox.home, `git-${w.product.slug}.sh`);
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${log}'\nexec git "$@"\n`, { mode: 0o755 });
    process.env.AFK_GIT = counting;
    try {
      const before = w.deploy0;
      const { sha, proposed } = await w.landDeploy({ "terraform/main.tf": "# root, changed", "afk.commit": `${await w.land("afk", { "deploy/cell/install.sh": "#!/bin/sh\n# changed" })}\n` });
      expect(proposed).toEqual(["fence", "hub-infra"]);
      const calls = readFileSync(log, "utf8").split("\n");
      expect(calls.filter((c) => c === `diff --name-only ${before} ${sha} --`)).toHaveLength(1);
      expect(calls.filter((c) => c === `show ${sha}:afk.commit`)).toHaveLength(1);
    } finally {
      delete process.env.AFK_GIT;
    }
  });

  it("reads a root's module sources once a landing, however many of its targets ask (AFK-7540)", async () => {
    const w = await world();
    const infra = (await db.getDeliveryTarget(w.product.id, "hub-infra"))!.spec as TerraformJobTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub-infra", { ...infra, directory: "staging/terraform" });
    await w.landDeploy({ "staging/terraform/main.tf": 'module "hub" {\n  source = "../../afk/deploy/terraform/modules"\n}\n' });
    const log = path.join(sandbox.home, `git-${w.product.slug}.log`);
    const counting = path.join(sandbox.home, `git-${w.product.slug}.sh`);
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${log}'\nexec git "$@"\n`, { mode: 0o755 });
    process.env.AFK_GIT = counting;
    try {
      const afk1 = await w.land("afk", { "deploy/terraform/modules/hub.tf": "# hub, changed" });
      const { sha, proposed } = await w.landDeploy({ "afk.commit": `${afk1}\n` });
      expect(proposed).toEqual(["hub-infra", "stg-hub-infra"]);
      const greps = readFileSync(log, "utf8").split("\n").filter((c) => c.startsWith("grep "));
      // Each root's own files at the landing, which both its own-path read and its pin read ask.
      expect(greps.filter((c) => c.endsWith(`${sha} -- :(glob)terraform/*.tf`))).toHaveLength(1);
      expect(greps.filter((c) => c.endsWith(`${sha} -- :(glob)staging/terraform/*.tf`))).toHaveLength(1);
      // The module both roots source, followed at the pin once.
      expect(greps.filter((c) => c.endsWith(`${afk1} -- :(glob)deploy/terraform/modules/**/*.tf`))).toHaveLength(1);
    } finally {
      delete process.env.AFK_GIT;
    }
  });

  it("reads a root's own files and its local modules, and a script's input directories' own files, never what sits below them (AFK-2554)", async () => {
    const w = await world();
    // a374cdd's kind: a person's job/setup.sh under each root, and hub.env, which the hub's scripts read.
    expect((await w.landDeploy({ "terraform/job/setup.sh": "#!/bin/sh", "hub/hub.env": "AFK_X=1" })).proposed).toEqual(["hub"]);
    expect((await w.landDeploy({ "terraform/job/setup.sh": "#!/bin/sh\n# again" })).proposed).toEqual([]);
    // A nested root is its own target's, and a directory below an installation's isn't its input.
    expect((await w.landDeploy({ "terraform/bootstrap/main.tf": "# another root", "hub/notes/readme.md": "# notes" })).proposed).toEqual([]);
    // A local module the root sources is what it delivers, at any depth.
    expect((await w.landDeploy({ "terraform/main.tf": 'module "net" {\n  source = "./modules/net"\n}\n' })).proposed).toEqual(["hub-infra"]);
    expect((await w.landDeploy({ "terraform/modules/net/sub/vpc.tf": "# vpc" })).proposed).toEqual(["hub-infra"]);
    // A fence's bare cell name is read as cells/<name>, as deploy/cell/install.sh reads it.
    expect((await w.landDeploy({ "cells/devsquad/values.yaml": "a: 3" })).proposed).toEqual(["fence"]);
  });

  it("proposes on a pin move only the targets whose pinned code changed, and never the hub's chart on a pin alone", async () => {
    const w = await world();
    const afk1 = await w.land("afk", { "deploy/terraform/modules/hub.tf": "# hub, changed", "deploy/hub/install.sh": "#!/bin/sh\n# changed" });
    expect((await w.landDeploy({ "afk.commit": `${afk1}\n` })).proposed).toEqual(["hub-infra"]);
    const afk2 = await w.land("afk", { "deploy/cell/install.sh": "#!/bin/sh\n# changed" });
    expect((await w.landDeploy({ "afk.commit": `${afk2}\n` })).proposed).toEqual(["fence"]);
    // A hub chart declaring its images (AFK-1912) is read by them, so a pin move that changed its script proposes it.
    const hub = (await db.getDeliveryTarget(w.product.id, "hub"))!;
    await db.putDeliveryTarget(w.product.id, "hub", { ...hub.spec, images: { repo: "afk", from: { hub: "hub/values.yaml#image.tag" } } } as never);
    const afkHub = await w.land("afk", { "deploy/hub/install.sh": "#!/bin/sh\n# changed again" });
    expect((await w.landDeploy({ "afk.commit": `${afkHub}\n` })).proposed).toEqual(["hub"]);
    const afk3 = await w.land("afk", { "src/app.ts": "// app, changed" });
    expect((await w.landDeploy({ "afk.commit": `${afk3}\n` })).proposed).toEqual([]);
  });

  it("proposes a Terraform root on a pin move only for the modules it sources from afk, followed through their own (AFK-6527)", async () => {
    const w = await world();
    const mod = (m: string, body = "# module") => ({ [`deploy/terraform/modules/${m}/main.tf`]: body });
    const sources = (...ms: string[]) => ms.map((m) => `module "${m}" {\n  source = "../${m}"\n}\n`).join("");
    const afk1 = await w.land("afk", {
      ...mod("aks-hub", 'module "pool" {\n  source = "./pool"\n}\n'),
      "deploy/terraform/modules/aks-hub/pool/main.tf": "# pool",
      ...mod("hub-door"),
      ...mod("hub-bootstrap"),
      ...mod("aws-network"),
      ...mod("eks-hub", sources("eks-cluster", "aws-bedrock-endpoint")),
      ...mod("eks-cluster"),
      "deploy/terraform/modules/eks-cluster/node-fence/user-data.sh": "#!/bin/sh",
      ...mod("aws-bedrock-endpoint"),
    });
    // afk-deploy's roots as they stand: the hub's and staging's source aks-hub and hub-door, the AWS rehearsal's hub root aws-network and eks-hub.
    const infra = (await db.getDeliveryTarget(w.product.id, "hub-infra"))!.spec as TerraformJobTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub-infra", { ...infra, directory: "staging/terraform" });
    await db.putDeliveryTarget(w.product.id, "aws-rehearsal-hub-infra", { ...infra, directory: "aws/rehearsal/terraform/hub" });
    const from = (up: string, ...ms: string[]) => ms.map((m) => `module "${m}" {\n  source = "${up}afk/deploy/terraform/modules/${m}"\n}\n`).join("");
    expect(
      (
        await w.landDeploy({
          "afk.commit": `${afk1}\n`,
          "terraform/main.tf": from("../", "aks-hub"),
          "terraform/door.tf": from("../", "hub-door"),
          "terraform/bootstrap/main.tf": from("../../", "hub-bootstrap"),
          "staging/terraform/main.tf": from("../../", "aks-hub", "hub-door"),
          "aws/rehearsal/terraform/hub/main.tf": from("../../../../", "aws-network", "eks-hub"),
        })
      ).proposed,
    ).toEqual(["aws-rehearsal-hub-infra", "hub-infra", "stg-hub-infra"]);
    const pinMove = async (files: Record<string, string>) => (await w.landDeploy({ "afk.commit": `${await w.land("afk", files)}\n` })).proposed;
    // a1894c1's kind: only the bootstrap root sources hub-bootstrap, and no target delivers that root.
    expect(await pinMove(mod("hub-bootstrap", "# changed"))).toEqual([]);
    // 7326a22's kind: a range changing only the AWS modules proposes the AWS root alone.
    expect(await pinMove({ ...mod("aws-network", "# changed"), ...mod("eks-hub", `${sources("eks-cluster", "aws-bedrock-endpoint")}# changed`) })).toEqual(["aws-rehearsal-hub-infra"]);
    // A module a sourced module sources is the root's too, and so is every file beside a module.
    expect(await pinMove({ "deploy/terraform/modules/eks-cluster/node-fence/user-data.sh": "#!/bin/sh\n# changed" })).toEqual(["aws-rehearsal-hub-infra"]);
    expect(await pinMove(mod("aws-bedrock-endpoint", "# changed"))).toEqual(["aws-rehearsal-hub-infra"]);
    expect(await pinMove({ "deploy/terraform/modules/aks-hub/pool/main.tf": "# pool, changed" })).toEqual(["hub-infra", "stg-hub-infra"]);
    expect(await pinMove(mod("hub-door", "# changed"))).toEqual(["hub-infra", "stg-hub-infra"]);
    // A module nothing sources is nobody's.
    expect(await pinMove(mod("unused"))).toEqual([]);
  }, SPAWN_HEAVIEST_BOUND);

  it("proposes the hub's chart for its own files, and on the release train's target leaves a pin move to the train (AFK-4445)", async () => {
    const w = await world();
    expect((await w.landDeploy({ "hub/values.yaml": "b: 2" })).proposed).toEqual(["hub"]);
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    // A values-only landing proposes the train's target like any other's.
    expect((await w.landDeploy({ "hub/values.yaml": "b: 3" })).proposed).toEqual(["hub"]);
    // A release prepare's landing moves the pin and names the release: the prepare evaluates it, so it proposes nothing.
    const afk1 = await w.land("afk", { "deploy/hub/install.sh": "#!/bin/sh\n# changed" });
    expect((await w.landDeploy({ "afk.commit": `${afk1}\n`, "hub/release.json": "{}" })).proposed).toEqual([]);
  });

  it("proposes the cluster-base bundle for its hub.env and the issuers file it names, never for the hub's values or release (AFK-4120)", async () => {
    const w = await world();
    const hub = (await db.getDeliveryTarget(w.product.id, "hub"))!;
    await db.putDeliveryTarget(w.product.id, "hub-bundle", { ...hub.spec, script: "deploy/cluster-base/install.sh hub" } as HelmTargetSpec);
    await db.putDeliveryTarget(w.product.id, "rehearsal-hub", { ...hub.spec, script: "deploy/hub/install.sh rehearsal-hub" } as HelmTargetSpec);
    await db.putDeliveryTarget(w.product.id, "rehearsal-hub-bundle", { ...hub.spec, script: "deploy/cluster-base/install.sh rehearsal-hub" } as HelmTargetSpec);
    for (const dir of ["hub", "rehearsal-hub"]) {
      const bundle = dir === "hub" ? "hub-bundle" : "rehearsal-hub-bundle";
      expect((await w.landDeploy({ [`${dir}/values.yaml`]: "b: 2" })).proposed).toEqual([dir]);
      expect((await w.landDeploy({ [`${dir}/release.json`]: "{}" })).proposed).toEqual([dir]);
      expect((await w.landDeploy({ [`${dir}/hub.env`]: "AFK_X=1" })).proposed).toEqual([bundle, dir].sort());
      // The issuers file hub.env names is the bundle's too, wherever under its directory it sits.
      expect((await w.landDeploy({ [`${dir}/hub.env`]: "AFK_CLUSTER_ISSUERS=certs/issuers.yaml", [`${dir}/certs/issuers.yaml`]: "kind: ClusterIssuer" })).proposed).toEqual([bundle, dir].sort());
      expect((await w.landDeploy({ [`${dir}/certs/issuers.yaml`]: "kind: ClusterIssuer\n# changed" })).proposed).toEqual([bundle]);
      expect((await w.landDeploy({ [`${dir}/certs/other.yaml`]: "kind: Other" })).proposed).toEqual([]);
    }
  }, SPAWN_HEAVY_BOUND);

  it("proposes the cluster-base bundle on a pin move that changes its directory or a file it reads from beside it, and on nothing else at the pin (AFK-4120)", async () => {
    const w = await world();
    const hub = (await db.getDeliveryTarget(w.product.id, "hub"))!;
    await db.putDeliveryTarget(w.product.id, "hub-bundle", { ...hub.spec, script: "deploy/cluster-base/install.sh hub" } as HelmTargetSpec);
    await db.putDeliveryTarget(w.product.id, "rehearsal-hub-bundle", { ...hub.spec, script: "deploy/cluster-base/install.sh rehearsal-hub" } as HelmTargetSpec);
    const both = ["hub-bundle", "rehearsal-hub-bundle"];
    await w.landDeploy({ "afk.commit": `${await w.land("afk", { [JOB_SOURCES]: LIST })}\n` });
    for (const file of ["deploy/cluster-base/install.sh", "deploy/delivery.sh", "deploy/copy/sources.sh", "deploy/copy/sources.json", "deploy/cell/deliverer.yaml", "deploy/terraform/throwaway/providers.json"]) {
      const afk = await w.land("afk", { [file]: `# ${file}, changed` });
      // deploy/cell is the fence's own directory at the pin, and the fence sources deploy/delivery.sh (AFK-11046).
      expect((await w.landDeploy({ "afk.commit": `${afk}\n` })).proposed).toEqual(file.startsWith("deploy/cell/") || file === "deploy/delivery.sh" ? ["fence", ...both] : both);
    }
    const other = await w.land("afk", { "deploy/cell/install.sh": "#!/bin/sh\n# changed" });
    expect((await w.landDeploy({ "afk.commit": `${other}\n` })).proposed).toEqual(["fence"]);
  }, SPAWN_HEAVY_BOUND);

  it("knows every file deploy/cluster-base/install.sh reads of its installation's directory (AFK-4120)", () => {
    const install = readFileSync(path.join(process.cwd(), "deploy/cluster-base/install.sh"), "utf8");
    // Of the installation's directory it reads hub.env and the issuers file hub.env names, and nothing else.
    expect([...new Set([...install.matchAll(/\$INST\/([^"\s]+)/g)].map((m) => m[1]))].sort()).toEqual(["$ISSUERS", "hub.env"]);
  });

  it("proposes the fence on a pin move that changes only a file outside deploy/cell its install reads, as the list at the newer pin names it (AFK-11046)", async () => {
    const w = await world();
    await w.landDeploy({ "afk.commit": `${await w.land("afk", { [JOB_SOURCES]: LIST })}\n` });
    const pinMove = async (files: Record<string, string>) => (await w.landDeploy({ "afk.commit": `${await w.land("afk", files)}\n` })).proposed;
    expect(await pinMove({ "deploy/delivery.sh": "# delivery, changed" })).toEqual(["fence"]);
    expect(await pinMove({ "cell-agent/release-verify.mts": "// release key check, changed" })).toEqual(["fence"]);
    expect(await pinMove({ "deploy/hub/zot_grow.py": "# zot_grow, changed" })).toEqual(["fence"]);
    // The rest of deploy/hub is the hub's alone, whose chart a pin move leaves to the train.
    expect(await pinMove({ "deploy/hub/install.sh": "#!/bin/sh\n# changed" })).toEqual([]);
  }, SPAWN_HEAVY_BOUND);

  it("reads the fence's own directory alone at a newer pin with no list, or none for its script, and proposes nothing from a list it can't parse (AFK-11046)", async () => {
    const w = await world();
    const pinMove = async (files: Record<string, string>) => (await w.landDeploy({ "afk.commit": `${await w.land("afk", files)}\n` })).proposed;
    // The world's afk has no list.
    expect(await pinMove({ "deploy/delivery.sh": "# delivery, changed" })).toEqual([]);
    expect(await pinMove({ "deploy/cell/install.sh": "#!/bin/sh\n# changed" })).toEqual(["fence"]);
    const { "deploy/cell/install.sh": _cell, ...noCell } = JSON.parse(LIST) as Record<string, string[]>;
    expect(await pinMove({ [JOB_SOURCES]: JSON.stringify(noCell), "deploy/delivery.sh": "# delivery, changed again" })).toEqual([]);
    expect(await pinMove({ "deploy/cell/install.sh": "#!/bin/sh\n# changed again" })).toEqual(["fence"]);
    // A broken list reads as a failure, never as the directory's "no change".
    const from = (await w.landDeploy({ "README.md": "# before" })).sha;
    const afk = await w.land("afk", { [JOB_SOURCES]: "{ not json", "deploy/cell/install.sh": "#!/bin/sh\n# changed once more" });
    const to = (await w.land("deploy", { "afk.commit": `${afk}\n` }));
    const logged: string[] = [];
    expect(await proposeAfterLanding(w.product, { name: "deploy" }, { from, to }, (m) => logged.push(m))).toEqual([]);
    expect(logged.filter((m) => m.includes(`${w.product.slug}/fence delivers failed`) && m.includes(`${JOB_SOURCES} isn't JSON`))).toHaveLength(1);
  }, SPAWN_HEAVY_BOUND);

  it("reads the list at the newer pin once a landing, however many helm targets ask (AFK-11046)", async () => {
    const w = await world();
    const log = path.join(sandbox.home, `git-${w.product.slug}.log`);
    const counting = path.join(sandbox.home, `git-${w.product.slug}.sh`);
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${log}'\nexec git "$@"\n`, { mode: 0o755 });
    process.env.AFK_GIT = counting;
    try {
      const afk = await w.land("afk", { [JOB_SOURCES]: LIST, "deploy/delivery.sh": "# delivery, changed" });
      expect((await w.landDeploy({ "afk.commit": `${afk}\n` })).proposed).toEqual(["fence"]);
      const calls = readFileSync(log, "utf8").split("\n");
      expect(calls.filter((c) => c === `show ${afk}:${JOB_SOURCES}`)).toHaveLength(1);
    } finally {
      delete process.env.AFK_GIT;
    }
  });

  it("keeps one proposal per target, its newest landing, re-armed after a wake", async () => {
    const w = await world();
    await w.landDeploy({ "terraform/main.tf": "# one" });
    await db.markProposalWoken(w.product.id, "hub-infra", (await db.listDeliveryProposals(w.product.id))[0].commit);
    expect(await proposalsDue(w.product)).toEqual([]);
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# two" });
    expect(await proposalsDue(w.product)).toMatchObject([{ target: "hub-infra", commit: sha, wokenAt: null }]);
  });

  it("holds a proposal while a delivery to its target runs", async () => {
    const w = await world();
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const d = await w.evaluated("hub-infra", w.deploy0, { job: "do" });
    await db.updateDelivery(d.id, { state: "running" });
    expect(await proposalsDue(w.product)).toEqual([]);
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await proposalsDue(w.product)).toMatchObject([{ target: "hub-infra", commit: sha }]);
  });

  it("holds a proposal a session still on it evaluated at its commit, and wakes once nothing carries it (AFK-2308)", async () => {
    const w = await world();
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const on = new Set(["s-ops"]);
    const stillOn = async (id: string) => on.has(id);
    const d = await w.evaluated("hub-infra", sha, { job: "do" });
    expect(await proposalsDue(w.product, stillOn)).toEqual([]);
    expect((await carriedBy(w.product, (await db.listDeliveryProposals(w.product.id))[0], stillOn))?.id).toBe(d.id);
    on.delete("s-ops");
    expect(await proposalsDue(w.product, stillOn)).toMatchObject([{ target: "hub-infra", commit: sha, wokenAt: null }]);
  });

  it("is carried by the ops manager's own evaluation and by a delivery at a later commit, never by a failed one or an earlier commit", async () => {
    const w = await world();
    const gone = async () => false;
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const early = await w.evaluated("hub-infra", w.deploy0, { job: "do" });
    await db.updateDelivery(early.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await proposalsDue(w.product, gone)).toHaveLength(1);
    const failed = await w.evaluated("hub-infra", sha, { job: "do" });
    await db.updateDelivery(failed.id, { state: "failed", finishedAt: new Date().toISOString() });
    expect(await proposalsDue(w.product, gone)).toHaveLength(1);
    const later = await w.land("deploy", { "README.md": "# later" });
    await w.evaluated("hub-infra", later, { job: "ops_manager" });
    expect(await proposalsDue(w.product, gone)).toEqual([]);
  });

  it("is carried by a delivery since its landing however many newer ones to its target came after it (AFK-8983)", async () => {
    const w = await world();
    const gone = async () => false;
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const d = await w.evaluated("hub-infra", sha, { job: "do" });
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
    // More failed and refused deliveries to the target after it than the newest 50 the gate once read.
    await newerDeliveries(w.product.id, "hub-infra", "failed", 30, Date.parse(d.createdAt) + 1_000);
    await newerDeliveries(w.product.id, "hub-infra", "refused", 21, Date.parse(d.createdAt) + 60_000);
    expect(await db.listDeliveries(w.product.id, { target: "hub-infra", limit: 50 })).not.toContainEqual(expect.objectContaining({ id: d.id }));
    expect((await carriedBy(w.product, (await db.listDeliveryProposals(w.product.id))[0], gone))?.id).toBe(d.id);
    expect(await proposalsDue(w.product, gone)).toEqual([]);
  });
});

describe("on a hub, the release train's target is woken for its own repo's commits a todo waits on (AFK-4445)", () => {
  const gone = async () => false;

  it("leaves a values-only proposal unwoken until a todo waits on a delivery its commit meets, then wakes it", async () => {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const { sha, proposed } = await w.landDeploy({ "hub/values.yaml": "b: 2" });
    expect(proposed).toEqual(["hub"]);
    // The Do lands before it parks, so nobody waits yet: the values ride the next release.
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    // A wait on a commit of afk is the prepare wake's, never this one's.
    await w.waiting("waits on afk", "hub", "afk", w.afk0);
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    // A wait on a later commit of afk-deploy isn't met by it.
    const later = await w.land("deploy", { "README.md": "# later" });
    const notYet = await w.waiting("waits on a later commit", "hub", "deploy", later);
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    await db.setTodoState(BY_PLATFORM, notYet.id, "closed", "wont_do");
    await w.waiting("waits on the values", "hub", "deploy", sha);
    expect(await proposalsDue(w.product, gone)).toMatchObject([{ target: "hub", commit: sha, wokenAt: null }]);
  });

  it("is carried by a release prepare's own evaluation, so the prepare's landing wakes nobody extra", async () => {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const { sha } = await w.landDeploy({ "hub/values.yaml": "b: 2" });
    await w.waiting("waits on the values", "hub", "deploy", sha);
    expect(await proposalsDue(w.product, gone)).toHaveLength(1);
    // The prepare lands the release on top, proposing nothing, and evaluates the hub at its own commit.
    const afk1 = await w.land("afk", { "src/app.ts": "// app, changed" });
    const prepare = await w.landDeploy({ "afk.commit": `${afk1}\n`, "hub/release.json": '{"sha":"x"}' });
    expect(prepare.proposed).toEqual([]);
    const d = await w.evaluated("hub", prepare.sha, { job: "ops_manager" });
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    expect((await carriedBy(w.product, (await db.listDeliveryProposals(w.product.id)).find((p) => p.target === "hub")!, gone))?.id).toBe(d.id);
  });
});

describe("a proposal waits while an evaluation of its target waits on the user's card (AFK-2476)", () => {
  /** A stored card putting `d` to the user, as `confirmDelivery` draws it, from `d`'s session. */
  const card = (productId: string, d: Delivery, changeSet = d.changeText) =>
    db.deferQuestion({
      productId,
      todoId: null,
      sessionId: d.sessionId!,
      question: `Deliver ${d.version.slice(0, 7)} to ${d.target}`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet, what: "a change" } },
    });

  it("holds a proposal while a Do's earlier-commit evaluation, made after the landing, has its card stored or accepted, and wakes once that delivery ends", async () => {
    const w = await world();
    const on = new Set(["s-ops"]);
    const stillOn = async (id: string) => on.has(id);
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    // The Do evaluates at the commit before the landing's, and stores its card.
    const d = await w.evaluated("hub-infra", w.deploy0, { job: "do" });
    // A card for the same version with another change set is not this evaluation's.
    await card(w.product.id, d, "~ something else");
    expect(await proposalsDue(w.product, stillOn)).toMatchObject([{ target: "hub-infra", commit: sha }]);
    const q = await card(w.product.id, d);
    expect(await proposalsDue(w.product, stillOn)).toEqual([]);
    expect((await carriedBy(w.product, (await db.listDeliveryProposals(w.product.id))[0], stillOn))?.id).toBe(d.id);
    // Accepted and not yet spent by the confirming call, it still holds.
    await db.answerDeferredQuestion(q.id, ["Accept"], null);
    expect(await proposalsDue(w.product, stillOn)).toEqual([]);
    // Claimed by the confirming call in flight (AFK-2452), it still holds; put back, it holds as accepted.
    expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
    expect(await proposalsDue(w.product, stillOn)).toEqual([]);
    expect(await db.releaseDeferredClaim(q.id, "holder")).toBe(true);
    expect(await proposalsDue(w.product, stillOn)).toEqual([]);
    // Spent by a call whose write went through, it holds nothing more.
    expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
    await db.spendDeferredClaim(q.id, "holder", async () => null);
    expect(await proposalsDue(w.product, stillOn)).toMatchObject([{ target: "hub-infra", commit: sha }]);
    // Its delivery ends: nothing carries the proposal, and it is due again.
    await db.updateDelivery(d.id, { state: "declined", finishedAt: new Date().toISOString() });
    expect(await proposalsDue(w.product, stillOn)).toMatchObject([{ target: "hub-infra", commit: sha, wokenAt: null }]);
  });

  it("holds for the ops manager's own carded evaluation made before the landing, and not once its card is declined", async () => {
    const w = await world();
    const gone = async () => false;
    const d = await w.evaluated("hub-infra", w.deploy0, { job: "ops_manager" });
    const q = await card(w.product.id, d);
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    await db.answerDeferredQuestion(q.id, ["Decline"], null);
    expect(await proposalsDue(w.product, gone)).toMatchObject([{ target: "hub-infra", commit: sha }]);
  });

  it("leaves a proposal due where the earlier-commit evaluation has no card and its session is gone, or its card stands but its Do has left", async () => {
    const w = await world();
    const on = new Set(["s-ops"]);
    const stillOn = async (id: string) => on.has(id);
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const d = await w.evaluated("hub-infra", w.deploy0, { job: "do" });
    on.delete("s-ops");
    expect(await proposalsDue(w.product, stillOn)).toMatchObject([{ target: "hub-infra", commit: sha }]);
    await card(w.product.id, d);
    expect(await proposalsDue(w.product, stillOn)).toMatchObject([{ target: "hub-infra", commit: sha }]);
  });
});

describe("an evaluation voids another's standing card only where its holds allow (AFK-2554)", () => {
  const card = (productId: string, d: Delivery) =>
    db.deferQuestion({
      productId,
      todoId: null,
      sessionId: d.sessionId!,
      question: `Deliver ${d.version.slice(0, 7)} to ${d.target}`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet: d.changeText, what: "a change" } },
    });
  const policy = {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-23T00:00:00.000Z" }) as never,
    getDoc: async () => ({ content: "```ops-schedule\ndeliver: hub-infra by do, ops_manager\n```\n" }),
  };

  it("refuses a session's evaluation over the ops manager's carded one, which stays evaluated, and lets the ops manager's next wake supersede its own", async () => {
    const w = await world();
    const mine = await w.evaluated("hub-infra", w.deploy0, { job: "ops_manager" });
    await card(w.product.id, mine);
    await expect(evaluateDelivery(w.product, "hub-infra", "main", { sessionId: "s-do", job: "do" }, policy)).rejects.toThrow(/hub-infra is held, so nothing is evaluated: .*waits on the user's card/);
    expect((await db.getDelivery(mine.id))!.state).toBe("evaluated");
    // The ops manager again, in a later wake: past the gate (the adapter then fails here, with no cluster), and its own card's evaluation is superseded.
    await expect(evaluateDelivery(w.product, "hub-infra", "main", { sessionId: "s-ops-2", job: "ops_manager" }, policy)).rejects.toThrow(/evaluating hub-infra/);
    expect((await db.getDelivery(mine.id))!.state).toBe("superseded");
  });
});

describe("a proposal waits where the Ops policy leaves the ops manager out (AFK-4854)", () => {
  /** An accepted policy whose block is `lines`, as the ops wakes read it. */
  const policy = (lines: string, acceptedAt: string | null = "2026-11-01T00:00:00.000Z") => ({
    opsPolicyFor: async () => ({ id: "policy", acceptedAt }) as never,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${lines}\n\`\`\`\n` }),
  });
  const due = (w: Awaited<ReturnType<typeof world>>, ops: ReturnType<typeof policy>) => proposalsDue(w.product, undefined, { now: Date.now(), ops });

  it("holds a proposal whose line names only other jobs while nobody waits, and read_proposals quotes the line", async () => {
    const w = await world();
    const { sha } = await w.landDeploy({ "devsquad/values.yaml": "a: 2" });
    const doOnly = policy("deliver: fence by do\ndeliver: hub-infra by do, ops_manager");
    expect(await due(w, doOnly)).toEqual([]);
    const read = opsManagerTools(w.product.id, "s-ops", { ...(await import("./ops-wakes")).platformOpsWorld, ...doOnly }).find((x) => x.name === "read_proposals")!;
    const { proposals } = JSON.parse((await read.run({} as never)) as string);
    expect(proposals).toMatchObject([{ target: "fence", commit: sha, wokenAt: null, held: [{ why: "policy", until: null }], waiting: [] }]);
    expect(proposals[0].held[0].says).toContain("`deliver: fence by do`");
    // A todo waiting on a delivery its commit meets wakes the ops manager, to tell that todo's session who may deliver.
    await w.waiting("Prove the fence", "fence", "deploy", sha);
    expect(await due(w, doOnly)).toMatchObject([{ target: "fence", commit: sha }]);
  });

  it("wakes for a target the line names the ops manager on, the policy names no line for, or under a policy not accepted", async () => {
    const w = await world();
    const { sha } = await w.landDeploy({ "devsquad/values.yaml": "a: 2" });
    expect(await due(w, policy("deliver: fence by do, ops_manager"))).toMatchObject([{ target: "fence", commit: sha }]);
    expect(await due(w, policy("deliver: hub-infra by do"))).toMatchObject([{ target: "fence", commit: sha }]);
    expect(await due(w, policy("deliver: fence by do", null))).toMatchObject([{ target: "fence", commit: sha }]);
    // Read on each tick, never marked: the amendment that names the ops manager makes the held proposal due on the next.
    expect(await due(w, policy("deliver: fence by do"))).toEqual([]);
    expect(await due(w, policy("deliver: fence by do, ops_manager"))).toMatchObject([{ target: "fence", commit: sha, wokenAt: null }]);
  });
});

describe("a proposal waits while its landing's Do may still evaluate it (AFK-2449)", () => {
  const MIN = 60_000;
  /** A landing of `deploy` by session `s-do` on `ref`'s todo, in `state`, landed at `sha` where it landed. */
  const landing = async (productId: string, ref: string, state: "queued" | "running" | "landed", sha: string | null = null) => {
    const l = await db.createLanding({ productId, repoName: "deploy", sessionId: "s-do", ref, branch: "fix", headSha: sha ?? "0".repeat(40) });
    if (state !== "queued") await db.updateLanding(l.id, { state, landedSha: sha });
    return l;
  };

  it("holds a proposal while a landing on its target's repo is queued or running, and wakes once it ends", async () => {
    const w = await world();
    const gone = async () => false;
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const next = await landing(w.product.id, "T-1", "queued");
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    // read_proposals says so, where it once read a held proposal as due (AFK-2554).
    expect(await proposalHolds(w.product, (await db.listDeliveryProposals(w.product.id))[0])).toMatchObject([{ why: "landing", by: { ref: "T-1" } }]);
    await db.updateLanding(next.id, { state: "running" });
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    await db.updateLanding(next.id, { state: "failed" });
    expect(await proposalsDue(w.product, gone)).toMatchObject([{ target: "hub-infra", commit: sha }]);
  });

  it("holds a proposal for 30 minutes after its landing while the session that landed it is still on its todo", async () => {
    const w = await world();
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const t = await db.createTodo(w.product.id, "a change to hub-infra", { creator: "agent" });
    await landing(w.product.id, t.ref, "landed", sha);
    const landedAt = Date.parse((await db.listDeliveryProposals(w.product.id))[0].landedAt);
    const on = new Set(["s-do"]);
    const stillOn = async (id: string) => on.has(id);
    expect(await proposalsDue(w.product, stillOn, { now: landedAt + 29 * MIN })).toEqual([]);
    // Past 30 minutes the Do is no longer waited for, though still on its todo.
    expect(await proposalsDue(w.product, stillOn, { now: landedAt + 31 * MIN })).toMatchObject([{ target: "hub-infra", commit: sha }]);
    // Within them, once it has left its todo.
    on.delete("s-do");
    expect(await proposalsDue(w.product, stillOn, { now: landedAt + MIN })).toMatchObject([{ target: "hub-infra", commit: sha }]);
  });

  it("holds nothing for a Do whose todo already waits on a delivery of the target", async () => {
    const w = await world();
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed" });
    const t = await w.waiting("a change someone else delivers", "hub-infra", "deploy", sha);
    await landing(w.product.id, t.ref, "landed", sha);
    const landedAt = Date.parse((await db.listDeliveryProposals(w.product.id))[0].landedAt);
    expect(await proposalsDue(w.product, async () => true, { now: landedAt + MIN })).toMatchObject([{ target: "hub-infra", commit: sha }]);
  });
});

describe("the ops manager is woken to confirm only once its evaluation's evidence is met", () => {
  const unmet = new Set<string>();
  const evidence = async (_p: unknown, d: Delivery) => (unmet.has(d.id) ? "range review: not yet" : null);
  const never = async () => false;

  it("waits on unmet evidence, and finds it once met", async () => {
    const w = await world();
    const d = await w.evaluated("fence", w.deploy0);
    unmet.add(d.id);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    unmet.delete(d.id);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: async (id) => id === d.id })).toEqual([]);
  });

  it("finds afk's promotion only once afk held it for a person, so the role's one call puts its Delivery (AFK-9440)", async () => {
    const w = await world();
    const mine = await w.evaluated("fence", w.deploy0, { job: "afk_promotion" });
    // afk confirms its own: nothing wakes the role for it.
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    await db.updateDelivery(mine.id, { judgement: "afk's promotion waits on a person: NetworkPolicy/x in fence: a NetworkPolicy, which carries the fence" });
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([mine.id]);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: async (id) => id === mine.id })).toEqual([]);
  });

  it("finds an evaluation however many newer deliveries of other targets and states came after it (AFK-8983)", async () => {
    const w = await world();
    const d = await w.evaluated("fence", w.deploy0);
    // More failed deliveries to another target after it than the newest 100 the gate once read.
    await newerDeliveries(w.product.id, "hub", "failed", 101, Date.parse(d.createdAt) + 1_000);
    expect(await db.listDeliveries(w.product.id, { limit: 100 })).not.toContainEqual(expect.objectContaining({ id: d.id }));
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
  });

  it("passes over an evaluation already on the user's card, whichever session of the role stored it, until the card is gone (AFK-2784)", async () => {
    const w = await world();
    const d = await w.evaluated("fence", w.deploy0);
    const card = (sessionId: string) =>
      db.deferQuestion({
        productId: w.product.id,
        todoId: null,
        sessionId,
        question: `Deliver ${d.version.slice(0, 7)} to fence`,
        options: [{ label: "Accept" }, { label: "Decline" }],
        card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: "fence", version: d.version, changeSet: d.changeText, what: "a change" } },
      });
    // Stored by the session that evaluated it, unanswered: no Delivery ready.
    const own = await card("s-ops");
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    // The Promote wake reads the same card (AFK-4844).
    expect(await confirmHeld(w.product, d.id, idle)).toBe(true);
    // Accepted and unspent, its Accept is told to a session of the role, which makes the identical call.
    await db.answerDeferredQuestion(own.id, ["Accept"], null);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    // Spent by its identical call, it holds nothing more.
    expect(await db.claimDeferredCard(own.id, "holder")).toBe(true);
    await db.spendDeferredClaim(own.id, "holder", async () => null);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    // Stored by a later session of the role, as a re-card is.
    const later = await db.createSession("product", w.product.id, "Delivery ready", "ops_manager");
    const theirs = await card(later.id);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    await db.withdrawDeferredQuestion(theirs.id, "taken back");
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
  });

  it("passes over an evaluation whose confirming call is under way, whoever made it, and finds it once the call has ended with it still evaluated (AFK-4844)", async () => {
    const w = await world();
    const d = await w.evaluated("fence", w.deploy0);
    const calls = new Set([d.id]);
    const underWay = (id: string) => calls.has(id);
    expect(await confirmDue(w.product, { underWay, evidenceNow: evidence, woken: never })).toEqual([]);
    expect(await confirmHeld(w.product, d.id, underWay)).toBe(true);
    // The call threw, say: nothing delivered, no card stored, so it is due at the next tick.
    calls.delete(d.id);
    expect((await confirmDue(w.product, { underWay, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    expect(await confirmHeld(w.product, d.id, underWay)).toBe(false);
  });

  it("passes over an evaluation a role's unanswered question names, until it is answered, and never for a question naming another delivery (AFK-4844)", async () => {
    const w = await world();
    const older = await w.evaluated("fence", w.deploy0);
    const d = await w.evaluated("fence", w.deploy0);
    const ask = (sessionId: string, question: string) =>
      db.deferQuestion({ productId: w.product.id, todoId: null, sessionId, question, options: [{ label: "Deliver it" }, { label: "Hold it" }] });
    // A question about an older evaluation of the target holds nothing.
    await ask("s-ops", `Its change set adds a door route. Deliver fence delivery ${older.id.slice(0, 8)}?`);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    // Put to the user in the role's own words, by a later session of the role, naming it by its first 8 characters.
    const later = await db.createSession("product", w.product.id, "Delivery ready", "ops_manager");
    const q = await ask(later.id, `Its change set adds a door route. Deliver fence delivery ${d.id.slice(0, 8)}?`);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    expect(await confirmHeld(w.product, d.id, idle)).toBe(true);
    expect((await holds(w.product, "fence")).find((h) => h.why === "card")?.says).toContain(`waits on the answer to a question naming it (${q.id})`);
    // Answered, it goes to the session that asked, which makes the call; until then the wake is due again only if nothing else holds it.
    await db.answerDeferredQuestion(q.id, ["Deliver it"], null);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    expect(await confirmHeld(w.product, d.id, idle)).toBe(false);
    // Named whole, it holds too.
    await ask("s-ops", `Deliver ${d.id}?`);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
  });

  describe("a question the role has out about an evaluation holds both wakes until it is answered (AFK-7555)", () => {
    /** The questions on screen or out with a role in the role's live sessions, scripted as the leader's live map gives them. */
    const live = (productId: string) => {
      const out: { question: string; header: string | null }[] = [];
      const asking = (p: string, jobs: string[]) => (p === productId && jobs.includes("ops_manager") ? out : []);
      return { out, asking };
    };

    it("passes over an evaluation a live session of the role has a question on screen or out with a role about, and never for one naming another delivery", async () => {
      const w = await world();
      const older = await w.evaluated("fence", w.deploy0);
      const d = await w.evaluated("fence", w.deploy0);
      const { out, asking } = live(w.product.id);
      out.push({ question: `Its change set adds a door route. Deliver fence delivery ${older.id.slice(0, 8)}?`, header: null });
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, { asking })).map((x) => x.id)).toEqual([d.id]);
      // Put to the Security lead by the asker, naming it by its first 8 characters in the header (AFK-7437's case).
      out.push({ question: "Its change set adds a door route. Deliver it?", header: `stg ${d.id.slice(0, 8)}` });
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, { asking })).toEqual([]);
      expect(await confirmHeld(w.product, d.id, idle, { asking })).toBe(true);
      // The gate reads none of it: another asker is held only as before.
      expect((await holds(w.product, "fence")).some((h) => h.why === "card")).toBe(false);
      // Answered, it leaves the grill: due at the next tick with the evaluator idle.
      out.pop();
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, { asking })).map((x) => x.id)).toEqual([d.id]);
      expect(await confirmHeld(w.product, d.id, idle, { asking })).toBe(false);
    });

    it("passes over an evaluation a session of the role holds a question about for another role, until it is answered or withdrawn", async () => {
      const w = await world();
      const d = await w.evaluated("fence", w.deploy0);
      // Asked through afk-tool by a later session of the role, so held for the Security lead and its call already returned (AFK-7627).
      const later = await db.createSession("product", w.product.id, "Delivery ready", "ops_manager");
      const ask = () =>
        db.holdQuestion({ productId: w.product.id, todoId: null, sessionId: later.id, question: `Deliver fence delivery ${d.id.slice(0, 8)}?`, options: [{ label: "Yes" }, { label: "No" }], heldFor: "security_lead" });
      const q = await ask();
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
      expect(await confirmHeld(w.product, d.id, idle)).toBe(true);
      expect((await holds(w.product, "fence")).some((h) => h.why === "card")).toBe(false);
      await db.answerDeferredQuestion(q.id, ["Yes"], null);
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
      expect(await confirmHeld(w.product, d.id, idle)).toBe(false);
      const again = await ask();
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
      await db.withdrawDeferredQuestion(again.id, "taken back");
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
      // A held question naming another delivery holds nothing.
      await db.holdQuestion({ productId: w.product.id, todoId: null, sessionId: later.id, question: `Deliver ${"f".repeat(8)}?`, options: [{ label: "Yes" }, { label: "No" }], heldFor: "security_lead" });
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    });

    it("spends none of a mid-turn evaluator's grace while the question is out, and starts it at the first tick after the answer", async () => {
      const w = await world();
      const d = await w.evaluated("fence", w.deploy0);
      const { out, asking } = live(w.product.id);
      const midTurn = (id: string) => id === "s-ops";
      const at = (ms: number) => ({ asking, midTurn, now: Date.now() + ms });
      // Its grace began before the question went out.
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, at(0))).toEqual([]);
      out.push({ question: `Deliver ${d.id}?`, header: null });
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, at(EVALUATOR_GRACE_MS + 60_000))).toEqual([]);
      expect(await confirmHeld(w.product, d.id, idle, at(EVALUATOR_GRACE_MS + 120_000))).toBe(true);
      // Answered past the grace counted from the first tick: the evaluator, still mid-turn, makes its call, so the count starts again.
      out.pop();
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, at(EVALUATOR_GRACE_MS + 180_000))).toEqual([]);
      expect(await confirmHeld(w.product, d.id, idle, at(2 * EVALUATOR_GRACE_MS))).toBe(true);
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never }, at(2 * EVALUATOR_GRACE_MS + 180_000))).map((x) => x.id)).toEqual([d.id]);
    });
  });

  describe("a confirming call held on lines a wait lifts wakes the role once more for each such call (AFK-8400)", () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const deliveryCard = (productId: string, d: Delivery, sessionId = d.sessionId!) =>
      db.deferQuestion({
        productId,
        todoId: null,
        sessionId,
        header: "Deliver fence",
        question: `Deliver ${d.version.slice(0, 7)} to ${d.target}`,
        options: [{ label: "Accept" }, { label: "Decline" }],
        card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet: d.changeText, what: "a change" } },
      });

    it("is due again after a wake spent before the held call, once, and again after the next held call (case 2)", async () => {
      const w = await world();
      const d = await w.evaluated("fence", w.deploy0);
      const woken = (id: string, since: string | null) => db.opsWokenFor(w.product.id, "confirm", id, since);
      // Woken with the evidence met; before its call, a wider evaluation's review shadowed the passed one, and the call came back held.
      await db.recordOpsWake(w.product.id, "confirm", d.id, at(-60_000));
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken })).toEqual([]);
      await db.markDeliveryHeld(d.id, at(-30_000));
      expect(await heldCallOf(w.product, d.id)).toEqual({ at: (await db.getDelivery(d.id))!.heldAt, item: null });
      // Its lines still waiting: nothing yet.
      unmet.add(d.id);
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken })).toEqual([]);
      unmet.delete(d.id);
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken })).map((x) => x.id)).toEqual([d.id]);
      // Not while its identical call is under way.
      expect(await confirmDue(w.product, { underWay: (id) => id === d.id, evidenceNow: evidence, woken })).toEqual([]);
      // Once that wake has gone, nothing more until another call comes back held.
      await db.recordOpsWake(w.product.id, "confirm", d.id, at(-10_000));
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken })).toEqual([]);
      await db.markDeliveryHeld(d.id, at(-5_000));
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken })).map((x) => x.id)).toEqual([d.id]);
      // A delivery no longer evaluated takes no stamp and is read as never held.
      await db.updateDelivery(d.id, { state: "refused", finishedAt: at(0) });
      expect((await db.markDeliveryHeld(d.id, at(1_000)))!.heldAt).toBe((await db.getDelivery(d.id))!.heldAt);
      expect(await heldCallOf(w.product, d.id)).toBeNull();
    });

    it("passes its own accepted Delivery whose Accept the held call tried, naming it, and holds everything else as before (case 1)", async () => {
      const w = await world();
      const d = await w.evaluated("hub", w.deploy0);
      const mate = await w.evaluated("fence", w.deploy0);
      const q = await deliveryCard(w.product.id, d);
      await db.answerDeferredQuestion(q.id, ["Accept"], null);
      // Accepted and untried: its Accept has a hearer, so no wake (AFK-2784).
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
      expect(await confirmHeld(w.product, d.id, idle)).toBe(true);
      // The identical call that Accept brought came back held on a range review reading.
      await db.markDeliveryHeld(d.id, at(1_000));
      expect(await heldCallOf(w.product, d.id)).toMatchObject({ item: { id: q.id, header: "Deliver fence" } });
      expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
      expect(await confirmHeld(w.product, d.id, idle)).toBe(false);
      // The card hold stands for everyone else: the mate in its cluster, and the gate's reading of the target.
      expect(await confirmHeld(w.product, mate.id, idle)).toBe(true);
      expect((await holds(w.product, "fence")).find((h) => h.why === "card")).toMatchObject({ id: d.id, accepted: true });
      expect((await holds(w.product, "hub")).find((h) => h.why === "card")).toMatchObject({ id: d.id, accepted: true });
      // Spent by the identical call, it holds nothing more.
      expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
      await db.spendDeferredClaim(q.id, "holder", async () => null);
      expect(await heldCallOf(w.product, d.id)).toMatchObject({ item: null });
    });

    it("leaves an Accept given after the held call to the session its answer reaches", async () => {
      const w = await world();
      const d = await w.evaluated("fence", w.deploy0);
      await db.markDeliveryHeld(d.id, at(-60_000));
      const q = await deliveryCard(w.product.id, d);
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
      await db.answerDeferredQuestion(q.id, ["Accept"], null);
      expect(await heldCallOf(w.product, d.id)).toMatchObject({ item: null });
      expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
      expect(await confirmHeld(w.product, d.id, idle)).toBe(true);
    });
  });

  it("reads only the ops manager's evaluations", async () => {
    const w = await world();
    await w.evaluated("fence", w.deploy0, { job: "do" });
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
  });

  it("confirms an empty change set only where an open delivery wait needs its version", async () => {
    const w = await world();
    const d = await w.evaluated("hub-infra", w.deploy0, { empty: true });
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    const t = await w.waiting("Check the hub's root", "hub-infra", "deploy", w.deploy0);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([d.id]);
    expect((await waitersMetBy(w.product, (await db.getDeliveryTarget(w.product.id, "hub-infra"))!, w.deploy0)).map((x) => x.ref)).toEqual([t.ref]);
  });

  it("holds while a delivery to the target runs", async () => {
    const w = await world();
    const d = await w.evaluated("fence", w.deploy0);
    const other = await db.recordEvaluation({ productId: w.product.id, target: "fence", version: w.deploy0, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
    // A newer evaluation supersedes the earlier one, whoever made it (AFK-636): the proposal's is then gone.
    expect((await db.getDelivery(d.id))!.state).toBe("superseded");
    await db.updateDelivery(other.id, { state: "running" });
    const mine = await w.evaluated("hub-infra", w.deploy0);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([mine.id]);
  });
});

describe("a cluster's targets are held together (AFK-2419)", () => {
  // `hub` and `fence` install into one context, colima; hub-infra's root names no cluster, so it keeps a scope of its own.
  const evidence = async () => null;
  const never = async () => false;
  const gone = async () => false;
  /** A stored card putting `d` to the user from the ops manager's session, as `confirmDelivery` draws it. */
  const card = (productId: string, d: Delivery) =>
    db.deferQuestion({
      productId,
      todoId: null,
      sessionId: d.sessionId!,
      question: `Deliver ${d.version.slice(0, 7)} to ${d.target}`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet: d.changeText, what: "a change" } },
    });

  it("wakes the ops manager to confirm the second target only once a delivery to the first has ended, its evidence met all along", async () => {
    const w = await world();
    const first = await w.evaluated("hub", w.deploy0, { job: "do" });
    await db.updateDelivery(first.id, { state: "running" });
    const second = await w.evaluated("fence", w.deploy0);
    const root = await w.evaluated("hub-infra", w.deploy0);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id)).toEqual([root.id]);
    await db.updateDelivery(first.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id).sort()).toEqual([second.id, root.id].sort());
  });

  it("passes over a mate's evaluation in the confirm and Promote wakes while a card stands in its cluster, until it is spent", async () => {
    const w = await world();
    const carded = await w.evaluated("hub", w.deploy0);
    const q = await card(w.product.id, carded);
    const mate = await w.evaluated("fence", w.deploy0);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).toEqual([]);
    expect(await confirmHeld(w.product, mate.id, idle)).toBe(true);
    await db.answerDeferredQuestion(q.id, ["Accept"], null);
    expect(await confirmHeld(w.product, mate.id, idle)).toBe(true);
    expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
    await db.spendDeferredClaim(q.id, "holder", async () => null);
    expect(await confirmHeld(w.product, mate.id, idle)).toBe(false);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: evidence, woken: never })).map((x) => x.id).sort()).toEqual([carded.id, mate.id].sort());
  });

  it("keeps a fence proposal unwoken while the hub's evaluation in its cluster waits on the user's card, and wakes it once the card is declined", async () => {
    const w = await world();
    const hub = await w.evaluated("hub", w.deploy0);
    const q = await card(w.product.id, hub);
    const { sha } = await w.landDeploy({ "devsquad/values.yaml": "a: 2" });
    expect(await proposalsDue(w.product, gone)).toEqual([]);
    expect((await holds(w.product, "fence", { on: gone })).map((h) => [h.why, h.target])).toEqual([["card", "hub"]]);
    await db.answerDeferredQuestion(q.id, ["Decline"], null);
    expect(await proposalsDue(w.product, gone)).toMatchObject([{ target: "fence", commit: sha, wokenAt: null }]);
  });

  it("keeps a fence proposal unwoken while a hub delivery in its cluster runs, and wakes it once that ends; a root naming no cluster is never held by it", async () => {
    const w = await world();
    const hub = await w.evaluated("hub", w.deploy0, { job: "do" });
    await db.updateDelivery(hub.id, { state: "running" });
    const { sha } = await w.landDeploy({ "devsquad/values.yaml": "a: 2", "terraform/main.tf": "# changed" });
    expect((await proposalsDue(w.product, gone)).map((p) => p.target)).toEqual(["hub-infra"]);
    await db.updateDelivery(hub.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect((await proposalsDue(w.product, gone)).map((p) => [p.target, p.commit]).sort()).toEqual([["fence", sha], ["hub-infra", sha]]);
  });
});

describe("the ops manager's evaluation is the one per target", () => {
  it("supersedes the evaluated deliveries before it, and reads its evidence met where the target is in no chain", async () => {
    const w = await world();
    const before = await w.evaluated("fence", w.deploy0, { job: "do" });
    const mine = await w.evaluated("fence", w.deploy0);
    expect((await db.getDelivery(before.id))!.state).toBe("superseded");
    expect((await db.getDelivery(mine.id))!.state).toBe("evaluated");
    expect(await evidenceNow(w.product, mine)).toBeNull();
    // Nothing evaluates with no job and no person: the gate refuses before anything is computed.
    const policy = {
      opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-23T00:00:00.000Z" }) as never,
      getDoc: async () => ({ content: "```ops-schedule\ndeliver: fence by do, ops_manager\n```\n" }),
    };
    await expect(evaluateDelivery(w.product, "fence", "main", { sessionId: null, job: null }, policy)).rejects.toThrow(/this session is no job/);
  });
});

/**
 * A Vercel app's targets (AFK-8364): `web-stg` on a custom environment, then
 * `web-prd` on production, both building `web/` of the deploy repo, in a
 * chain. Vercel uploads the directory's whole tree, so a file at any depth
 * below it is the target's own, where a Terraform root's subdirectory isn't.
 */
describe("a landing proposes a vercel target for any file in its app's tree (AFK-8364)", () => {
  const vercel = (environment: string, directory: string | null, rung: "staging" | "production"): VercelTargetSpec =>
    ({ kind: "vercel", api: "stub://vercel", repo: "deploy", directory, team: "acme", project: "acme-web", environment, credential: "openbao:delivery/test/clients/acme/vercel-acme", health: null, place: { installation: "Acme's Vercel", rung, group: "acme-web" } }) as VercelTargetSpec;
  async function app() {
    const w = await world();
    await db.putDeliveryTarget(w.product.id, "web-stg", vercel("staging", "web", "staging"));
    await db.putDeliveryTarget(w.product.id, "web-prd", vercel("production", "web", "production"));
    await db.putDeliveryChain(w.product.id, "web", { artefact: "web", steps: [{ target: "web-stg", gates: [] }, { target: "web-prd", gates: [] }] }, "deploy", w.deploy0);
    return w;
  }

  it("proposes the staging step, never production, for a file nested deep in the app's directory", async () => {
    const w = await app();
    const { sha, proposed } = await w.landDeploy({ "web/app/(site)/about/page.tsx": "export default () => null" });
    expect(proposed).toEqual(["web-stg"]);
    expect((await db.listDeliveryProposals(w.product.id)).map((p) => [p.target, p.commit])).toEqual([["web-stg", sha]]);
  });

  it("proposes nothing for a change outside the app's directory, or to a directory that only starts with its name", async () => {
    const w = await app();
    expect((await w.landDeploy({ "README.md": "# not the app" })).proposed).toEqual([]);
    expect((await w.landDeploy({ "website/index.html": "<p>another app</p>" })).proposed).toEqual([]);
  });

  it("proposes a repo-root target, with no chain before it, for a change anywhere in its repo", async () => {
    const w = await world();
    await db.putDeliveryTarget(w.product.id, "site", vercel("production", null, "production"));
    expect((await w.landDeploy({ "docs/notes/plan.md": "# anywhere" })).proposed).toEqual(["site"]);
    // Beside a Terraform root's own file, both are proposed.
    expect((await w.landDeploy({ "terraform/main.tf": "# changed" })).proposed).toEqual(["hub-infra", "site"]);
  });
});
