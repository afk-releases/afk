import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangeItem } from "../domain/declared-tools";
import type { DocMeta } from "../domain/documents";
import type { VercelTargetSpec } from "../domain/releases";

/**
 * A `vercel` target (AFK-6274) end to end against the tier's stand-in for
 * Vercel (`stub://vercel`) and real git: what evaluate refuses, the change
 * set's three items, an upload honouring `.vercelignore`, a restart that
 * finds its deployment again, a failed build's last lines, production by a
 * staged build and its promote, a rollback with no rebuild (AFK-11015), and
 * which items are Delivery dangers on production.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-vercel-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");
const { productionDangers } = await import("./gate");
const { describeTarget, targetProblem, targetSpecSchema, targetWhere } = await import("./targets");
const { setVercelForTests, vercelConfigDiff, vercelTarget } = await import("./vercel");
const { setVercelStubForTests, vercelStubWorld } = await import("./vercel-stub");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", file);
  }
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const POLICY = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-11-10T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: web-stg by do\ndeliver: web-prd by do\n```\n" }),
};
const DO = { sessionId: "sess-do", job: "do" };
const OFF = JSON.stringify({ git: { deploymentEnabled: false } });
const APP = { "web/package.json": JSON.stringify({ scripts: { build: "next build" } }), "web/app/page.tsx": "export default () => 'hi';\n", "web/vercel.json": OFF, "README.md": "acme\n" };

afterEach(() => {
  setVercelStubForTests(null);
  setVercelForTests(null);
});

/** A product whose repo `site` holds an app under web/, with web-stg (staging) and web-prd (production) on the stand-in. */
async function world() {
  const p = await db.createProduct(`vercel ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "site");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const first = commit(repo.localPath, APP, "The app");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "site");
  await prepareBare(bare, repo.localPath);
  const token = path.join(sandbox.home, `vercel-token-${product.slug}`);
  writeFileSync(token, "fixture-vercel-token", { mode: 0o600 });
  const stub = vercelStubWorld("acme", "acme-web", ["staging"]);
  setVercelStubForTests(stub);
  setVercelForTests(null, async () => {});
  const base = { kind: "vercel", api: "stub://vercel", repo: "site", directory: "web", team: "acme", project: "acme-web", credential: token, health: null };
  const stg = targetSpecSchema.parse({ ...base, environment: "staging" }) as VercelTargetSpec;
  const prd = targetSpecSchema.parse({ ...base, environment: "production" }) as VercelTargetSpec;
  await db.putDeliveryTarget(product.id, "web-stg", stg);
  await db.putDeliveryTarget(product.id, "web-prd", prd);
  const land = (files: Record<string, string>, message = "A change") => {
    const sha = commit(repo.localPath, files, message);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  return { product, first, land, stub, project: stub.teams.acme.projects["acme-web"], stg, prd };
}

async function deliver(w: Awaited<ReturnType<typeof world>>, target: string, version: string) {
  const d = await evaluateDelivery(w.product, target, version, DO, POLICY);
  return confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "deliver" }, DO, undefined, { world: POLICY });
}

const GIT_HEAVY_BOUND = 45_000;

describe("a vercel target's declaration", () => {
  it("takes the plan's fields, and its stand-in only on the tier", async () => {
    const w = await world();
    expect(targetProblem(w.product, "web-stg", w.stg)).toBeNull();
    expect(targetWhere(w.stg)).toBe("Vercel acme/acme-web staging");
    expect(targetSpecSchema.parse({ kind: "vercel", repo: "site", directory: null, team: "acme", project: "acme-web", environment: "production", credential: "x", health: null })).toMatchObject({ api: "https://api.vercel.com" });
    expect(() => targetSpecSchema.parse({ ...w.stg, directory: "../out" })).toThrow();
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect(targetProblem(w.product, "web-stg", w.stg)).toMatch(/stand-in for Vercel, and this afk is not the tier/);
      expect(targetProblem(w.product, "web-stg", { ...w.stg, api: "https://api.vercel.com" })).toBeNull();
    } finally {
      process.env.VITEST = vitest;
    }
  });

  it("says the plan's seven lines on the card, then its place", () => {
    const spec = { kind: "vercel", api: "https://api.vercel.com", repo: "site", directory: "web", team: "acme", project: "acme-web", environment: "production", credential: "openbao:delivery/x/clients/c/vercel-acme", health: "https://acme.example/api/health" } as VercelTargetSpec;
    expect(describeTarget("web-prd", { ...spec, place: { installation: "Acme's Vercel", rung: "production", group: "acme" } })).toEqual([
      "web-prd: Vercel project acme/acme-web, environment production (https://api.vercel.com)",
      "uploads site/web at the version from afk's remote, and Vercel builds it with the environment's own variables",
      "the new build is staged, and promoted to production's domains once it is ready; a rollback serves afk's earlier build of that commit again with no rebuild, where no variable changed since it was made, and production's domains stay on it until the next promote",
      "refuses while a push could still deploy the project, or while production's domains don't follow new builds, unless afk's own rollback pinned them",
      "reads no other setting of the project in Vercel's dashboard",
      "token: the client's connection to Vercel team acme, or openbao:delivery/x/clients/c/vercel-acme while it has none",
      "health: https://acme.example/api/health",
      "Acme's Vercel, production, in group acme",
    ]);
    const stg = describeTarget("web-stg", { ...spec, environment: "staging", directory: null, health: null });
    expect(stg[1]).toBe("uploads site at the version from afk's remote, and Vercel builds it with the environment's own variables");
    expect(stg[2]).toBe("the environment's domain follows the new build once it is ready");
    expect(stg[3]).toBe("refuses while a push could still deploy the project");
    expect(stg).toHaveLength(6);
    // With no credential, the client's connection alone (AFK-9817).
    expect(describeTarget("web-stg", { ...spec, credential: undefined })[5]).toBe("token: the client's connection to Vercel team acme");
  });
});

describe("evaluating a vercel target", () => {
  it(
    "refuses an environment the project lacks, naming it and the ones it has",
    async () => {
      const w = await world();
      await db.putDeliveryTarget(w.product.id, "web-stg", { ...w.stg, environment: "qa" });
      await expect(evaluateDelivery(w.product, "web-stg", w.first, DO, POLICY)).rejects.toThrow(/has no environment qa; it has production and staging/);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "refuses a project a push could still deploy, unless vercel.json at the version sets git.deploymentEnabled: false",
    async () => {
      const w = await world();
      w.project.link = { type: "github", repo: "acme/site" };
      const on = w.land({ "web/vercel.json": "{}" }, "Deploys on push again");
      await expect(evaluateDelivery(w.product, "web-stg", on, DO, POLICY)).rejects.toThrow(/linked to github, and web\/vercel.json at .* doesn't set git.deploymentEnabled: false/);
      const d = await evaluateDelivery(w.product, "web-stg", w.first, DO, POLICY);
      expect(d.changes[0]).toMatchObject({ adapter: "vercel", what: "staging", where: "Vercel acme/acme-web", from: null, to: w.first });
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "on production, refuses a project whose production domains don't follow new builds, unless afk's own last delivery left them so",
    async () => {
      const w = await world();
      w.project.autoAssignCustomDomains = false;
      await expect(evaluateDelivery(w.product, "web-prd", w.first, DO, POLICY)).rejects.toThrow(/doesn't give production's domains to new builds .*, and production serves nothing, which isn't what afk's last delivery there left/);
      w.project.autoAssignCustomDomains = true;
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
      // A person's rollback in Vercel's dashboard to afk's first build: pinned, and not what afk's last delivery left.
      w.project.production = w.project.deployments[0].uid;
      w.project.autoAssignCustomDomains = false;
      await expect(evaluateDelivery(w.product, "web-prd", second, DO, POLICY)).rejects.toThrow(new RegExp(`production serves ${w.project.deployments[0].uid}, which isn't what afk's last delivery there left`));
      // A custom environment's domain is its own, so staging still goes.
      expect((await evaluateDelivery(w.product, "web-stg", w.first, DO, POLICY)).changes[0]).toMatchObject({ adapter: "vercel", what: "staging" });
    },
    GIT_HEAVY_BOUND,
  );
});

describe("delivering to a vercel target", () => {
  it(
    "carries a commit to staging then production by a staged build and its promote, and rolls production back to its earlier build with no rebuild",
    async () => {
      const w = await world();
      const stg = await deliver(w, "web-stg", w.first);
      expect(stg.state).toBe("delivered");
      const made = w.project.deployments[0];
      expect(made).toMatchObject({ readyState: "READY", customEnvironmentId: w.project.environments[0].id, meta: { afkCommit: w.first, afkDelivery: stg.delivery.id, afkTarget: "web-stg" } });
      // Vercel leaves VERCEL_GIT_COMMIT_SHA empty on an upload's build, so the commit goes in afk's own variable (AFK-7038).
      expect(made.env).toEqual({ AFK_COMMIT_SHA: w.first });
      expect(made.buildEnv).toEqual({ AFK_COMMIT_SHA: w.first });
      // web/ alone: the repo's README isn't uploaded.
      expect(made.files).toBe(3);
      // Staging's own build is never promoted: production gets a staged build of its own (AFK-11015).
      expect(stg.delivery.output).not.toMatch(/promote/);
      const prd = await deliver(w, "web-prd", w.first);
      expect(prd.state).toBe("delivered");
      const first = w.project.deployments[1];
      expect(first).toMatchObject({ target: "production", autoAssignCustomDomains: false });
      expect(w.project).toMatchObject({ production: first.uid, autoAssignCustomDomains: true });
      expect(prd.delivery.output).toMatch(new RegExp(`created deployment ${first.uid} .* for production, staged[\\s\\S]*promoted ${first.uid} to production, with no rebuild[\\s\\S]*production serves ${first.uid}`));

      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      const evaluated = await evaluateDelivery(w.product, "web-prd", second, DO, POLICY);
      expect(evaluated.changes[0]).toMatchObject({ adapter: "vercel", from: w.first, to: second });
      expect(evaluated.changes[0].detail).toEqual([expect.stringMatching(/^uploads site\/web at \w+, built by Vercel with production's variables, staged, and promoted once it is ready$/), "1 commit it carries:", expect.stringMatching(/ Says hello$/)]);
      expect((await confirmDelivery(w.product, evaluated.id, { changeSet: evaluated.changeText, what: "deliver" }, DO, undefined, { world: POLICY })).state).toBe("delivered");
      const newer = w.project.production;

      const back = await evaluateDelivery(w.product, "web-prd", w.first, DO, POLICY);
      expect(back.changes[0].detail?.[0]).toMatch(new RegExp(`^serves ${first.uid} again, Vercel's build of site/web at ${w.first.slice(0, 7)} made .* UTC, by Vercel's rollback with no rebuild`));
      expect(back.changes[0].detail?.[1]).toMatch(/^a rollback: 1 commit it takes back, to the build at /);
      const rolled = await confirmDelivery(w.product, back.id, { changeSet: back.changeText, what: "roll back" }, DO, undefined, { world: POLICY });
      expect(rolled.state).toBe("delivered");
      expect(rolled.delivery.output).toMatch(new RegExp(`rolled production back to ${first.uid}[\\s\\S]*production's domains stay on ${first.uid} until the next delivery promotes a build`));
      // No rebuild: the earlier build serves again, and production's domains are pinned to it.
      expect(w.project.deployments.filter((d) => d.target === "production")).toHaveLength(2);
      expect(w.project.production).toBe(first.uid);
      expect(w.project.autoAssignCustomDomains).toBe(false);

      // afk's own pin: the next delivery goes, and its promote has the domains follow new builds again.
      const again = await deliver(w, "web-prd", second);
      expect(again).toMatchObject({ state: "delivered", delivery: { output: expect.stringMatching(/production's domains are pinned to dpl_\w+, which afk's last delivery there left; this delivery's promote has them follow new builds again/) } });
      expect(w.project.production).not.toBe(newer);
      expect(w.project).toMatchObject({ production: w.project.deployments.at(-1)!.uid, autoAssignCustomDomains: true });
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "uploads less what .vercelignore names",
    async () => {
      const w = await world();
      const v = w.land({ "web/.vercelignore": "notes/\n", "web/notes/plan.md": "private\n" }, "Notes");
      expect((await deliver(w, "web-stg", v)).state).toBe("delivered");
      // package.json, page.tsx, vercel.json and .vercelignore; never notes/.
      expect(w.project.deployments[0].files).toBe(4);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "fails a build that ends in ERROR, with its last lines",
    async () => {
      const w = await world();
      const broken = w.land({ "web/package.json": JSON.stringify({ scripts: { build: "exit 1" } }) }, "Breaks the build");
      const d = await deliver(w, "web-stg", broken);
      expect(d.state).toBe("failed");
      expect(d.delivery.output).toMatch(/ended ERROR; its last lines:[\s\S]*exited with 1/);
    },
    GIT_HEAVY_BOUND,
  );
});

describe("production's promote and rollback (AFK-11015)", () => {
  it(
    "rolls back by a fresh staged build where a variable of production changed since the earlier build was made",
    async () => {
      const w = await world();
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
      w.project.env[0].updatedAt = w.project.deployments[1].createdAt + 1;
      const back = await evaluateDelivery(w.product, "web-prd", w.first, DO, POLICY);
      expect(back.changes[0].detail?.[0]).toMatch(/^uploads site\/web at /);
      expect(back.changes[0].detail?.[1]).toMatch(/^a rollback: 1 commit it takes back, built afresh at /);
      expect(back.changes.map((c) => c.adapter)).toContain("vercel-env");
      // A rollback whose change set holds a variable changed in Vercel is the user's: the card is answered yes.
      const done = await confirmDelivery(w.product, back.id, { changeSet: back.changeText, what: "roll back" }, DO, async () => ({ approved: true }), { world: POLICY });
      expect(done.state).toBe("delivered");
      expect(w.project.deployments.filter((d) => d.target === "production")).toHaveLength(3);
      expect(w.project).toMatchObject({ production: w.project.deployments[2].uid, autoAssignCustomDomains: true });
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "waits for a promote and a rollback Vercel applies only after answering",
    async () => {
      const w = await world();
      w.project.lags = true;
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
      expect(w.project.production).toBe(w.project.deployments[1].uid);
      const back = await deliver(w, "web-prd", w.first);
      expect(back.state).toBe("delivered");
      expect(w.project.production).toBe(w.project.deployments[0].uid);
      expect(w.project.autoAssignCustomDomains).toBe(false);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "fails in Vercel's words where the token may not promote, leaving production where it was",
    async () => {
      const w = await world();
      w.project.forbids = ["promote"];
      const d = await deliver(w, "web-prd", w.first);
      expect(d.state).toBe("failed");
      expect(d.delivery.output).toMatch(/Vercel answered 403 to POST \/v10\/projects\/prj_\w+\/promote\/dpl_\w+: forbidden: Not authorized to promote/);
      expect(w.project.production).toBeNull();
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "rolls back by a fresh staged build where the version's only build was staged and its promote failed (AFK-12324)",
    async () => {
      const w = await world();
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      w.project.forbids = ["promote"];
      expect((await deliver(w, "web-prd", second)).state).toBe("failed");
      const staged = w.project.deployments.at(-1)!;
      expect(staged).toMatchObject({ readyState: "READY", target: "production", meta: { afkCommit: second } });
      w.project.forbids = [];
      const third = w.land({ "web/app/page.tsx": "export default () => 'hi again';\n" }, "Says hi again");
      expect((await deliver(w, "web-prd", third)).state).toBe("delivered");

      const back = await evaluateDelivery(w.product, "web-prd", second, DO, POLICY);
      expect(back.changes[0].detail?.[0]).toMatch(/^uploads site\/web at \w+, built by Vercel with production's variables, staged, and promoted once it is ready$/);
      expect(back.changes[0].detail?.[1]).toMatch(/^a rollback: 1 commit it takes back, built afresh at /);
      const done = await confirmDelivery(w.product, back.id, { changeSet: back.changeText, what: "roll back" }, DO, undefined, { world: POLICY });
      expect(done.state).toBe("delivered");
      expect(done.delivery.output).toMatch(new RegExp(`Vercel holds ${staged.uid} of ${second.slice(0, 7)}, whose delivery never ended delivered`));
      const made = w.project.deployments.at(-1)!;
      expect(made.uid).not.toBe(staged.uid);
      expect(made).toMatchObject({ target: "production", meta: { afkCommit: second, afkDelivery: done.delivery.id } });
      expect(w.project).toMatchObject({ production: made.uid, autoAssignCustomDomains: true });
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "rolls back to the build afk delivered, past a newer staged build of the same commit no delivery promoted (AFK-12324)",
    async () => {
      const w = await world();
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const served = w.project.deployments[0];
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
      // A staged build of the first commit, newer than afk's delivered one, whose promote never went through.
      const staged = { ...served, uid: "dpl_neverpromoted", createdAt: w.project.deployments[1].createdAt + 1, meta: { ...served.meta, afkDelivery: "dlv-promote-failed" } };
      w.project.deployments.push(staged);

      const back = await evaluateDelivery(w.product, "web-prd", w.first, DO, POLICY);
      expect(back.changes[0].detail?.[0]).toMatch(new RegExp(`^serves ${served.uid} again, `));
      const done = await confirmDelivery(w.product, back.id, { changeSet: back.changeText, what: "roll back" }, DO, undefined, { world: POLICY });
      expect(done.state).toBe("delivered");
      expect(w.project.production).toBe(served.uid);
      expect(w.project.deployments.filter((d) => d.target === "production")).toHaveLength(3);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "takes a 409 to a restarted promote as done: the build is production's already",
    async () => {
      const { vercelStubFetch } = await import("./vercel-stub");
      const w = await world();
      await db.putDeliveryTarget(w.product.id, "web-prd", { ...w.prd, api: "https://vercel.invalid" });
      const t = (await db.getDeliveryTarget(w.product.id, "web-prd"))!;
      const work = path.join(sandbox.home, `work-${Math.random().toString(36).slice(2)}`);
      mkdirSync(work, { recursive: true });
      const lines: string[] = [];
      const ctx = { product: w.product, target: t, version: w.first, prior: null, work, deliveryId: "dlv-409", log: (l: string) => void lines.push(l) };
      setVercelForTests(async (url, init) => {
        const u = new URL(String(url));
        return vercelStubFetch(`stub://vercel${u.pathname}${u.search}`, init);
      }, async () => {});
      const judged = await vercelTarget.evaluate(ctx);
      await vercelTarget.execute(ctx, judged);
      // A read of the project that hasn't caught up yet, as Vercel's may not: the promote goes again, and Vercel answers 409.
      setVercelForTests(async (url, init) => {
        const u = new URL(String(url));
        const res = await vercelStubFetch(`stub://vercel${u.pathname}${u.search}`, init);
        if (u.pathname.startsWith("/v9/projects/") && (init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ ...(await res.json()), targets: {} }));
        return res;
      }, async () => {});
      await vercelTarget.execute(ctx, { ...judged, pins: judged.pins });
      expect(lines.join("\n")).toMatch(/is already production's, as Vercel answered: Vercel answered 409 to POST \/v10\/projects\/prj_\w+\/promote\/dpl_\w+: conflict: The provided deploymentId \(dpl_\w+\) is already the current production deployment\./);
      expect(w.project.deployments).toHaveLength(1);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "rolls back by a fresh staged build where Vercel no longer holds the earlier one",
    async () => {
      const w = await world();
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
      w.project.deployments.splice(0, 1);
      const back = await evaluateDelivery(w.product, "web-prd", w.first, DO, POLICY);
      expect(back.changes[0].detail?.[0]).toMatch(/^uploads site\/web at \w+, built by Vercel with production's variables, staged, and promoted once it is ready$/);
      expect(back.changes[0].detail?.[1]).toMatch(/^a rollback: 1 commit it takes back, built afresh at /);
      const done = await confirmDelivery(w.product, back.id, { changeSet: back.changeText, what: "roll back" }, DO, undefined, { world: POLICY });
      expect(done.delivery.output).toMatch(/created deployment dpl_\w+ .* for production, staged[\s\S]*promoted dpl_\w+ to production, with no rebuild/);
      const made = w.project.deployments.at(-1)!;
      expect(made).toMatchObject({ target: "production", autoAssignCustomDomains: false, meta: { afkCommit: w.first } });
      expect(w.project).toMatchObject({ production: made.uid, autoAssignCustomDomains: true });
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "rolls back no second time where a restarted execute finds production on the build already",
    async () => {
      const { vercelStubFetch } = await import("./vercel-stub");
      const w = await world();
      expect((await deliver(w, "web-prd", w.first)).state).toBe("delivered");
      const earlier = w.project.production;
      const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
      expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
      await db.putDeliveryTarget(w.product.id, "web-prd", { ...w.prd, api: "https://vercel.invalid" });
      const t = (await db.getDeliveryTarget(w.product.id, "web-prd"))!;
      const work = path.join(sandbox.home, `work-${Math.random().toString(36).slice(2)}`);
      mkdirSync(work, { recursive: true });
      const lines: string[] = [];
      const ctx = { product: w.product, target: t, version: w.first, prior: null, work, deliveryId: "dlv-again", log: (l: string) => void lines.push(l) };
      const rollbacks: string[] = [];
      setVercelForTests(async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.includes("/rollback/")) rollbacks.push(u.pathname);
        return vercelStubFetch(`stub://vercel${u.pathname}${u.search}`, init);
      }, async () => {});
      const judged = await vercelTarget.evaluate(ctx);
      expect(judged.pins.reuse).toBe(earlier);
      await vercelTarget.execute(ctx, judged);
      await vercelTarget.execute(ctx, judged);
      expect({ rollbacks: rollbacks.length, builds: w.project.deployments.length }).toEqual({ rollbacks: 1, builds: 2 });
      expect(lines.join("\n")).toMatch(new RegExp(`production already serves ${earlier}; not rolling back again`));
      expect(w.project).toMatchObject({ production: earlier, autoAssignCustomDomains: false });
    },
    GIT_HEAVY_BOUND,
  );
});

describe("why a production Delivery goes to the user (AFK-6372)", () => {
  const ROUTES = { "web/vercel.json": JSON.stringify({ git: { deploymentEnabled: false }, routes: [{ src: "/api/(.*)", dest: "https://other.example/api/$1" }] }) };
  const LINE = "web/vercel.json in Vercel acme/acme-web: changes vercel.json's routes, which can set headers and proxy to another origin";
  const policy = (line: string) => ({ ...POLICY, getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${line}\n\`\`\`\n` }) });
  /** Delivers `version` to web-prd, placed on the production rung, answering any card yes; the cards it put. */
  async function carded(w: Awaited<ReturnType<typeof world>>, version: string, world2: typeof POLICY) {
    const cards: Record<string, unknown>[] = [];
    const d = await evaluateDelivery(w.product, "web-prd", version, DO, world2);
    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "deliver" }, DO, async (card) => (cards.push(card as unknown as Record<string, unknown>), { approved: true }), { world: world2 });
    expect(out.state).toBe("delivered");
    return cards;
  }

  it(
    "carries the dangers that raised it, or a rollback's reasons, and nothing where an ask reserves the target",
    async () => {
      const w = await world();
      await db.putDeliveryTarget(w.product.id, "web-prd", { ...w.prd, place: { installation: "Acme's Vercel", rung: "production", group: "acme" } });
      const bare = policy("deliver: web-prd by do");
      expect(await carded(w, w.first, bare)).toEqual([]);
      const routes = w.land(ROUTES, "Proxies /api");
      const [danger] = await carded(w, routes, bare);
      expect(danger.dangers).toEqual([LINE]);
      expect(danger).not.toHaveProperty("rollback");
      // Back to the commit before: a rollback whose change set takes the routes out.
      const [back] = await carded(w, w.first, bare);
      expect(back.rollback).toEqual([LINE]);
      expect(back).not.toHaveProperty("dangers");
      // Under `ask` the policy reserves the target, and the card says so instead.
      const [asked] = await carded(w, routes, policy("deliver: web-prd by do, ask"));
      expect(asked).not.toHaveProperty("dangers");
      expect(asked).not.toHaveProperty("rollback");
    },
    GIT_HEAVY_BOUND * 2,
  );
});

describe("what a custom environment serves (AFK-7037)", () => {
  it(
    "refuses in words, naming how far it read, where no READY build of the environment is among the newest 500 (AFK-8998)",
    async () => {
      const { vercelStubFetch } = await import("./vercel-stub");
      const w = await world();
      // An environment with no alias, on a project whose every listed page holds only other builds and names a next.
      const pages: string[] = [];
      setVercelForTests(async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname === "/v6/deployments") {
          pages.push(u.searchParams.get("until") ?? "");
          return new Response(JSON.stringify({ deployments: [{ uid: `dpl_${pages.length}`, readyState: "READY", createdAt: pages.length, customEnvironment: null }], pagination: { next: 1000 - pages.length } }));
        }
        return vercelStubFetch(`stub://vercel${u.pathname}${u.search}`, init);
      }, async () => {});
      await db.putDeliveryTarget(w.product.id, "web-stg", { ...w.stg, api: "https://vercel.invalid" });
      await expect(evaluateDelivery(w.product, "web-stg", w.first, DO, POLICY)).rejects.toThrow("Vercel lists no READY build of acme/acme-web staging among the project's newest 500, and the environment has no alias, so what it serves can't be read");
      expect(pages).toEqual(["", "999", "998", "997", "996"]);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "is never production's newer build: Vercel's list ignores customEnvironmentId, so neither read filters by it",
    async () => {
      const { vercelStubFetch } = await import("./vercel-stub");
      for (const domains of [undefined, ["staging.acme.example"]]) {
        const w = await world();
        w.project.environments[0].domains = domains;
        expect((await deliver(w, "web-stg", w.first)).state).toBe("delivered");
        const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
        expect((await deliver(w, "web-prd", second)).state).toBe("delivered");
        // As Vercel does, the stand-in answers production's newer build to a list naming staging's id.
        const listed = (await (
          await vercelStubFetch(`stub://vercel/v6/deployments?teamId=${w.stub.teams.acme.id}&projectId=${w.project.id}&customEnvironmentId=${w.project.environments[0].id}&state=READY&limit=1`)
        ).json()) as { deployments: { uid: string; customEnvironment?: { id: string } }[] };
        expect(listed.deployments[0]).toMatchObject({ uid: w.project.production });
        expect(listed.deployments[0].customEnvironment).toBeUndefined();

        const third = w.land({ "web/app/page.tsx": "export default () => 'hello again';\n" }, "Says hello again");
        const d = await evaluateDelivery(w.product, "web-stg", third, DO, POLICY);
        expect(d.changes[0]).toMatchObject({ adapter: "vercel", from: w.first, to: third });
        expect(d.changes[0].detail).toEqual([expect.stringMatching(/^uploads site\/web at /), "2 commits it carries:", expect.stringMatching(/ Says hello$/), expect.stringMatching(/ Says hello again$/)]);
        const done = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "deliver" }, DO, undefined, { world: POLICY });
        expect(done.state).toBe("delivered");
        expect(done.delivery.output).toMatch(domains ? /staging serves dpl_\w+, read from its alias staging\.acme\.example/ : /staging serves dpl_\w+, read from no alias, so its newest READY build/);
        expect(w.project.environments[0].serving).toBe(w.project.deployments.at(-1)!.uid);
      }
    },
    GIT_HEAVY_BOUND * 2,
  );

  it(
    "fails verify where the environment's alias doesn't move to the new build",
    async () => {
      const w = await world();
      w.project.environments[0].domains = ["staging.acme.example"];
      expect((await deliver(w, "web-stg", w.first)).state).toBe("delivered");
      const was = w.project.environments[0].serving!;
      w.project.environments[0].follows = false;
      // The wait moves the clock on rather than waiting, so verify reaches its three minutes at once.
      let skew = 0;
      const now = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
      setVercelForTests(null, async (ms) => void (skew += ms));
      try {
        const second = w.land({ "web/app/page.tsx": "export default () => 'hello';\n" }, "Says hello");
        const d = await deliver(w, "web-stg", second);
        expect(d.state).toBe("failed");
        expect(d.delivery.output).toMatch(new RegExp(`staging serves ${was}, read from its alias staging\\.acme\\.example, not dpl_\\w+, 3 minutes after it was ready`));
      } finally {
        clock.mockRestore();
      }
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "refuses an alias that points at another environment's build",
    async () => {
      const w = await world();
      w.project.environments.push({ id: "env_qa", slug: "qa" });
      w.project.environments[0].domains = ["staging.acme.example"];
      expect((await deliver(w, "web-stg", w.first)).state).toBe("delivered");
      w.project.deployments[0].customEnvironmentId = "env_qa";
      await expect(evaluateDelivery(w.product, "web-stg", w.first, DO, POLICY)).rejects.toThrow(/alias staging\.acme\.example of acme\/acme-web staging points at dpl_\w+, a build of environment qa/);
    },
    GIT_HEAVY_BOUND,
  );
});

describe("the vercel adapter's phases", () => {
  async function ctxOf(w: Awaited<ReturnType<typeof world>>, target: "web-stg" | "web-prd", deliveryId = "dlv-1") {
    const t = (await db.getDeliveryTarget(w.product.id, target))!;
    const work = path.join(sandbox.home, `work-${Math.random().toString(36).slice(2)}`);
    mkdirSync(work, { recursive: true });
    return { product: w.product, target: t, version: w.first, prior: null, work, deliveryId, log: () => {} };
  }

  it(
    "pins the team's and project's ids, and refuses to execute or verify where either has changed",
    async () => {
      const w = await world();
      const ctx = await ctxOf(w, "web-stg");
      const judged = await vercelTarget.evaluate(ctx);
      expect(judged.pins).toMatchObject({ teamId: w.stub.teams.acme.id, projectId: w.project.id, environment: w.project.environments[0].id });
      w.project.id = "prj_another";
      await expect(vercelTarget.execute(ctx, judged)).rejects.toThrow(/project acme\/acme-web is prj_another now, not prj_.* as evaluated/);
      await expect(vercelTarget.verify(ctx, judged)).rejects.toThrow(/as evaluated/);
      w.project.id = judged.pins.projectId;
      w.stub.teams.acme.id = "team_another";
      await expect(vercelTarget.execute(ctx, judged)).rejects.toThrow(/team acme is team_another now/);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "finds the deployment a restarted execute made rather than making another",
    async () => {
      const w = await world();
      const ctx = await ctxOf(w, "web-stg");
      const judged = await vercelTarget.evaluate(ctx);
      expect(vercelTarget.resumable).toBe(true);
      await vercelTarget.execute(ctx, judged);
      await vercelTarget.execute(ctx, judged);
      expect(w.project.deployments).toHaveLength(1);
      await vercelTarget.verify(ctx, judged);
    },
    GIT_HEAVY_BOUND,
  );

  it(
    "lists vercel.json's diff and the environment's variables changed since the build it serves, by name alone",
    async () => {
      const w = await world();
      const firstBuild = await deliver(w, "web-prd", w.first);
      expect(firstBuild.state).toBe("delivered");
      // Nothing served before it, so no variable has changed since: DATABASE_URL is production's as it was made.
      expect(firstBuild.delivery.changes.map((c) => c.adapter)).toEqual(["vercel", "vercel-config"]);
      const since = w.project.deployments[0].createdAt;
      w.project.env.push({ key: "STRIPE_KEY", target: ["production"], customEnvironmentIds: [], createdAt: since + 1, updatedAt: since + 1 });
      w.project.env[0].updatedAt = since + 1;
      w.project.env.push({ key: "STAGING_ONLY", target: [], customEnvironmentIds: [w.project.environments[0].id], createdAt: since + 1, updatedAt: since + 1 });
      const v = w.land({ "web/vercel.json": JSON.stringify({ git: { deploymentEnabled: false }, crons: [{ path: "/api/tick", schedule: "0 * * * *" }] }) }, "A cron");
      const d = await evaluateDelivery(w.product, "web-prd", v, DO, POLICY);
      expect(d.changes.map((c) => c.adapter)).toEqual(["vercel", "vercel-config", "vercel-env"]);
      expect(d.changes[1].detail).toEqual(['+ crons: [{"path":"/api/tick","schedule":"0 * * * *"}]']);
      expect(d.changes[2]).toMatchObject({ what: "2 variables of production", detail: ["DATABASE_URL (changed)", "STRIPE_KEY (added)"] });
      expect(d.changeText).not.toMatch(/value/);
    },
    GIT_HEAVY_BOUND,
  );
});

describe("vercel.json's diff", () => {
  it("says a header removed or changed, a rewrite added, and any other key before and after", () => {
    const from = { headers: [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Content-Security-Policy", value: "default-src 'self'" }] }], rewrites: [{ source: "/a", destination: "/b" }] };
    const to = { headers: [{ source: "/(.*)", headers: [{ key: "Content-Security-Policy", value: "default-src *" }] }], rewrites: [{ source: "/a", destination: "/b" }, { source: "/api/:p*", destination: "https://other.example/:p*" }], cleanUrls: true };
    expect(vercelConfigDiff(from, to)).toEqual([
      "- header X-Frame-Options at /(.*): DENY",
      "- header Content-Security-Policy at /(.*): default-src 'self'",
      "+ header Content-Security-Policy at /(.*): default-src *",
      "+ rewrite /api/:p* to https://other.example/:p*",
      "+ cleanUrls: true",
    ]);
  });
});

describe("a vercel change set's Delivery dangers on production", () => {
  const at = { what: "x", where: "Vercel acme/acme-web" };
  const prd = { spec: { place: { installation: "Acme's Vercel", rung: "production" as const, group: "acme" } } } as never;
  const read = (items: ChangeItem[]) => productionDangers({ ask: false }, prd, items);

  it("never counts the build itself, even where a commit subject says secret", () => {
    expect(read([{ adapter: "vercel", ...at, from: "a", to: "b", detail: ["1 commit it carries:", "abc1234 Rotates the secret store's key"] }])).toEqual([]);
  });

  it("counts a security header removed or changed, and never another header", () => {
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ["- header Strict-Transport-Security at /(.*): max-age=63072000"] }])).toEqual([
      "x in Vercel acme/acme-web: removes or changes the security header Strict-Transport-Security",
    ]);
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ["- header permissions-policy at /: camera=()", "+ header permissions-policy at /: camera=*"] }])).toHaveLength(1);
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ["- header Cache-Control at /: no-store", "+ header Content-Security-Policy at /: default-src 'self'"] }])).toEqual([]);
  });

  it("counts a rewrite added or changed to another origin, never one within the product or one removed", () => {
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ["+ rewrite /api/:p* to https://other.example/:p*"] }])).toEqual([
      "x in Vercel acme/acme-web: rewrites to another origin, https://other.example/:p*",
    ]);
    // A rewrite with no source still counts by where it goes.
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ["+ rewrite  to https://other.example/"] }])).toHaveLength(1);
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ["+ rewrite /old to /new", "- rewrite /api to https://other.example/api", "+ secret: true"] }])).toEqual([]);
  });

  it("counts a change to routes once, never off production, and no other key", () => {
    const routes = { adapter: "vercel-config" as const, ...at, from: "a", to: "b", detail: ['- routes: [{"src":"/(.*)","headers":{"Content-Security-Policy":"default-src \'self\'"}}]', '+ routes: [{"src":"/api/(.*)","dest":"https://other.example/$1"}]'] };
    expect(read([routes])).toEqual(["x in Vercel acme/acme-web: changes vercel.json's routes, which can set headers and proxy to another origin"]);
    expect(read([{ ...routes, detail: ['+ routes: [{"src":"/old","dest":"/new"}]'] }])).toHaveLength(1);
    expect(productionDangers({ ask: false }, { spec: { place: { installation: "Acme's Vercel", rung: "staging", group: "acme" } } } as never, [routes])).toEqual([]);
    expect(read([{ adapter: "vercel-config", ...at, from: "a", to: "b", detail: ['- crons: [{"path":"/api/a","schedule":"0 5 * * *"}]', '+ crons: [{"path":"/api/b","schedule":"0 6 * * *"}]', "+ cleanUrls: true"] }])).toEqual([]);
  });

  it("counts every change to the environment's variables", () => {
    expect(read([{ adapter: "vercel-env", ...at, from: null, to: "taken by the new build", detail: ["DATABASE_URL (changed)"] }])).toEqual([
      "x in Vercel acme/acme-web: variables changed in Vercel outside any landing, which the build takes",
    ]);
    expect(productionDangers({ ask: false }, { spec: { place: { installation: "Acme's Vercel", rung: "staging", group: "acme" } } } as never, [{ adapter: "vercel-env", ...at, from: null, to: null }])).toEqual([]);
  });
});
