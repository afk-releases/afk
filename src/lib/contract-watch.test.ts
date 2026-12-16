import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * Contracts on an unmanaged product, watched (AFK-2660): a relationship
 * whose provider another team runs names a release ref and the consumer's
 * pin; the sweep reads the provider's mirror and tells the consumer's
 * architect once of a release past the pin; a tag the pattern doesn't
 * match is never a release, and with main only a commit changing the
 * contract counts; the architect's `note_release` records what it found
 * and moves the pin; the card says it.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-contracts-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = {
  ...(await import("./store/bound/amendments")),
  ...(await import("./store/bound/clients")),
  ...(await import("./store/bound/consultations")),
  ...(await import("./store/bound/docs")),
  ...(await import("./store/bound/products")),
  ...(await import("./store/bound/relationships")),
  ...(await import("./store/bound/sessions")),
};
const { architectTools } = await import("./tools/architect");
const { consultTools } = await import("./tools/consultations");
const { settlePendingAmendment } = await import("./amendments");
const { ARCHITECTURE_TITLE } = await import("./domain/sessions");
const { roleWakes } = await import("./role-wakes");

// A consultation's roles are told through the session manager (AFK-2429): here, as a quiet tier records a wake.
vi.spyOn(roleWakes, "tell").mockResolvedValue({ woke: null });
const { connect } = await import("./connections/connect");
const { playRepo, resetTestConnections } = await import("./connections/test-adapter");
const { mirrorProduct } = await import("./mirror");
const { bareRepoPath } = await import("./git-remote");
const { checkRelationshipWrites, globMatches } = await import("./relationships");
const { readReleases, sweepContracts, versionCompare } = await import("./contract-watch");
const { putBackStamp } = await import("./lost-tells");
const { noteReleaseTool } = await import("./tools/note-release");
const { pinWords, cameOutWords } = await import("./contract-words");

