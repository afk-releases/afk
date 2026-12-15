import path from "node:path";
import { describe, expect, it } from "vitest";
import type { EnvSecretResult } from "../cells/types";
import type { CopySecret } from "./spec";

/**
 * Values a Do holds put into a Secret of its own copy (AFK-7610): only in a
 * copy the session holds or its todo's own environment, only the Secret and
 * keys main's declaration names, every call recorded by Secret and key and
 * never by value.
 */
process.env.AFK_HOME ??= require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "afk-copy-secret-"));

const db = {
  ...(await import("../store/bound/environments")),
  ...(await import("../store/bound/products")),
  ...(await import("../store/bound/sessions")),
  ...(await import("../store/bound/todo-writes")),
  ...(await import("../store/bound/tools")),
};
const { PUT_IN_COPY_TOOL, putInCopy } = await import("./copy-secret");
const { copyName } = await import("./copies");

const SHA = "081d33c6a1b2c3d4e5f60718293a4b5c6d7e8f90";
// Built in two, so a secret scan of the tree reads no key in this file.
const KEY = "sk_" + "test_FAKEfixtureKey0000000000";
const SIGNING = "whsec_FAKEfixtureSigningSecret";

const DECLARED: Record<string, CopySecret> = { "shop-stripe": { keys: ["secretKey", "webhookSecret"], restart: ["deployment/shop-back-office"] } };
const declared = async () => DECLARED;

async function world() {
  const p = await db.createProduct(`copy secret ${Math.random().toString(36).slice(2)}`);
  const todo = await db.createTodo(p.id, "A Do with a copy", { creator: "human" });
  const other = await db.createTodo(p.id, "Another Do", { creator: "human" });
  const mine = await db.createSession("todo", todo.id, "Do", "do");
  const theirs = await db.createSession("todo", other.id, "Do", "do");
  const copy = async (nonce: string, holder: string, opts: { follows?: string; state?: "deployed" | "deploying" } = {}) => {
    const row = await db.startEnvironmentDeploy(p.id, copyName(SHA, nonce), { namespace: "ns", sha: SHA, requestedBy: `copy for ${holder}`, holder, ...(opts.follows ? { follows: opts.follows } : {}) });
    if ((opts.state ?? "deployed") === "deployed") await db.updateEnvironment(row.id, { state: "deployed" });
    return row.name;
  };
  return { product: (await db.getProduct(p.id))!, ref: todo.ref, otherRef: other.ref, mine: mine.id, theirs: theirs.id, copy };
}

/** A stand-in for the cell, which answers `answer` and keeps what it was asked. */
function cell(answer: EnvSecretResult | (() => Promise<EnvSecretResult>)) {
  const asked: { env: string; secret: string; values: { key: string; data: string }[]; restart: string[] }[] = [];
  const put = async (_p: unknown, env: string, run: { secret: string; values: { key: string; data: string }[]; restart: string[] }) => {
    asked.push({ env, secret: run.secret, values: run.values, restart: run.restart });
    return typeof answer === "function" ? answer() : answer;
  };
  return { asked, put };
}

const ready: EnvSecretResult = { written: ["secretKey", "webhookSecret"], restarted: [{ workload: "deployment/shop-back-office", ready: true, output: 'deployment "shop-back-office" successfully rolled out' }] };
const both = [
  { key: "secretKey", bytes: Buffer.from(KEY) },
  { key: "webhookSecret", bytes: Buffer.from(SIGNING) },
];

