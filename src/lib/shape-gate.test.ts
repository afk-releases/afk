import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Relationship } from "./domain/relationships";

/**
 * The `shape` finding and the Verify's gate on it (AFK-2430): a branch that
 * adds what the product declares it runs, or touches a relationship's
 * evidence, is recorded; where the architect is on and its Architecture
 * accepted, `record_verify` refuses a pass until the views account for it,
 * or the relationship's consultation for this todo and branch is answered
 * with no objection, or a person's ruling lifts it.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-shape-gate-"));
  process.env.AFK_HOME = home;
  return { home, relationships: [] as Relationship[] };
});

// Relationships are written only by an accepted Architecture change's Accept; the gate only reads them.
vi.mock("./store/bound/relationships", async (actual) => {
  const real = await actual<typeof import("./store/bound/relationships")>();
  return ({
  ...real,
  relationshipsOf: async (id: string) => sandbox.relationships.filter((r) => r.providerId === id || r.consumerId === id),
});
});

const db = { ...(await import("./store/bound/consultations")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")) };
const { ARCHITECTURE_REFERENCE_TITLE, ARCHITECTURE_TITLE } = await import("./domain/sessions");
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify, briefOf, recordVerify } = await import("./verify");
/** No gitleaks before the round: these cases are about what the round reads (AFK-3541). */
const noScan = async () => null;

