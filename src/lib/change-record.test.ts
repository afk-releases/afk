import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BY_HUMAN } from "./domain/todos";

/**
 * The record of changes (AFK-3776), on real git: each change landed or
 * delivered in a month, joined to its todo, decisions, policy, checks,
 * Verify rounds, and the deliveries that carried it with their release
 * Verify, as the `verified` and `range` gates read a delivery's range.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-change-record-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/range-reviews")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { monthWindow } = await import("./audit");
const { changeRecord, readChangeRecord } = await import("./change-record");
const { connection } = await import("./store/bound/connection");
const { recordChunks } = await import("./change-record-builds");
const { makeRules, redactValue } = await import("./redaction");
const { changeRecordHtml, CHANGE_RECORD_CSP } = await import("./change-record-html");
const { macPerson } = await import("./people");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, message: string): string {
  writeFileSync(path.join(cwd, "file.txt"), `${message}\n`);
  git(cwd, "add", "file.txt");
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const TAKEN = { name: "Admin", as: "Admin", source: "the hub's chart" };

/**
 * A product whose repo `app` has three changes landed by Dos on their todos,
 * each through its checks and a Verify pass, and a target `stg` in a chain
 * from the repo's first commit.
 */
async function world() {
  const p = await db.createProduct(`shop ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const base = commit(repo.localPath, "First commit");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  const policy = await db.createDoc({ productId: p.id, roleJob: "ops_manager" }, "Ops policy", "deliver: stg by do");
  const accepted = new Date(Date.now() - 60_000).toISOString();
  await db.recordDecision({
    person: null,
    personName: "Owner",
    asRole: "Admin",
    asSource: "the hub's chart",
    kind: "acceptance",
    verdict: null,
    what: "Accepted the Ops policy",
    on: null,
    clientId: null,
    productId: p.id,
    gate: null,
    group: null,
    policyDocId: policy.id,
    policyAcceptedAt: accepted,
  });
  await db.putDeliveryTarget(p.id, "stg", {
    kind: "kubernetes",
    pointer: { repo: "app", branch: "stg" },
    sync: { by: "afk", context: "colima", namespace: "app-stg", credential: null },
    registry: null,
    config: null,
    migrations: null,
    health: null,
  });
  await db.putDeliveryChain(p.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "app", base);

  /** A todo, a Do's change on it landed through checks and a Verify pass, and a person's answer on it. */
  const land = async (title: string) => {
    // A minute after the last, so the changes land in order on the frozen clock.
    vi.setSystemTime(Date.now() + 60_000);
    const todo = await db.createTodo(p.id, title, BY_HUMAN, `Why ${title}, in the todo's words <script>alert(1)</script>`);
    const sha = commit(repo.localPath, `${title}\n\nAfk-Todo: ${todo.ref}`);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    const v = await db.createVerification({
      productId: p.id, todoId: todo.id, doSessionId: "do", repoName: "app", branch: "b", headSha: sha,
      patchId: "p", messagesId: "m", round: 1, proof: `ran the tests of ${title}`, disputes: [], rulings: [],
    });
    await db.startVerification(v.id, "verify");
    await db.endVerification(v.id, "passed", [], null);
    const landing = await db.createLanding({ productId: p.id, repoName: "app", sessionId: "do", ref: todo.ref, branch: "b", headSha: sha, verificationId: v.id });
    const check = await db.startCheckRun({ productId: p.id, repoName: "app", landingId: landing.id, name: "suite", trigger: "land", sha });
    await db.finishCheckRun(check.id, "passed", "the suite's whole output");
    await db.updateLanding(landing.id, { state: "landed", landedSha: sha });
    await db.recordDecision({
      person: null, personName: "Pat", asRole: "Owner of the work", asSource: "its owner", kind: "answer", verdict: null,
      what: `Answered a question on ${todo.ref}`, on: todo.ref, clientId: null, productId: p.id, gate: null, group: null,
      policyDocId: policy.id, policyAcceptedAt: accepted,
    });
    return { todo, sha, verification: v.id, landing: landing.id };
  };

  /** A delivery to stg of `version`, finished at `at`, with a release Verify that passed its range. */
  const deliver = async (version: string, at: string, from: string) => {
    const d = await db.recordEvaluation({ productId: p.id, target: "stg", version, changes: [], changeText: "", pins: {}, sessionId: "ops", job: "ops_manager" });
    await db.updateDelivery(d.id, {
      state: "delivered",
      finishedAt: at,
      confirmedAt: at,
      judgement: "deliver: stg by do",
      evidence: [{ key: "range", label: "range review: a release Verify passed 2 commits", met: true, overridable: true }],
    });
    const review = await db.createRangeReview({ productId: p.id, chain: "app", target: "stg", ranges: [{ repo: "app", from, to: version, commits: 2 }], askedBy: null });
    await db.startRangeReviewRow(review.id, "release-verify");
    await db.endRangeReview(review.id, "passed", [], "read together");
    return { delivery: d.id, review: review.id };
  };
  return { product, base, land, deliver, policy, accepted };
}