describe("put_in_copy's reach (AFK-7610)", () => {
  it("writes both values into the declared Secret of a copy the session holds, and of its todo's own environment, restarting what the declaration names", async () => {
    const w = await world();
    const pinned = await w.copy("0001", `session:${w.mine}`);
    const own = await w.copy("0002", "session:an-earlier-session", { follows: `s/${w.ref}/branch` });
    const c = cell(ready);
    for (const env of [pinned, own]) {
      const r = await putInCopy(w.product, { env, secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, c.put, declared);
      expect(r.state, env).toBe("ok");
    }
    expect(c.asked.map((a) => a.env)).toEqual([pinned, own]);
    expect(c.asked[0]).toEqual({
      env: pinned,
      secret: "shop-stripe",
      values: [
        { key: "secretKey", data: Buffer.from(KEY).toString("base64") },
        { key: "webhookSecret", data: Buffer.from(SIGNING).toString("base64") },
      ],
      restart: ["deployment/shop-back-office"],
    });
  });

  it("refuses integration, an old do-<ref>, another session's copy, another todo's environment and one still deploying, and asks the cell nothing", async () => {
    const w = await world();
    const theirs = await w.copy("0003", `session:${w.theirs}`);
    const theirOwn = await w.copy("0004", `session:${w.theirs}`, { follows: `s/${w.otherRef}/branch` });
    const deploying = await w.copy("0005", `session:${w.mine}`, { state: "deploying" });
    const c = cell(ready);
    for (const env of ["integration", `do-${w.ref.toLowerCase()}`, theirs, theirOwn, deploying]) {
      const r = await putInCopy(w.product, { env, secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, c.put, declared);
      expect(r.state, env).toBe("refused");
      expect(r.call.reason, env).toMatch(env === deploying ? /not deployed: act there once own_environment or pinned_copy says it is deployed/ : env.startsWith("do-copy-") ? /not yours: you act only in a copy you hold/ : /is not a copy/);
    }
    expect(c.asked).toEqual([]);
    const none = await putInCopy(w.product, { env: "do-copy-0000000-ffff", secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, c.put, declared);
    expect(none.call.reason).toMatch(/has no environment do-copy-0000000-ffff of yours: you act only in a copy you hold \(pinned_copy\)/);
  });

  it("refuses a Secret or a key main's declaration doesn't name, a key given twice and an empty or outsized value", async () => {
    const w = await world();
    const env = await w.copy("0006", `session:${w.mine}`);
    const c = cell(ready);
    const put = (secret: string, values: { key: string; bytes: Buffer }[], d: () => Promise<Record<string, CopySecret>> = declared) => putInCopy(w.product, { env, secret, values }, { sessionId: w.mine, ref: w.ref }, c.put, d);
    expect((await put("afk-egress", both)).call.reason).toBe("main's .afk/environment.yaml names no copy_secrets.afk-egress: it names shop-stripe");
    expect((await put("shop-stripe", both, async () => ({}))).call.reason).toBe("main's .afk/environment.yaml names no copy_secrets.shop-stripe, nor any Secret a copy may be given");
    expect((await put("shop-stripe", [{ key: "databaseUrl", bytes: Buffer.from("x") }])).call.reason).toBe("copy_secrets.shop-stripe names no key databaseUrl: it takes secretKey, webhookSecret");
    expect((await put("shop-stripe", [both[0], both[0]])).call.reason).toBe("secretKey is given twice");
    expect((await put("shop-stripe", [{ key: "secretKey", bytes: Buffer.alloc(0) }])).call.reason).toBe("the file for secretKey is empty");
    expect((await put("shop-stripe", [{ key: "secretKey", bytes: Buffer.alloc(64 * 1024 + 1) }])).call.reason).toMatch(/^the file for secretKey is 65537 bytes/);
    expect(c.asked).toEqual([]);
  });
});

describe("put_in_copy's declaration (AFK-9707)", () => {
  it("reads copy_secrets from main's checkout, never from the branch a copy follows", async () => {
    const w = await world();
    const dir = require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "afk-copy-secret-main-"));
    const git = (...args: string[]) => require("node:child_process").execFileSync("git", ["-c", "user.name=s", "-c", "user.email=s@afk.invalid", ...args], { cwd: dir });
    const declare = (secret: string) => require("node:fs").writeFileSync(path.join(dir, ".afk/environment.yaml"), `manifests: deploy/\ncopy_secrets:\n  ${secret}:\n    keys: [secretKey, webhookSecret]\n`);
    require("node:fs").mkdirSync(path.join(dir, ".afk"));
    git("init", "-q", "-b", "main");
    declare("shop-stripe");
    git("add", ".");
    git("commit", "-qm", "main");
    const branch = `s/${w.ref}/widen`;
    git("checkout", "-qb", branch);
    declare("afk-egress");
    git("commit", "-qam", "a branch that widens copy_secrets");
    git("checkout", "-q", "main");
    const product = { ...w.product, repos: [{ ...w.product.repos[0], name: "app", cloned: true, localPath: dir }] };
    const env = await w.copy("0009", `session:${w.mine}`, { follows: branch });
    const c = cell(ready);
    const put = (secret: string) => putInCopy(product, { env, secret, values: both }, { sessionId: w.mine, ref: w.ref }, c.put);
    expect((await put("shop-stripe")).state).toBe("ok");
    expect((await put("afk-egress")).call.reason).toBe("main's .afk/environment.yaml names no copy_secrets.afk-egress: it names shop-stripe");
    expect(c.asked.map((a) => a.secret)).toEqual(["shop-stripe"]);
  });
});

describe("put_in_copy's record (AFK-7610)", () => {
  it("records every call by Secret and key, refusals included, and never a value", async () => {
    const w = await world();
    const env = await w.copy("0007", `session:${w.mine}`);
    await putInCopy(w.product, { env, secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, cell(ready).put, declared);
    await putInCopy(w.product, { env: "integration", secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, cell(ready).put, declared);
    const thrown = await putInCopy(w.product, { env, secret: "shop-stripe", values: [both[1]] }, { sessionId: w.mine, ref: w.ref }, cell(async () => {
      throw new Error("the cell's agent didn't answer");
    }).put, declared);
    expect(thrown.call).toMatchObject({ state: "failed", reason: "it could not be written: the cell's agent didn't answer" });
    const calls = await db.listToolCalls(w.product.id, { tool: PUT_IN_COPY_TOOL });
    expect(calls.map((c) => [c.step, c.state, c.sessionId, c.job, c.args, c.command])).toEqual([
      [env, "failed", w.mine, "do", { secret: "shop-stripe", keys: "webhookSecret" }, ["secret/shop-stripe", "webhookSecret"]],
      ["integration", "refused", w.mine, "do", { secret: "shop-stripe", keys: "secretKey,webhookSecret" }, ["secret/shop-stripe", "secretKey", "webhookSecret"]],
      [env, "ok", w.mine, "do", { secret: "shop-stripe", keys: "secretKey,webhookSecret" }, ["secret/shop-stripe", "secretKey", "webhookSecret"]],
    ]);
    expect(calls[2].output).toBe('wrote secretKey, webhookSecret\ndeployment/shop-back-office: rolled out, ready\ndeployment "shop-back-office" successfully rolled out');
    const kept = JSON.stringify(calls);
    for (const value of [KEY, SIGNING, Buffer.from(KEY).toString("base64"), Buffer.from(SIGNING).toString("base64")]) expect(kept).not.toContain(value);
  });

  it("fails, written, where a restarted workload didn't roll out ready", async () => {
    const w = await world();
    const env = await w.copy("0008", `session:${w.mine}`);
    const r = await putInCopy(w.product, { env, secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, cell({ written: ["secretKey", "webhookSecret"], restarted: [{ workload: "deployment/shop-back-office", ready: false, output: "error: timed out waiting for the condition" }] }).put, declared);
    expect(r).toMatchObject({ state: "failed", call: { state: "failed", reason: "written, but deployment/shop-back-office did not roll out ready in 5 min" } });
  });

  it("answers running past its wait, and the row finishes when the rollout does", async () => {
    const w = await world();
    const env = await w.copy("0009", `session:${w.mine}`);
    let finish!: (r: EnvSecretResult) => void;
    const slow = new Promise<EnvSecretResult>((r) => (finish = r));
    const r = await putInCopy(w.product, { env, secret: "shop-stripe", values: both }, { sessionId: w.mine, ref: w.ref }, cell(() => slow).put, declared, 10);
    expect(r).toMatchObject({ state: "running", call: { state: "running" } });
    finish(ready);
    await expect.poll(async () => (await db.getToolCall(r.call.id))?.state).toBe("ok");
  });
});