const { bareOf } = await import("./delivery/verdicts");
const { liftingRuling, shapeOfRound, standingOf } = await import("./shape-gate");
const { describeShapeFinding, touchedBy } = await import("./landing-shape");
const { verifyTask } = await import("./wakes");
const { restTools } = await import("./tools/rest");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const views = (...keys: string[]) =>
  [
    "## Containers",
    "```mermaid",
    "C4Container",
    '  Container(web, "Web", "nginx")',
    "```",
    "",
    "| Alias | Name | What it is | Evidence |",
    "|---|---|---|---|",
    `| web | Web | the site | ${keys.map((k) => `\`${k}\``).join(", ")} |`,
  ].join("\n");

/**
 * The repo every world starts from, committed once per file and copied in:
 * spawns in the check pods stall several-fold at times (AFK-4396), so a world
 * spends none of its own on the seed.
 */
let seeded: string | undefined;
function seed(): string {
  if (seeded) return seeded;
  const dir = path.join(sandbox.home, "seed");
  mkdirSync(path.join(dir, "deploy"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "hi\n");
  writeFileSync(path.join(dir, "deploy/web.yaml"), "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n");
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "init");
  return (seeded = dir);
}

/** A product whose architect is on (or off) with an accepted Architecture, its repo on afk's remote and a Do's todo. */
async function world(opts: { architect?: boolean; accepted?: boolean } = {}) {
  const p = await db.createProduct(`shape gate ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { lander: true });
  cpSync(seed(), repo.localPath, { recursive: true });
  if (opts.architect !== false) await db.setProductRole(p.id, "architect", true);
  const doc = await db.createDoc({ productId: p.id, roleJob: "architect" }, ARCHITECTURE_TITLE, views("workload:app/deploy/web.yaml#Deployment/web"));
  if (opts.accepted !== false) await db.setDocAccepted(doc.id, true);
  const product = (await db.getProduct(p.id))!;
  const bare = await bareOf(product, "app");
  const todo = await db.createTodo(product.id, "Change it", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  return { product, bare, todo, doSession, doc };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * Commits the files onto main as the todo's branch on the bare, in one `git
 * fast-import`: a work clone's add, commit and fetch were three spawns a push,
 * and spawns in the check pods stall (AFK-5361).
 */
function push(w: World, files: Record<string, string | null>, message = "a change") {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const ref = `refs/heads/s/${w.todo.ref}/b`;
  const changes = Object.entries(files).map(([f, text]) => (text === null ? `D ${f}\n` : `M 100644 inline ${f}\n${data(text)}`));
  const stream = [`commit ${ref}\n`, "committer session <s@afk.invalid> 1700000000 +0000\n", data(message), "from refs/heads/main^0\n", ...changes, "\n"].join("");
  execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: w.bare, input: stream });
}

/** A round asked on the branch and started, as the sweep starts its Verify. */
async function aRound(w: World) {
  const todo = (await db.getTodo(w.todo.id))!;
  const asked = await askVerify(w.product, todo, w.doSession.id, { repo: "app", branch: "b", proof: "p" }, noScan, noScan);
  if (typeof asked === "string") throw new Error(asked);
  const verify = await db.createSession("product", w.product.id, "Verify", "verify");
  expect(await db.startVerification(asked.verification.id, verify.id)).toBe(true);
  return { verification: (await db.verificationOfSession(verify.id))!, session: verify.id };
}

const pass = (session: string) => recordVerify(session, { verdict: "pass", findings: [] });

function relationship(w: World, consumer: { id: string }, evidence: string[]): Relationship {
  const r: Relationship = {
    id: `rel-${Math.random()}`,
    providerId: w.product.id,
    consumerId: consumer.id,
    kind: "api",
    crosses: "orders",
    contract: "",
    evidence,
    roles: ["architect"],
    recordedBy: w.product.id,
    amendmentId: null,
    acceptedAt: new Date().toISOString(),
    acceptedBy: null,
    release: null,
    pin: null,
    watch: null,
    releaseRead: null,
  };
  sandbox.relationships.push(r);
  return r;
}

describe("the shape finding", () => {
  // Two cases, each with a world of its own, so neither carries the other's spawns (AFK-5361).
  it("names nothing for a branch that touches no shape", async () => {
    const w = await world();
    push(w, { "notes.md": "x\n" });
    const quiet = await shapeOfRound((await aRound(w)).verification);
    expect(describeShapeFinding(quiet!.finding)).toMatch(/^nothing found/);
  });

  it("names a Dockerfile a branch adds", async () => {
    const w = await world();
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const r = await shapeOfRound((await aRound(w)).verification);
    expect(r!.finding.added).toEqual([{ key: "image:app/Dockerfile", kind: "image", paths: ["Dockerfile"] }]);
    expect(describeShapeFinding(r!.finding)).toContain("adds image:app/Dockerfile (at Dockerfile)");
  });

  it("names a workload a branch removes", async () => {
    const w = await world();
    push(w, { "deploy/web.yaml": null });
    const r = await shapeOfRound((await aRound(w)).verification);
    expect(r!.finding.removed.map((i) => i.key)).toEqual(["workload:app/deploy/web.yaml#Deployment/web"]);
  });

  it("matches a relationship's evidence globs, bare or kept to the repo, only on the provider's side", () => {
    const product = { id: "p" };
    const rel = (providerId: string, evidence: string[]) => ({ providerId, consumerId: "c", kind: "api", crosses: "orders", evidence }) as Relationship;
    const names = new Map([["c", "Till"]]);
    expect(touchedBy(product, [rel("p", ["api/**"])], names, "app", ["api/orders.ts", "README.md"])).toMatchObject([{ consumerName: "Till", paths: ["api/orders.ts"] }]);
    expect(touchedBy(product, [rel("p", ["other:api/**"])], names, "app", ["api/orders.ts"])).toEqual([]);
    expect(touchedBy(product, [rel("p", ["app:api/**"])], names, "app", ["api/orders.ts"])).toHaveLength(1);
    expect(touchedBy(product, [rel("c", ["api/**"])], names, "app", ["api/orders.ts"])).toEqual([]);
  });
});

describe("the Verify's gate on it", () => {
  it("refuses a pass on a Dockerfile the accepted views don't cite, and lets one through once the amendment cites it", async () => {
    const w = await world();
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const round = await aRound(w);
    const brief = await briefOf(round.verification);
    expect(brief!.findings.shape).toContain("adds image:app/Dockerfile");
    expect(brief!.findings.shapeGate).toMatch(/^- The shape gate: unmet, so record_verify refuses a pass\. adds image:app\/Dockerfile, which neither the accepted Architecture nor its Architecture reference cites/);
    const task = String(verifyTask(w.todo.ref, round.verification, brief!.earlier, { findings: brief!.findings, rules: brief!.rules }));
    expect(task).toContain("shape: ");
    expect(task).toContain("- The shape gate: unmet");

    expect(await pass(round.session)).toMatch(/^a pass is refused: adds image:app\/Dockerfile/);
    // The user accepts the architect's amendment: the document now cites it, read again at record time.
    await db.updateDoc(w.doc.id, { content: views("workload:app/deploy/web.yaml#Deployment/web", "image:app/Dockerfile") });
    expect(await pass(round.session)).toMatchObject({ outcome: "passed" });
    // The gate reads the branch's shape again at the brief and at each pass, 37 git spawns in all, none of
    // them the fixture's but four: with every spawn held 0.7 s it took up to 18.0 s in five whole-file runs
    // and timed out at the suite's 15 s in each (AFK-5361).
  }, 30_000);

  it("counts a key cited as planned as drawn", async () => {
    const w = await world();
    await db.updateDoc(w.doc.id, { content: `${views("workload:app/deploy/web.yaml#Deployment/web")}\n\n\`planned: image:app/Dockerfile by ${w.todo.ref}\`` });
    push(w, { Dockerfile: "FROM alpine:3\n" });
    expect(await pass((await aRound(w)).session)).toMatchObject({ outcome: "passed" });
  });

  it("counts a key cited only in the Architecture reference as drawn, and still refuses one cited in neither (AFK-7225)", async () => {
    const w = await world();
    await db.createDoc({ productId: w.product.id, roleJob: "architect" }, ARCHITECTURE_REFERENCE_TITLE, "| Alias | Evidence |\n|---|---|\n| web | `image:app/Dockerfile` |");
    push(w, { Dockerfile: "FROM alpine:3\n" });
    expect(await pass((await aRound(w)).session)).toMatchObject({ outcome: "passed" });

    const other = await world();
    await db.createDoc({ productId: other.product.id, roleJob: "architect" }, ARCHITECTURE_REFERENCE_TITLE, "| Alias | Evidence |\n|---|---|\n| web | `image:app/api/Dockerfile` |");
    push(other, { Dockerfile: "FROM alpine:3\n" });
    expect(await pass((await aRound(other)).session)).toMatch(/^a pass is refused: adds image:app\/Dockerfile, which neither the accepted Architecture nor its Architecture reference cites/);
  }, 30_000);

  it("refuses a pass on a workload removed that the views still cite", async () => {
    const w = await world();
    push(w, { "deploy/web.yaml": null });
    expect(await pass((await aRound(w)).session)).toMatch(/removes workload:app\/deploy\/web\.yaml#Deployment\/web, which the accepted Architecture or its Architecture reference still cites/);
  });

  it("holds a touched relationship until its consultation for this todo and branch is answered with no objection", async () => {
    const w = await world();
    const till = await db.createProduct(`till ${Math.random().toString(36).slice(2)}`);
    relationship(w, till, ["api/**"]);
    push(w, { "api/orders.ts": "export {}\n" });
    const round = await aRound(w);
    expect(await pass(round.session)).toMatch(/no consultation is recorded for this todo and branch/);

    const touches = [{ providerId: w.product.id, consumerId: till.id, kind: "api" as const }];
    // One on another branch doesn't count.
    await db.createConsultation({ productId: w.product.id, sessionId: null, subject: "change", subjectKey: "k0", what: "w", touches, todoId: w.todo.id, branch: "other" });
    expect(await pass(round.session)).toMatch(/no consultation is recorded/);

    const first = await db.createConsultation({ productId: w.product.id, sessionId: null, subject: "change", subjectKey: "k1", what: "w", touches, todoId: w.todo.id, branch: `s/${w.todo.ref}/b` });
    await db.recordAsk(first, till.id, "architect", "asked");
    expect(await pass(round.session)).toMatch(new RegExp(`consultation ${first} still waits on .*'s Architect`));

    await db.answerAsk({ consultationId: first, productId: till.id, role: "architect", verdict: "object", words: "orders change shape", sessionId: w.doSession.id });
    expect(await pass(round.session)).toMatch(/has an objection, which holds the round .*said "orders change shape"/);

    // A newer consultation that agrees settles it.
    await new Promise((r) => setTimeout(r, 5));
    const second = await db.createConsultation({ productId: w.product.id, sessionId: null, subject: "change", subjectKey: "k2", what: "w", touches, todoId: w.todo.id, branch: "b" });
    await db.recordAsk(second, till.id, "architect", "asked");
    await db.answerAsk({ consultationId: second, productId: till.id, role: "architect", verdict: "agree", words: "fine", sessionId: w.doSession.id });
    expect(await pass(round.session)).toMatchObject({ outcome: "passed" });
  });

  it("reads the change's consultation behind more on other branches than it read before (AFK-8983)", async () => {
    const w = await world();
    const till = await db.createProduct(`till ${Math.random().toString(36).slice(2)}`);
    relationship(w, till, ["api/**"]);
    push(w, { "api/orders.ts": "export {}\n" });
    const round = await aRound(w);
    const touches = [{ providerId: w.product.id, consumerId: till.id, kind: "api" as const }];
    const agreed = await db.createConsultation({ productId: w.product.id, sessionId: null, subject: "change", subjectKey: "k", what: "w", touches, todoId: w.todo.id, branch: `s/${w.todo.ref}/b` });
    await db.recordAsk(agreed, till.id, "architect", "asked");
    await db.answerAsk({ consultationId: agreed, productId: till.id, role: "architect", verdict: "agree", words: "fine", sessionId: w.doSession.id });
    // 55 newer on the todo's other branches, past the 50 the gate read.
    await new Promise((r) => setTimeout(r, 5));
    for (let n = 0; n < 55; n++) await db.createConsultation({ productId: w.product.id, sessionId: null, subject: "change", subjectKey: `o${n}`, what: "w", touches, todoId: w.todo.id, branch: `other-${n}` });
    expect(await db.consultationsOfChange({ todoId: w.todo.id, bareBranch: "b" })).toEqual([expect.objectContaining({ id: agreed })]);
    expect(await pass(round.session)).toMatchObject({ outcome: "passed" });
  });

  // A Dockerfile that gates nothing, read from its own branch through the brief and the pass.
  const gatesNothing = async (w: World) => {
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const round = await aRound(w);
    const brief = await briefOf(round.verification);
    expect(brief!.findings.shape).toContain("adds image:app/Dockerfile");
    expect(brief!.findings.shapeGate).toMatch(/^- The shape gate: gates nothing here/);
    expect(await pass(round.session)).toMatchObject({ outcome: "passed" });
  };

  // Each with a world of its own, so neither carries the other's spawns (AFK-5361).
  it("gates nothing where the architect is off", async () => {
    await gatesNothing(await world({ architect: false }));
  });

  it("gates nothing where the Architecture isn't accepted", async () => {
    await gatesNothing(await world({ accepted: false }));
  });
});

