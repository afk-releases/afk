import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * `record_verify`'s minor notes on a change Verify's round (AFK-10568): a
 * pass whose minor note names a rule whose statement sends a change back
 * however small is refused, in words saying to send it back with the note as
 * a finding, and nothing is recorded; a pass whose notes name another rule,
 * or none, is recorded with the notes folded into its `note`.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-minor-notes-"));
  process.env.AFK_HOME = home;
  return { home };
});

/** A write run in the middle of `policyDocsFor`, after `recordVerify` read the round's refused rules: the race a parallel call makes (AFK-13126). */
const between = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>) }));
vi.mock("./store/bound/docs", async (importOriginal) => {
  const real = await importOriginal<typeof import("./store/bound/docs")>();
  return {
    ...real,
    policyDocsFor: async (...args: Parameters<typeof real.policyDocsFor>) => {
      const run = between.run;
      between.run = null;
      if (run) await run();
      return real.policyDocsFor(...args);
    },
  };
});

const db = { ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")) };
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify } = await import("./verify");
const { verifyTools } = await import("./tools/verify");
const { cpSync } = await import("node:fs");

/** No gitleaks or code-health reading before the round: these cases are about what the round records (AFK-3541). */
const noScan = async () => null;

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const STANDARD = [
  "## What a Verify reads every change for",
  "",
  "### 2.2 A test that would fail without it",
  "",
  "> Each behaviour a change adds has a test that fails without it, or the change goes back, however small the missing case.",
  "",
  "### 2.4 A log line names its place",
  "",
  "> A log line names where it was written, or the change goes back, however small the line.",
  "",
  "### 2.3 Names are plain",
  "",
  "> A name says what it holds.",
  "",
  "## Pages",
  "",
  "Applies to: `src/app/**`",
  "",
  "### 5.1 A page reads its own",
  "",
  "> A page reads what it shows.",
].join("\n");

/** The repo every world starts from, committed once per file and copied in, so a world spends no spawns on the seed. */
let seeded: string | undefined;
function seed(): string {
  if (seeded) return seeded;
  const dir = path.join(sandbox.home, "seed");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "hi\n");
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "init");
  return (seeded = dir);
}

