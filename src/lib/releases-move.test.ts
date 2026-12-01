import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocMeta } from "./domain/documents";
import type { TerraformTargetSpec } from "./domain/releases";
import type { TodoAwait } from "./domain/todos";

/**
 * A move opened on Releases (AFK-1660): its gates as the kept judgement
 * reads its delivery's step (AFK-7251), Override only on an unmet
 * overridable line where an evaluated or refused delivery takes it, the
 * todos waiting on a delivery this version carries, and the commits it
 * carries since what the place runs.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-move-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./delivery/deliver");
const { resetTfcStub } = await import("./delivery/tfc-stub");
const { readMove, readReleases } = await import("./releases-read");
const { createDoc, setDocAccepted } = await import("./store/bound/docs");
const { OPS_POLICY_TITLE } = await import("./domain/sessions");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Commits `file` on main and returns the commit, in as few git spawns as it can (AFK-5178): the lander's check pods
 * stall spawns at times, and every one the fixture makes comes off the case's 15 s. A file main already tracks goes
 * in with `commit -a` rather than an add, and the commit is read from main's loose ref, which a fresh repo's commits
 * never pack, rather than from a rev-parse.
 */
function commit(cwd: string, file: string, text: string, message: string, tracked = false): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  if (!tracked) git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", tracked ? "-qam" : "-qm", message);
  return readFileSync(path.join(cwd, ".git", "refs", "heads", "main"), "utf8").trim();
}

function policy(lines: string[]) {
  return {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${lines.join("\n")}\n\`\`\`\n` }),
  };
}

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const DO = { sessionId: "sess-do", job: "do" };

/**
 * The first case's bound (AFK-5178). It confirms three deliveries and evaluates a fourth, 16 git spawns of the
 * subject's own beside the fixture's 11, and the lander's check pods stall spawns at times: its sighting ran the file
 * at about 15 times its median. With a `git` first on PATH that sleeps 0.45 s, the least delay that failed it on main
 * at `--retry=0`, it took 13.0 to 15.4 s, which 25 s holds at the 1.3 times a Verify's pod has measured. The other
 * cases took 9.2 s at most there, under the suite's 15 s.
 */
const SPAWN_HEAVY_BOUND = 25_000;

/** Stands in for what the read reaches outside the store: health URLs, App Store Connect, checkouts. */
function world(over: { health?: Record<string, string> } = {}) {
  return {
    health: async (url: string) => over.health?.[url] ?? null,
    onSale: async () => null,
    head: async (cwd: string) => {
      try {
        return git(cwd, "rev-parse", "HEAD");
      } catch {
        return null;
      }
    },
  };
}