const tag = () => Math.random().toString(36).slice(2, 8);
/** Each commit dated by the test's own clock, which a moved Date runs ahead of git's. */
const git = (args: string[], cwd: string) => {
  const at = `${Math.floor(Date.now() / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } }).trim();
};

/** A repo the code host plays: a contract file on `main`, tagged v4.2.0. */
function upstream() {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-contract-upstream-"));
  git(["init", "-q", "-b", "main", dir], dir);
  mkdirSync(path.join(dir, "api"), { recursive: true });
  const write = (file: string, text: string, msg: string) => {
    writeFileSync(path.join(dir, file), text);
    git(["add", "-A"], dir);
    git(["commit", "-q", "-m", msg], dir);
    return git(["rev-parse", "HEAD"], dir);
  };
  write("api/openapi.yaml", "version: 4.2.0\n", "spec 4.2.0");
  git(["tag", "v4.2.0"], dir);
  return { dir, write, tag: (name: string) => git(["tag", name], dir) };
}

/** An unmanaged Payments API mirroring `up`, and a managed checkout of the same client with its architect on. */
async function world(up: { dir: string }) {
  const client = await db.createClient(`Harbour ${tag()}`);
  const repo = `harbour-${tag()}/payments-api`;
  playRepo("github", repo, up.dir);
  const p = await db.createProduct(`Payments ${tag()}`, { managed: false, clientId: client.id });
  await connect((await db.getProduct(p.id))!, { kind: "code", tool: "github", place: repo, public: false, credential: { value: "app: afk-reader" }, lapsesAt: null });
  const payments = (await db.getProduct(p.id))!;
  const checkout = await db.createProduct(`Checkout ${tag()}`, { clientId: client.id });
  await db.setProductRole(checkout.id, "architect", true);
  return { payments, checkout: (await db.getProduct(checkout.id))!, client };
}

/** The mirror sweep's work for the provider of the test under way. */
let providerId = "";
const sweep = async () => void (await mirrorProduct((await db.getProduct(providerId))!));

const context = (...names: string[]) => ["## Context", "```mermaid", "C4Context", ...names.map((n, i) => `  System(s${i}, "${n}", "a product")`), "```"].join("\n");
const run = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(String(await (tools.find((t) => t.name === name) as TextTool).run(args as never)));

/**
 * Record the relationship as checkout's architect does while Payments API
 * has no architect taking questions: consulted on, filed with file_trust,
 * and accepted in the Inbox.
 */
async function recorded(w: Awaited<ReturnType<typeof world>>, release: { ref: "main" | "tags"; pattern?: string }, pin: string) {
  const doc = await db.createDoc({ productId: w.checkout.id, roleJob: "architect" }, ARCHITECTURE_TITLE, context(w.checkout.name));
  await db.setDocAccepted(doc.id, true);
  const session = await db.createSession("product", w.checkout.id, "Architect", "architect");
  const writes = [{ action: "set", provider: w.payments.id, consumer: w.checkout.id, kind: "api", crosses: "Its OpenAPI spec, api/openapi.yaml", contract: "api/openapi.yaml", release, pin }];
  const consulted = await run(consultTools(w.checkout.id, session.id), "consult", { what: "why", relationships: writes });
  expect(consulted.consultation).toBeTruthy();
  const filed = await run(architectTools(w.checkout.id, session.id), "file_trust", {
    title: "What checkout uses from Payments API",
    body: "why",
    old_string: context(w.checkout.name),
    new_string: context(w.checkout.name, w.payments.name),
    relationships: writes,
  });
  const pending = (await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!;
  await settlePendingAmendment(pending.id, "accepted", null, { id: "person-1", name: "Avery" });
  return (await db.relationshipByKey(w.payments.id, w.checkout.id, "api"))!;
}

/** A sweep's world that records whom it told, and with what. */
function telling() {
  const told: { consumerId: string; key: string; text: string; payload: { told: { kind: string; relationship: string; release: string; at: string } } }[] = [];
  return {
    told,
    world: {
      tell: async (consumerId: string, key: string, message: unknown, event: { type: string; payload: unknown }) => {
        told.push({ consumerId, key, text: String(message), payload: event.payload as never });
        return "woke" as const;
      },
    },
  };
}

afterEach(() => resetTestConnections());

describe("versions and globs", () => {
  it("orders tags as git's v:refname does, and matches a glob as for-each-ref does", () => {
    expect(["v4.10.0", "v4.2.0", "v4.9.1"].sort(versionCompare)).toEqual(["v4.2.0", "v4.9.1", "v4.10.0"]);
    expect(globMatches("v*", "v4.3.0")).toBe(true);
    expect(globMatches("v*", "nightly-1")).toBe(false);
    expect(globMatches("release-[0-9]*", "release-12")).toBe(true);
    expect(globMatches("v*", "v1/x")).toBe(false);
  });
});

describe("a relationship's release ref, as drafted", () => {
  it("is refused on a managed provider, without a first pin, with main on a URL contract, and with a pin the pattern doesn't match", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    const base = { action: "set" as const, kind: "api", crosses: "Its spec", contract: "api/openapi.yaml" };
    await expect(checkRelationshipWrites(w.checkout.id, [{ ...base, provider: w.checkout.id, consumer: w.payments.id, release: { ref: "tags", pattern: "v*" }, pin: "v1" }], null)).rejects.toThrow(/is managed/);
    await expect(checkRelationshipWrites(w.payments.id, [{ ...base, provider: w.payments.id, consumer: w.checkout.id, release: { ref: "tags", pattern: "v*" } }], null)).rejects.toThrow(/name the consumer's pin/);
    await expect(
      checkRelationshipWrites(w.payments.id, [{ ...base, contract: "https://example.test/spec", provider: w.payments.id, consumer: w.checkout.id, release: { ref: "main" }, pin: "abcdef1" }], null),
    ).rejects.toThrow(/as a path/);
    await expect(checkRelationshipWrites(w.payments.id, [{ ...base, provider: w.payments.id, consumer: w.checkout.id, release: { ref: "tags", pattern: "v*" }, pin: "4.2.0" }], null)).rejects.toThrow(
      /doesn't match the pattern v\*/,
    );
    const [ok] = await checkRelationshipWrites(w.payments.id, [{ ...base, provider: w.payments.id, consumer: w.checkout.id, release: { ref: "tags", pattern: "v*" }, pin: "v4.2.0" }], null);
    expect(ok).toMatchObject({ release: { repo: "payments-api", ref: "tags", pattern: "v*" }, pin: "v4.2.0" });
  });
});

describe("the contract sweep", () => {
  it("tells the consumer's architect once of a tag past its pin, and never of a tag the pattern doesn't match", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    await recorded(w, { ref: "tags", pattern: "v*" }, "v4.2.0");
    const { told, world: tellWorld } = telling();

    expect(await sweepContracts(new Date(), tellWorld)).toBe(0);
    expect((await db.relationshipByKey(w.payments.id, w.checkout.id, "api"))!.watch).toMatchObject({ newest: "v4.2.0", past: false, wokeFor: null });

    // A tag that doesn't match is never a release.
    up.write("api/openapi.yaml", "version: nightly\n", "nightly");
    up.tag("nightly-43");
    await sweep();
    expect(await sweepContracts(new Date(), tellWorld)).toBe(0);
    expect(told).toHaveLength(0);

    up.write("api/openapi.yaml", "version: 4.3.0\n", "spec 4.3.0");
    up.tag("v4.3.0");
    up.write("README.md", "docs\n", "docs only");
    up.tag("v4.10.0");
    await sweep();
    expect(await sweepContracts(new Date(), tellWorld)).toBe(1);
    expect(told).toHaveLength(1);
    expect(told[0].consumerId).toBe(w.checkout.id);
    expect(told[0].text).toContain("v4.10.0 is the newest release");
    expect(told[0].text).toContain("Released between them: v4.3.0.");
    expect(told[0].text).toContain("The contract, api/openapi.yaml, changed between v4.2.0 and v4.10.0.");
    expect(told[0].payload.told).toMatchObject({ kind: "release", release: "v4.10.0" });

    // A second sweep, with nothing new, tells nobody.
    expect(await sweepContracts(new Date(), tellWorld)).toBe(0);
    expect(told).toHaveLength(1);

    // A restart that ended the woken session before its first turn puts the stamp back, so the next sweep tells again.
    const r = (await db.relationshipByKey(w.payments.id, w.checkout.id, "api"))!;
    await putBackStamp(w.checkout.id, told[0].payload.told as never);
    expect((await db.relationshipById(r.id))!.watch!.wokeFor).toBeNull();
    expect(await sweepContracts(new Date(), tellWorld)).toBe(1);
    expect(told).toHaveLength(2);
  });

  it("keeps no watch read under a release ref an Accept changed mid-sweep, so the next sweep wakes for the new ref", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    const r = await recorded(w, { ref: "tags", pattern: "v*" }, "v4.2.0");
    up.write("api/openapi.yaml", "version: 4.3.0\n", "spec 4.3.0");
    up.tag("v4.3.0");
    await sweep();

    // While the sweep tells of v4.3.0 under v*, an Accept moves the ref to v4.*, whose newest release has the same name.
    const { told, world: tellWorld } = telling();
    const changing = {
      tell: async (...args: Parameters<typeof tellWorld.tell>) => {
        if (told.length === 0) {
          await db.relationshipsArea.applyRelationshipWrites(
            [{ action: "set", providerId: r.providerId, consumerId: r.consumerId, kind: r.kind, crosses: r.crosses, contract: r.contract, evidence: r.evidence, roles: r.roles, release: { repo: r.release!.repo, ref: "tags", pattern: "v4.*" } }],
            w.checkout.id,
            r.amendmentId!,
            null,
          );
        }
        return await tellWorld.tell(...args);
      },
    };
    expect(await sweepContracts(new Date(), changing)).toBe(1);
    const after = (await db.relationshipById(r.id))!;
    expect(after.release).toEqual({ repo: r.release!.repo, ref: "tags", pattern: "v4.*" });
    expect(after.watch).toBeNull();

    expect(await sweepContracts(new Date(), changing)).toBe(1);
    expect(told).toHaveLength(2);
    expect(told[1].payload.told).toMatchObject({ kind: "release", release: "v4.3.0" });
    expect((await db.relationshipById(r.id))!.watch).toMatchObject({ newest: "v4.3.0", wokeFor: "v4.3.0" });
  });

  it("with main as the release ref, counts only a commit that changes the contract", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    const pin = git(["rev-parse", "HEAD"], up.dir);
    await recorded(w, { ref: "main" }, pin.slice(0, 7));
    const { told, world: tellWorld } = telling();

    up.write("README.md", "docs\n", "docs only");
    await sweep();
    expect(await sweepContracts(new Date(), tellWorld)).toBe(0);
    expect((await db.relationshipByKey(w.payments.id, w.checkout.id, "api"))!.watch).toMatchObject({ newest: pin, past: false });

    const changed = up.write("api/openapi.yaml", "version: 4.3.0\n", "spec 4.3.0");
    up.write("README.md", "more docs\n", "more docs");
    await sweep();
    expect(await sweepContracts(new Date(), tellWorld)).toBe(1);
    expect(told[0].text).toContain(`${changed.slice(0, 7)} is the newest release, a commit on its default branch that changes api/openapi.yaml`);
    expect(await sweepContracts(new Date(), tellWorld)).toBe(0);
    expect(told).toHaveLength(1);
  });

  it("reads no release from a mirror that holds no fetch (AFK-14252)", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    await recorded(w, { ref: "tags", pattern: "v*" }, "v4.2.0");
    up.write("api/openapi.yaml", "version: 4.3.0\n", "spec 4.3.0");
    up.tag("v4.3.0");
    await sweep();
    // The mirror's state gone, as before its first fetch: it holds nothing to read.
    rmSync(path.join(path.dirname(bareRepoPath(w.payments.slug, "payments-api")), "payments-api.mirror.json"));
    const { told, world: tellWorld } = telling();
    expect(await sweepContracts(new Date(), tellWorld)).toBe(0);
    expect(told).toHaveLength(0);
  });

  it("reads nothing as a release where no tag matches", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    expect(await readReleases(bareRepoPath(w.payments.slug, "payments-api"), { repo: "payments-api", ref: "tags", pattern: "release-*" }, "release-1", "api/openapi.yaml")).toBeNull();
  });
});

describe("note_release", () => {

  it("records what the consumer's architect found, and moves the pin only on a commit and file that show the release", async () => {
    const up = upstream();
    const w = await world(up);
    providerId = w.payments.id;
    await sweep();
    const r = await recorded(w, { ref: "tags", pattern: "v*" }, "v4.2.0");
    up.write("api/openapi.yaml", "version: 4.3.0\n", "spec 4.3.0");
    up.tag("v4.3.0");
    await sweep();
    await sweepContracts(new Date(), telling().world);

    // checkout's own repo, on afk's remote, with a lockfile naming the release.
    await db.createProductRepo(w.checkout.id, "web", { autoPush: false });
    const bare = bareRepoPath(w.checkout.slug, "web");
    mkdirSync(bare, { recursive: true });
    git(["init", "-q", "--bare", bare], bare);
    const work = mkdtempSync(path.join(tmpdir(), "afk-contract-checkout-"));
    git(["init", "-q", "-b", "main", work], work);
    writeFileSync(path.join(work, "package.json"), '{ "payments-api": "4.2.0" }\n');
    git(["add", "-A"], work);
    git(["commit", "-q", "-m", "on 4.2.0"], work);
    const old = git(["rev-parse", "HEAD"], work);
    writeFileSync(path.join(work, "package.json"), '{ "payments-api": "4.3.0" }\n');
    git(["commit", "-qam", "on 4.3.0"], work);
    const now = git(["rev-parse", "HEAD"], work);
    git(["push", "-q", bare, "main"], work);

    const tool = [noteReleaseTool(w.checkout.id)];
    await run(tool, "note_release", { provider: w.payments.name, release: "v4.3.0", finding: "found nothing to change" });
    let after = (await db.relationshipById(r.id))!;
    expect(after.releaseRead).toMatchObject({ release: "v4.3.0", finding: "found nothing to change" });
    expect(after.pin!.release).toBe("v4.2.0");
    expect(pinWords({ consumer: "checkout", release: after.release!, pin: after.pin!, watch: after.watch, releaseRead: after.releaseRead, now: new Date() })).toBe(
      "checkout is on v4.2.0. v4.3.0 came out today, and the checkout architect found nothing to change.",
    );

    await expect(run(tool, "note_release", { provider: w.payments.name, release: "nightly-1", finding: "x" })).rejects.toThrow(/doesn't match v\*/);
    await expect(run(tool, "note_release", { provider: w.payments.name, release: "v4.3.0", pin: { commit: old, file: "package.json" } })).rejects.toThrow(/doesn't mention 4.3.0/);
    await run(tool, "note_release", { provider: w.payments.name, release: "v4.3.0", pin: { commit: now, file: "package.json" } });
    after = (await db.relationshipById(r.id))!;
    expect(after.pin).toMatchObject({ release: "v4.3.0", commit: now, file: "package.json" });
    expect(pinWords({ consumer: "checkout", release: after.release!, pin: after.pin!, watch: after.watch, releaseRead: after.releaseRead, now: new Date() })).toBe("checkout is on v4.3.0, the newest release.");
  });
});

describe("the card's words", () => {
  it("say when a release came out, and that the architect hasn't been told or is reading it", () => {
    const now = new Date("2026-11-12T10:00:00");
    expect(cameOutWords(new Date("2026-11-10T09:00:00").toISOString(), now)).toBe("on Tuesday");
    expect(cameOutWords(new Date("2026-10-02T09:00:00").toISOString(), now)).toBe("on 2 Oct");
    const base = { consumer: "checkout", release: { repo: "payments-api", ref: "tags" as const, pattern: "v*" }, pin: { release: "v4.2.0", commit: null, file: null, at: new Date("2026-11-01T00:00:00").toISOString() }, now };
    const watch = { newest: "v4.3.0", newestAt: new Date("2026-11-10T09:00:00").toISOString(), between: [], past: true, contractChanged: true, wokeFor: "v4.3.0", wokeAt: new Date("2026-11-10T09:05:00").toISOString() };
    expect(pinWords({ ...base, watch, releaseRead: null })).toBe("checkout is on v4.2.0. v4.3.0 came out on Tuesday, and the checkout architect is reading it.");
    expect(pinWords({ ...base, watch: { ...watch, wokeFor: null }, releaseRead: null })).toBe("checkout is on v4.2.0. v4.3.0 came out on Tuesday, and the checkout architect hasn't been told yet.");
    expect(pinWords({ ...base, watch: null, releaseRead: null })).toBe("checkout is on v4.2.0.");
  });
});