describe("what lifts the gate", () => {
  const earlier = [{ findings: [{ id: "F1", kind: "architecture" as const, severity: "major" as const, rule: "r", where: "w", why: "y", fix: "f" }, { id: "F2", kind: "verification" as const, severity: "minor" as const, rule: "r", where: "w", why: "y", fix: "f" }] }];

  it("is a person's ruling on a prior round's architecture finding, never a role's or one on another kind", () => {
    expect(liftingRuling([{ finding: "F1", ruling: "land it", by: "Avery", person: true }], earlier)).toMatchObject({ finding: "F1" });
    expect(liftingRuling([{ finding: "F1", ruling: "land it", by: "the Architect (AFK-1)", person: false }], earlier)).toBeNull();
    expect(liftingRuling([{ finding: "F1", ruling: "land it", by: "Avery" }], earlier)).toBeNull();
    expect(liftingRuling([{ finding: "F2", ruling: "land it", by: "Avery", person: true }], earlier)).toBeNull();
  });

  it("reads the newest consultation covering the relationship", () => {
    const rel = { providerId: "p", consumerId: "c", kind: "api" as const, consumerName: "Till", crosses: "orders", paths: ["api/x"] };
    const c = (id: string, verdict: "agree" | "object" | null) => ({ id, touches: [{ providerId: "p", consumerId: "c", kind: "api" as const }], asks: [{ productId: "c", productName: "Till", role: "architect" as const, state: "asked" as const, verdict, words: null, askedAt: "", answeredAt: null }] }) as never;
    expect(standingOf(rel, [c("new", "agree"), c("old", "object")])).toMatchObject({ state: "agreed", consultation: "new" });
    expect(standingOf(rel, [c("new", null)])).toMatchObject({ state: "owing" });
    expect(standingOf(rel, [])).toMatchObject({ state: "none" });
  });
});