/** A product with one repo `infra` on main, and two Terraform targets on the stub. */
async function aProduct() {
  const p = await db.createProduct(`releases ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const baseline = commit(repo.localPath, "aws/main.tf", TF("first"), "The first bucket");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const name of ["stg", "prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  const land = (text: string, message: string) => {
    const sha = commit(repo.localPath, "aws/main.tf", text, message, true);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  return { product, repo, baseline, land };
}

beforeEach(() => resetTfcStub());

describe("A move opened", () => {
  it("shows its delivery's gates as judged now, who waits on it and what it carries", async () => {
    const { product, baseline, land } = await aProduct();
    const ops = policy(["soak: 24h", "deliver: stg by do", "deliver: prd by do"]);
    // The sheet judges the delivery's step by the stored policy, as its Override does.
    const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, (await ops.getDoc()).content);
    await setDocAccepted(doc.id, true);
    // Both places run the baseline before the chain stands.
    for (const t of ["stg", "prd"]) {
      const d = await evaluateDelivery(product, t, baseline, DO, ops);
      expect((await confirmDelivery(product, d.id, { changeSet: d.changeText, what: `to ${t}` }, DO, undefined, { world: ops })).state).toBe("delivered");
    }
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const v = land(TF("second"), "FIX-7: a second bucket");
    const s = await evaluateDelivery(product, "stg", v, DO, ops);
    await confirmDelivery(product, s.id, { changeSet: s.changeText, what: "to stg" }, DO, undefined, { world: ops });
    // prd's delivery is evaluated, and its soak not yet met.
    const p = await evaluateDelivery(product, "prd", v, DO, ops);
    expect(p.state).toBe("evaluated");
    const later = land(TF("third"), "A third bucket, not in this move");

    const waits = async (title: string, wait: TodoAwait) => {
      const t = await db.createTodo(product.id, title, { creator: "agent" });
      await db.setTodoAwait(BY_PLATFORM, t.id, wait);
      return t;
    };
    const onPrd = await waits("Read the bucket on prd", { kind: "delivery", target: "prd", repo: "infra", commit: v });
    await waits("Read the bucket on stg", { kind: "delivery", target: "stg", repo: "infra", commit: v });
    await waits("Read the third bucket on prd", { kind: "delivery", target: "prd", repo: "infra", commit: later });

    const m = (await readMove(product.id, "chain:infra", 1, { world: world(), ops }))!;
    // Judged now, so no "as the delivery recorded them"; the delivery stays, for the Override to act on.
    expect(m).toMatchObject({ name: "infrastructure", from: "stg", to: "prd", version: v, here: baseline, deliveryId: p.id, recordedAt: null });
    // The gates are the grid's judgement; the unmet soak may be overridden, nothing met may.
    const grid = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows[0].moves[1].gates.find((g) => g.key === "soak")!;
    const soak = m.gates.find((g) => g.key === "soak")!;
    expect(soak).toMatchObject({ mark: "under-way", overridable: true });
    expect(soak.reading).toBe(grid.detail ?? grid.label);
    expect(m.gates.filter((g) => g.mark === "met").every((g) => !g.overridable)).toBe(true);
    // Only the todo waiting on prd for a commit this version carries.
    expect(m.waiting).toEqual([{ todoId: onPrd.id, ref: onPrd.ref, title: "Read the bucket on prd", how: "waits", words: expect.stringContaining("prd") }]);
    // One commit since what prd runs.
    expect(m.carries!.commits.map((c) => [c.sha, c.subject])).toEqual([[v, "FIX-7: a second bucket"]]);
    expect(m.line).toBe(`1 commit since ${baseline.slice(0, 7)}, which prd runs now.`);
  }, SPAWN_HEAVY_BOUND);

  it("offers Override on a delivery its confirming call refused for the soak (AFK-1725)", async () => {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by do", "deliver: prd by do"]);
    const v = land(TF("second"), "A second bucket");
    const s = await evaluateDelivery(product, "stg", v, DO, ops);
    await confirmDelivery(product, s.id, { changeSet: s.changeText, what: "to stg" }, DO, undefined, { world: ops });
    // The confirming call judges the step again and refuses the unmet soak: the usual moment to override.
    const p = await evaluateDelivery(product, "prd", v, DO, ops);
    const out = await confirmDelivery(product, p.id, { changeSet: p.changeText, what: "to prd" }, DO, undefined, { world: ops });
    expect(out.state).toBe("refused");
    expect(out.delivery.judgement).toContain("on its line on Releases");

    const move = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows[0].moves[1];
    expect(move).toMatchObject({ version: v, deliveryId: p.id });
    expect(move.gates.find((g) => g.key === "soak")).toMatchObject({ overridable: true });
    const m = (await readMove(product.id, "chain:infra", 1, { world: world(), ops }))!;
    expect(m).toMatchObject({ version: v, deliveryId: p.id });
    expect(m.gates.find((g) => g.key === "soak")).toMatchObject({ overridable: true });
  });

  it("finds the refused delivery Override acts on behind more newer deliveries than it read before, and its stamp moves with it (AFK-8983)", async () => {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by do", "deliver: prd by do"]);
    const v = land(TF("second"), "A second bucket");
    const s = await evaluateDelivery(product, "stg", v, DO, ops);
    await confirmDelivery(product, s.id, { changeSet: s.changeText, what: "to stg" }, DO, undefined, { world: ops });
    const p = await evaluateDelivery(product, "prd", v, DO, ops);
    expect((await confirmDelivery(product, p.id, { changeSet: p.changeText, what: "to prd" }, DO, undefined, { world: ops })).state).toBe("refused");
    // 25 failed deliveries of another version to prd since, more than the 20 the move read.
    const { connection } = await import("./store/bound/connection");
    await connection.db
      .prepare(
        `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, job, created_at, finished_at)
         SELECT ? || '-' || g, ?, 'prd', 'other', 'failed', '[]', '', 'do', now() + g * interval '1 second', now() + g * interval '1 second'
         FROM generate_series(1, 25) AS g`,
      )
      .run(`newer-${Math.random().toString(36).slice(2)}`, product.id);
    expect(await db.listDeliveries(product.id, { target: "prd", limit: 20 })).not.toContainEqual(expect.objectContaining({ id: p.id }));

    const m = (await readMove(product.id, "chain:infra", 1, { world: world(), ops }))!;
    expect(m).toMatchObject({ version: v, deliveryId: p.id });
    expect(m.gates.find((g) => g.key === "soak")).toMatchObject({ overridable: true });
    // Releases keeps its read while the stamp holds: a change to the refused row, behind the 25, moves it.
    const before = await db.releasesDeliveriesStamp(product.id);
    await connection.db.prepare("UPDATE deliveries SET output = 'read again' WHERE id = ?").run(p.id);
    expect(await db.releasesDeliveriesStamp(product.id)).not.toBe(before);
  });

  it("is read now where no delivery was evaluated, and offers no Override", async () => {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by do", "deliver: prd by do"]);
    const v = land(TF("second"), "A second bucket");
    const s = await evaluateDelivery(product, "stg", v, DO, ops);
    await confirmDelivery(product, s.id, { changeSet: s.changeText, what: "to stg" }, DO, undefined, { world: ops });

    const m = (await readMove(product.id, "chain:infra", 1, { world: world(), ops }))!;
    expect(m).toMatchObject({ version: v, here: null, deliveryId: null, recordedAt: null });
    expect(m.gates.find((g) => g.key === "soak")).toMatchObject({ overridable: false });
    expect(m.line).toBe("prd has run nothing yet, so this is the first version there.");
  });

  it("is null where nothing waits to move", async () => {
    const { product, baseline } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    expect(await readMove(product.id, "chain:infra", 1, { world: world(), ops: policy([]) })).toBeNull();
    expect(await readMove(product.id, "chain:nope", 0, { world: world(), ops: policy([]) })).toBeNull();
  });
});

describe("The move route", () => {
  it("only reads: it answers GET and nothing else", async () => {
    const route = await import("@/app/api/products/[id]/releases/move/route");
    expect(Object.keys(route).filter((k) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(k))).toEqual(["GET"]);
  });
});