/** A product with the standard above, a Do's todo, its branch pushed and a change Verify's round started on it. */
async function aRound() {
  const p = await db.createProduct(`minor notes ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { lander: true });
  cpSync(seed(), repo.localPath, { recursive: true });
  await db.createDoc({ productId: p.id, roleJob: "tech_lead" }, "Verification standard", STANDARD);
  const product = (await db.getProduct(p.id))!;
  const { bareOf } = await import("./delivery/verdicts");
  const bare = await bareOf(product, "app");
  const todo = await db.createTodo(product.id, "Change it", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const stream = [`commit refs/heads/s/${todo.ref}/b\n`, "committer session <s@afk.invalid> 1700000000 +0000\n", data("a change"), "from refs/heads/main^0\n", `M 100644 inline a.txt\n${data("a\n")}`, "\n"].join("");
  execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: bare, input: stream });
  const asked = await askVerify(product, (await db.getTodo(todo.id))!, doSession.id, { repo: "app", branch: "b", proof: "p" }, noScan, noScan);
  if (typeof asked === "string") throw new Error(asked);
  const verify = await db.createSession("product", product.id, "Verify", "verify");
  expect(await db.startVerification(asked.verification.id, verify.id)).toBe(true);
  return { session: verify.id, todo, round: asked.verification.id };
}

/** `record_verify` as a Verify calls it, its arguments read by the tool's own schema. */
async function record(session: string, args: Record<string, unknown>): Promise<string> {
  const tool = verifyTools(session).find((t) => t.name === "record_verify")!;
  return String(await tool.run(z.object(tool.schema).parse(args) as never));
}

describe("a change Verify's pass with minor notes", () => {
  it("is refused where a note names a rule that sends a change back however small, and records nothing", async () => {
    const { session, todo } = await aRound();
    await expect(record(session, { verdict: "pass", note: "Weighed the diff.", minor_notes: [{ rule: "Verification standard 2.2", note: "the empty folder's fallback has no case" }] })).rejects.toThrow(
      /names a rule whose statement sends a change back however small\. Send the change back with that note as a finding/,
    );
    const [round] = await db.verificationsOf(todo.id);
    expect(round.state).toBe("running");
  });

  it("is refused on a bare number too", async () => {
    const { session } = await aRound();
    await expect(record(session, { verdict: "pass", minor_notes: [{ rule: "2.2", note: "a gap" }] })).rejects.toThrow(/Send the change back with that note as a finding/);
  });

  it("is recorded where its notes name another rule or none, folded into the note after what was weighed", async () => {
    const { session, todo } = await aRound();
    const out = JSON.parse(await record(session, { verdict: "pass", note: "Weighed the diff.", minor_notes: [{ rule: "Verification standard 2.3", note: "a name" }, { note: "a typo" }] }));
    expect(out.outcome).toBe("passed");
    const [round] = await db.verificationsOf(todo.id);
    expect(round.state).toBe("passed");
    expect(round.note).toBe("Weighed the diff.\n\nMinor note (Verification standard 2.3): a name\nMinor note: a typo");
  });

  it("lets the same note go back as a finding", async () => {
    const { session } = await aRound();
    const out = JSON.parse(
      await record(session, { verdict: "send_back", findings: [{ id: "F1", kind: "verification", severity: "minor", rule: "Verification standard 2.2", where: "a.txt", why: "untested", fix: "a case" }] }),
    );
    expect(out.outcome).toBe("sent_back");
  });
});

describe("a change Verify's pass after a minor-note refusal (AFK-13126)", () => {
  const refusedFor = async (session: string, ...rules: string[]) =>
    expect(record(session, { verdict: "pass", note: "Weighed the diff.", minor_notes: rules.map((rule) => ({ rule, note: "a gap" })) })).rejects.toThrow(/however small/);

  it("is recorded with a reason for each refused rule, each a line after the minor notes", async () => {
    const { session, todo, round } = await aRound();
    await refusedFor(session, "Verification standard 2.2", "Verification standard 2.4");
    expect(await db.clauseRefusedOf(round)).toEqual([
      { policy: "Verification standard", heading: "2.2 A test that would fail without it" },
      { policy: "Verification standard", heading: "2.4 A log line names its place" },
    ]);
    const out = JSON.parse(
      await record(session, {
        verdict: "pass",
        note: "Weighed the diff.",
        minor_notes: [{ note: "a typo" }],
        meets: [
          { rule: "Verification standard 2.2", why: "the fallback is the case the suite already holds" },
          { rule: "Verification standard 2.4", why: "the line names its place" },
        ],
      }),
    );
    expect(out.outcome).toBe("passed");
    const [r] = await db.verificationsOf(todo.id);
    expect(r.state).toBe("passed");
    expect(r.note).toBe(
      "Weighed the diff.\n\nMinor note: a typo\nMeets Verification standard 2.2 after all: the fallback is the case the suite already holds\nMeets Verification standard 2.4 after all: the line names its place",
    );
  });

  it("is refused with one reason missing, naming that rule", async () => {
    const { session, todo } = await aRound();
    await refusedFor(session, "Verification standard 2.2", "Verification standard 2.4");
    const refused = record(session, { verdict: "pass", meets: [{ rule: "Verification standard 2.2", why: "covered" }] });
    await expect(refused).rejects.toThrow(/already refused a pass for a rule sending a change back however small: Verification standard 2\.4 A log line names its place\./);
    await expect(refused).rejects.not.toThrow(/2\.2 A test/);
    expect((await db.verificationsOf(todo.id))[0].state).toBe("running");
  });

  it("is refused with the note dropped and no reason", async () => {
    const { session, todo } = await aRound();
    await refusedFor(session, "Verification standard 2.2");
    await expect(record(session, { verdict: "pass", note: "Weighed the diff." })).rejects.toThrow(/already refused a pass for a rule .*2\.2 A test that would fail without it\..*pass it with `meets`/);
    expect((await db.verificationsOf(todo.id))[0].state).toBe("running");
  });

  it("is refused with the note reworded to name no rule", async () => {
    const { session, todo } = await aRound();
    await refusedFor(session, "Verification standard 2.2");
    await expect(record(session, { verdict: "pass", minor_notes: [{ note: "the fallback could use a case" }] })).rejects.toThrow(/already refused a pass/);
    expect((await db.verificationsOf(todo.id))[0].state).toBe("running");
  });

  it("keeps a rule once where the same note is refused again, and names it once", async () => {
    const { session, round } = await aRound();
    await refusedFor(session, "Verification standard 2.2");
    const again = record(session, { verdict: "pass", minor_notes: [{ rule: "Verification standard 2.2", note: "a gap" }] });
    await expect(again).rejects.toThrow(/as given: "Verification standard 2\.2"/);
    await expect(again).rejects.not.toThrow(/already refused/);
    expect(await db.clauseRefusedOf(round)).toEqual([{ policy: "Verification standard", heading: "2.2 A test that would fail without it" }]);
  });

  it("needs no reason to send the change back", async () => {
    const { session, todo } = await aRound();
    await refusedFor(session, "Verification standard 2.2");
    const out = JSON.parse(
      await record(session, { verdict: "send_back", findings: [{ id: "F1", kind: "verification", severity: "minor", rule: "Verification standard 2.2", where: "a.txt", why: "untested", fix: "a case" }] }),
    );
    expect(out.outcome).toBe("sent_back");
    const [r] = await db.verificationsOf(todo.id);
    expect(r.state).toBe("sent_back");
    expect(r.note).toBeNull();
  });

  it("keeps the note where it gives the reason, even before any refusal", async () => {
    const { session, todo } = await aRound();
    const out = JSON.parse(
      await record(session, { verdict: "pass", minor_notes: [{ rule: "Verification standard 2.2", note: "a gap" }], meets: [{ rule: "2.2", why: "the gap is the empty case the suite holds" }] }),
    );
    expect(out.outcome).toBe("passed");
    expect((await db.verificationsOf(todo.id))[0].note).toBe("Minor note (Verification standard 2.2): a gap\nMeets 2.2 after all: the gap is the empty case the suite holds");
  });

  it("doesn't take a reason for another rule as one for the rule refused", async () => {
    const { session, todo } = await aRound();
    await refusedFor(session, "Verification standard 2.2");
    await expect(record(session, { verdict: "pass", meets: [{ rule: "Verification standard 2.3", why: "plain" }] })).rejects.toThrow(/2\.2 A test that would fail without it/);
    expect((await db.verificationsOf(todo.id))[0].state).toBe("running");
  });

  it("refuses an empty why before anything reads the round", async () => {
    const { session } = await aRound();
    await expect(record(session, { verdict: "pass", meets: [{ rule: "Verification standard 2.2", why: "  " }] })).rejects.toThrow(/can't be empty/);
  });

  it("isn't recorded where another call is refused while it is judged", async () => {
    const { session, todo, round } = await aRound();
    between.run = () => db.addClauseRefused(round, [{ policy: "Verification standard", heading: "2.2 A test that would fail without it" }]);
    await expect(record(session, { verdict: "pass", minor_notes: [{ rule: "Verification standard 2.3", note: "a name" }] })).rejects.toThrow(/was refused while this pass was judged/);
    expect((await db.verificationsOf(todo.id))[0].state).toBe("running");
    await expect(record(session, { verdict: "pass" })).rejects.toThrow(/already refused a pass/);
  });
});