/**
 * AFK-7110: a Do hears of an unmet gate when it asks for its Verify, in
 * wait_for's answer, rather than from a send-back, and the round opens.
 */
describe("the notice a Do hears when it asks", () => {
  /** wait_for's verify, as the Do calls it: its answer, and the round it opened. */
  const waitForVerify = async (w: World, extra: Record<string, unknown> = {}) => {
    const seat = { productId: w.product.id, sessionId: w.doSession.id, todoId: w.todo.id, job: "do" as const, rolesOn: w.product.rolesOn };
    const tools = restTools(seat, { finish: () => undefined, speaker: () => null, holdsCard: true });
    const out = JSON.parse(String(await tools.find((t) => t.name === "wait_for")!.run({ verify: { repo: "app", branch: "b", proof: "p", ...extra }, why: "my Verify" } as never)));
    const rounds = await db.verificationsOf(w.todo.id);
    return { out, round: rounds.sort((a, b) => b.round - a.round)[0] };
  };

  it("names a key added and the route to the architect, and the round opens", async () => {
    const w = await world();
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const { out, round } = await waitForVerify(w);
    expect(out).toMatchObject({ waiting: true, on: { kind: "verify", round: 1 } });
    expect(out.notice).toMatch(/^The shape gate is unmet, so round 1 can't pass this change yet: it adds image:app\/Dockerfile, which neither the accepted Architecture nor its Architecture reference cites\./);
    expect(out.notice).toContain("ask your architect (ask_questions, kind architecture)");
    expect(round).toMatchObject({ round: 1, state: "queued" });
  });

  it("names a key removed", async () => {
    const w = await world();
    push(w, { "deploy/web.yaml": null });
    const asked = await askVerify(w.product, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "b", proof: "p" }, noScan, noScan);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toMatch(/removes workload:app\/deploy\/web\.yaml#Deployment\/web, which the accepted Architecture or its Architecture reference still cites/);
    expect(asked.verification.state).toBe("queued");
  });

  it("names a touched relationship with no consultation", async () => {
    const w = await world();
    const till = await db.createProduct(`till ${Math.random().toString(36).slice(2)}`);
    relationship(w, till, ["api/**"]);
    push(w, { "api/orders.ts": "export {}\n" });
    const { out, round } = await waitForVerify(w);
    expect(out.notice).toMatch(/touches what this product gives till .* \(api: orders\), with no consultation recorded for this todo and branch/);
    expect(out.notice).toContain("to consult with this todo and branch on each relationship");
    expect(round.state).toBe("queued");
  });

  it("says nothing of a key cited as planned, and the answer is as before", async () => {
    const w = await world();
    await db.updateDoc(w.doc.id, { content: `${views("workload:app/deploy/web.yaml#Deployment/web")}\n\n\`planned: image:app/Dockerfile by ${w.todo.ref}\`` });
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const { out, round } = await waitForVerify(w);
    expect(Object.keys(out).sort()).toEqual(["on", "waiting"]);
    expect(round.state).toBe("queued");
  });

  it("says nothing where the architect is off", async () => {
    const w = await world({ architect: false });
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const { out, round } = await waitForVerify(w);
    expect(Object.keys(out).sort()).toEqual(["on", "waiting"]);
    expect(round.state).toBe("queued");
  });

  it("says nothing once a person's ruling on the architecture finding lifts the gate", async () => {
    const w = await world();
    push(w, { Dockerfile: "FROM alpine:3\n" });
    const sendBack = (session: string) =>
      recordVerify(session, { verdict: "send_back", findings: [{ id: "F1", kind: "architecture", severity: "major", rule: "2.11", where: "Dockerfile", why: "undrawn", fix: "amend" }] });
    const first = await aRound(w);
    expect(await sendBack(first.session)).toMatchObject({ outcome: "sent_back" });
    // Disputed, and raised again: argued twice, so a ruling may bind the next round.
    const todo = (await db.getTodo(w.todo.id))!;
    const second = await askVerify(w.product, todo, w.doSession.id, { repo: "app", branch: "b", proof: "p", disputes: [{ finding: "F1", why: "a person should rule" }] }, noScan, noScan);
    if (typeof second === "string") throw new Error(second);
    expect(second.notice).toMatch(/adds image:app\/Dockerfile/);
    const verify = await db.createSession("product", w.product.id, "Verify", "verify");
    expect(await db.startVerification(second.verification.id, verify.id)).toBe(true);
    expect(await sendBack(verify.id)).toMatchObject({ outcome: "sent_back" });

    const question = "F1: may this Dockerfile land before the Architecture cites it?";
    await db.appendSessionEvent(w.doSession.id, "question_answered", { question, labels: ["Land it"], by: { id: "p", name: "Avery" } });
    const { out, round } = await waitForVerify(w, { rulings: [{ finding: "F1", question }] });
    expect(Object.keys(out).sort()).toEqual(["on", "waiting"]);
    expect(round).toMatchObject({ round: 3, state: "queued" });
  }, 30_000);
});