const nextMonth = (now = new Date()) => monthWindow(`${now.getUTCFullYear() + (now.getUTCMonth() === 11 ? 1 : 0)}-${String(((now.getUTCMonth() + 1) % 12) + 1).padStart(2, "0")}`);

describe("the record of changes", () => {
  // Noon on the 15th of this month, so the fixtures and monthWindow(null) never straddle a month's end.
  beforeEach(() => {
    const now = new Date();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15, 12) });
  });
  afterEach(() => vi.useRealTimers());

  it("joins each change landed in the month to its todo, decisions, policy, checks, Verify and the first delivery that carried it", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    const b = await w.land("AFK-3 Refund orders");
    const c = await w.land("AFK-4 Not delivered yet");
    const later = nextMonth();
    const at = new Date(Date.parse(later.since) + 86_400_000).toISOString();
    const d1 = await w.deliver(b.sha, at, w.base);
    // A second delivery of the same target carries only what's new since the first.
    await w.deliver(c.sha, new Date(Date.parse(at) + 3_600_000).toISOString(), b.sha);

    const r = await changeRecord(w.product, monthWindow(null), TAKEN);
    expect(r.changes.map((x) => x.ref)).toEqual([a.todo.ref, b.todo.ref, c.todo.ref]);
    const first = r.changes[0];
    expect(first).toMatchObject({
      repo: "app",
      landedInMonth: true,
      deliveredInMonth: false,
      todo: { ref: a.todo.ref, title: "AFK-2 Take orders", state: "open", creator: "human" },
      landing: { id: a.landing, landedSha: a.sha, branch: "b" },
      licensedBy: { docId: w.policy.id, title: "Ops policy", acceptedAt: w.accepted },
      checks: [{ name: "suite", state: "passed" }],
      verify: { passed: a.verification, rounds: [{ id: a.verification, round: 1, state: "passed", proof: "ran the tests of AFK-2 Take orders" }] },
    });
    expect(first.decisions).toEqual([expect.objectContaining({ who: "Pat", as: "Owner of the work", kind: "answer", policy: w.policy.id })]);
    // A check's output is left out.
    expect(JSON.stringify(first.checks)).not.toContain("whole output");
    // a and b reached stg by the first delivery; c by the second, after the month.
    expect(first.deliveries).toEqual([
      expect.objectContaining({ target: "stg", by: "repo", id: d1.delivery, version: b.sha, judgement: "deliver: stg by do", releaseVerify: expect.objectContaining({ id: d1.review, state: "passed" }) }),
    ]);
    expect(r.changes[1].deliveries.map((d) => d.id)).toEqual([d1.delivery]);
    expect(r.changes[2].deliveries.map((d) => d.version)).toEqual([c.sha]);
    expect(r.acceptances).toEqual([expect.objectContaining({ kind: "acceptance", policy: w.policy.id })]);
    expect(r.unread).toEqual([]);
    const html = changeRecordHtml(r);
    expect(html).toContain("<p>3 changes, 3 carried by a delivery so far.</p>");
    expect(html).toContain(`(2 commits)`);
  });

  it("keeps every run of a change's landing, each with the commit it ran on and whether its attempt was set aside (AFK-8241)", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    // Its first attempt ran `suite` on a base that moved, and failed; the lander set it aside and checked again on its own commit.
    const moved = "e".repeat(40);
    const early = await db.startCheckRun({ productId: w.product.id, repoName: "app", landingId: a.landing, name: "suite", trigger: "land", sha: moved });
    await db.finishCheckRun(early.id, "failed", "red");
    await db.updateLanding(a.landing, { result: { checkedOn: { sha: a.sha }, checkedAgain: [{ shas: [moved], carried: [], moved: null }] } });

    const r = await changeRecord(w.product, monthWindow(null), TAKEN);
    expect(r.format).toBe("afk change record 1");
    expect(r.changes[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "suite", state: "passed", sha: a.sha, setAside: false }),
        expect.objectContaining({ name: "suite", state: "failed", sha: moved, setAside: true }),
      ]),
    );
    expect(r.changes[0].checks).toHaveLength(2);
    const html = changeRecordHtml(r);
    expect(html).toContain("<th>Commit</th>");
    expect(html).toContain(`<code title="${moved}">${moved.slice(0, 7)}</code> · attempt set aside</td><td>failed</td>`);
    expect(html).toContain(`<code title="${a.sha}">${a.sha.slice(0, 7)}</code></td><td>passed</td>`);
  });

  it("keeps the lander's scan of the commit a hand-back landed as the landing's own, never set aside (AFK-10645)", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    // As landing b0692431: its checks ran on `checked`, handed back a file, and the lander landed and scanned the commit it made.
    const checked = "c".repeat(40);
    await db.updateLanding(a.landing, { result: { checkedOn: { sha: checked } } });
    const scan = await db.startCheckRun({ productId: w.product.id, repoName: "app", landingId: a.landing, name: "secrets", trigger: "land", sha: a.sha });
    await db.finishCheckRun(scan.id, "passed", null);

    const r = await changeRecord(w.product, monthWindow(null), TAKEN);
    expect(r.changes[0].landing.landedSha).toBe(a.sha);
    expect(r.changes[0].checks).toEqual(expect.arrayContaining([expect.objectContaining({ name: "secrets", sha: a.sha, setAside: false })]));
    expect(r.changes[0].checks.filter((c) => c.setAside)).toEqual([]);
  });

  it("holds a change landed before the month that a delivery in it carried, marked delivered and not landed", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    const later = nextMonth();
    await w.deliver(a.sha, new Date(Date.parse(later.since) + 86_400_000).toISOString(), w.base);
    const r = await changeRecord(w.product, later, TAKEN);
    expect(r.changes.map((x) => [x.ref, x.landedInMonth, x.deliveredInMonth])).toEqual([[a.todo.ref, false, true]]);
  });

  it("says a change no delivery has carried is not delivered yet, and holds nothing outside its month", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    const r = await changeRecord(w.product, monthWindow(null), TAKEN);
    expect(r.changes).toEqual([expect.objectContaining({ ref: a.todo.ref, landedInMonth: true, deliveredInMonth: false, deliveries: [] })]);
    expect((await changeRecord(w.product, nextMonth(), TAKEN)).changes).toEqual([]);
    const html = changeRecordHtml(r);
    expect(html).toContain("Not delivered yet.");
    // One change reads singular, and a commit as its short hash with the whole one in its title.
    expect(html).toContain("<p>1 change, 0 carried by a delivery so far.</p>");
    expect(html).toContain(`<code title="${a.sha}">${a.sha.slice(0, 7)}</code>`);
    expect(html).not.toContain(a.sha.slice(0, 8) + "<");
  });

  it("names a delivery's accepter only where they hold a role reaching the product, as History does (AFK-9737)", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    const b = await w.land("AFK-3 Refund orders");
    const at = new Date(Date.parse(nextMonth().since) + 86_400_000).toISOString();
    const first = await w.deliver(a.sha, at, w.base);
    const second = await w.deliver(b.sha, new Date(Date.parse(at) + 3_600_000).toISOString(), a.sha);
    // Off a hub, the Mac's person holds every role; a person with no role reaching the product reads as nobody named.
    const me = await macPerson();
    await db.updateDelivery(first.delivery, { acceptedAt: at, acceptedBy: me });
    await db.updateDelivery(second.delivery, { acceptedAt: at, acceptedBy: { id: "p-no-role", name: "Sam Gone" } });
    const r = await changeRecord(w.product, nextMonth(), TAKEN);
    expect(r.changes.map((c) => c.deliveries[0].acceptedBy)).toEqual([me.name, null]);
    expect(JSON.stringify(r)).not.toContain("Sam Gone");
    const html = changeRecordHtml(r);
    expect(html).toContain(`${me.name} approved it in the Inbox`);
    expect(html).toContain("a person approved it in the Inbox");
    expect(html).not.toContain("Sam Gone");
  });

  it("shows the criteria map a round was asked with before AFK-15346, in the criteria's order, and none on a round without one", async () => {
    const w = await world();
    const a = await w.land("AFK-2 Take orders");
    await w.land("AFK-3 Refund orders");
    // As a round the ask still took a map for wrote it: no ask writes one now.
    const map = [2, 1].map((n) => ({ n, shownBy: `orders.test.ts: case ${n}`, atBase: `case ${n} failed` }));
    await connection.db.prepare("UPDATE verifications SET criteria = ?::jsonb WHERE id = ?").run(JSON.stringify(map), a.verification);
    const r = await changeRecord(w.product, monthWindow(null), TAKEN);
    expect(r.changes.map((c) => c.verify.rounds[0].criteria)).toEqual([map, []]);
    const html = changeRecordHtml(r);
    expect(html.match(/<p>Its criteria map:<\/p><pre>[^<]*<\/pre>/g)).toEqual([
      "<p>Its criteria map:</p><pre>1. shown by: orders.test.ts: case 1 — at the base: case 1 failed\n2. shown by: orders.test.ts: case 2 — at the base: case 2 failed</pre>",
    ]);
  });

  it("renders a page that escapes every value and lets nothing run", async () => {
    const w = await world();
    await w.land("AFK-2 Take orders");
    const html = changeRecordHtml(await changeRecord(w.product, monthWindow(null), TAKEN));
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${CHANGE_RECORD_CSP.replace(/'/g, "&#39;")}">`);
    expect(CHANGE_RECORD_CSP).toMatch(/^default-src 'none'/);
  });

  it("is written a change at a time exactly as the whole record reads, as JSON and as a page (AFK-5444)", async () => {
    const w = await world();
    await w.land("AFK-2 Take orders");
    await w.land("AFK-3 Refund orders");
    const rules = makeRules([]);
    const whole = redactValue(await changeRecord(w.product, monthWindow(null), TAKEN), rules).value;
    const text = async (format: "json" | "html") => {
      let out = "";
      for await (const chunk of recordChunks(await readChangeRecord(w.product, monthWindow(null), TAKEN), format, rules)) out += chunk;
      return out.replace(/"takenAt": "[^"]+"|Taken [\d-]+ [\d:]+ UTC/g, "TAKEN");
    };
    const steady = (t: string) => t.replace(/"takenAt": "[^"]+"|Taken [\d-]+ [\d:]+ UTC/g, "TAKEN");
    expect(await text("json")).toBe(steady(JSON.stringify(whole, null, 2)));
    expect(await text("html")).toBe(steady(changeRecordHtml(whole)));
  });
});

describe("the record's acceptances past 10,000 (AFK-8984)", () => {
  it("holds every acceptance up to the month's end, past the 10,000 it once read", async () => {
    const p = await db.createProduct(`accepting ${Math.random().toString(36).slice(2)}`);
    const n = 10_050;
    await connection.db
      .prepare(
        `INSERT INTO audit_decisions (id, at, person_id, person_name, as_role, as_source, kind, verdict, what, on_ref, client_id, product_id, gate, approver_group, policy_doc_id, policy_accepted_at)
         SELECT 'acc-' || ? || '-' || i, now() - i * interval '1 second', 'p-sam', 'Sam', 'Admin', 'the hub''s chart', 'acceptance', NULL, 'Accepted ' || i, NULL, NULL, ?, NULL, NULL, NULL, NULL
           FROM generate_series(1, ?) AS i`,
      )
      .run(p.id, p.id, n);
    const r = await changeRecord((await db.getProduct(p.id))!, monthWindow(null), TAKEN);
    expect(r.acceptances).toHaveLength(n);
    // Oldest first, as the record reads them.
    expect(r.acceptances[0].what).toBe(`Accepted ${n}`);
    expect(r.acceptances.at(-1)!.what).toBe("Accepted 1");
  });
});
