import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PlatformText } from "./platform-text";

/**
 * An unmanaged product's Working agreement (AFK-2654), end to end on the
 * store and the test adapter: drafted when the product is added, filed as
 * the ops manager's signed document in place of the Ops policy, its block
 * checked against the connections at every write, its card in words,
 * accepted with the roles it names switched on, a role switched by hand
 * kept matching by an amendment, and in force only once accepted.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-agreement-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/amendments")) };
const { connect } = await import("./connections/connect");
const { fileFirstDraft, settlePendingAmendment, applyAmendment } = await import("./amendments");
const { applyAgreementRoles, switchUnderAgreement } = await import("./working-agreement-roles");
const { workingAgreementInForce } = await import("./working-agreement-places");
const { kickOffWorkingAgreement } = await import("./working-agreement-draft");
const { amendmentDetail, amendmentSubject } = await import("./inbox/amendments");
const { wireSessionFactories } = await import("./session-factories");
const { createProductWithWorkspace } = await import("./product-workspace");
const { playRepo } = await import("./connections/test-adapter");
const { mirrorFetched } = await import("./mirror");

const tag = () => Math.random().toString(36).slice(2, 8);

const TERMS = (o: { wiki?: boolean; prs?: string; extra?: string; techLead?: string; confidential?: string } = {}) => `tracker:
  issue_type: Task
  required:
    components: [api]
  labels: [afk]
  confidential: ${o.confidential ?? "restricted"}
${o.wiki === false ? "" : "wiki:\n  parent: Notes from afk\n"}roles:
  architect: on
  security_lead: on
  tech_lead: ${o.techLead ?? "off"}
pull_requests: ${o.prs ?? "off"}
${o.extra ?? ""}`;

const agreement = (terms: string) => `# Working agreement: Payments API

## Terms

\`\`\`working-agreement
${terms}\`\`\`

## Who they are and how they work

The Payments team triages on Tuesdays.

## What is worth filing

- A change the checkout needs in the spec.

## What not to file

- Refactoring suggestions.

## How they like issues written

- The endpoint first in the title.

## What they have asked of afk

- No @-mentions.
`;

/** An unmanaged product connected through the test adapter: code, a Jira tracker that describes itself, and a wiki where asked. */
async function team(opts: { wiki?: boolean } = {}) {
  const product = await createProductWithWorkspace(`Payments ${tag()}`, { managed: false });
  await connect(product, { kind: "code", tool: "github", place: "example-org/payments-api", public: false, credential: { value: "app: afk-reader" }, lapsesAt: null });
  await connect(product, {
    kind: "tracker",
    tool: "jira",
    place: "example.atlassian.net/PAY",
    public: false,
    credential: { value: "service: afk-payments\ntypes: Task: components; Bug\nlabels: afk, api" },
    lapsesAt: null,
  });
  if (opts.wiki !== false) {
    await connect(product, { kind: "wiki", tool: "confluence", place: "example.atlassian.net/PAY", public: false, credential: { value: "service: afk-payments" }, lapsesAt: null });
  }
  return (await db.getProduct(product.id))!;
}

async function accepted(productId: string, terms = TERMS()) {
  const { amendment } = await fileFirstDraft({ productId, document: "ops_manager", sessionId: null, content: agreement(terms), headline: "How afk works with the Payments team", why: "Drafted from their CONTRIBUTING.md and the fields PAY asks for.\n\nThey triage weekly." });
  return { amendment, settled: (await settlePendingAmendment(amendment.id, "accepted", null, { id: "p1", name: "Laurence" }))! };
}

describe("drafted when the product is added", () => {
  it("switches the ops manager on and tells it to draft, quoting what the tracker says of itself", async () => {
    const told: { productId: string; job: string; key: string; message: PlatformText }[] = [];
    wireSessionFactories({ tellRole: async (to, key, said) => (told.push({ ...to, key, message: said.message }), { woke: true }) as never });
    const product = await team();
    expect(product.rolesOn).toContain("ops_manager");
    expect(await kickOffWorkingAgreement(product.id)).toBe("woke");
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ productId: product.id, job: "ops_manager", key: "working_agreement_draft" });
    const text = String(told[0].message);
    expect(text).toContain(`What Jira says of itself`);
    expect(text).toContain(JSON.stringify({ issueTypes: [{ name: "Task", required: ["components"] }, { name: "Bug", required: [] }], labels: ["afk", "api"] }));
    expect(text).toContain('"Drafted from …"');
    // A draft waiting, or an accepted agreement, owes no second wake.
    await fileFirstDraft({ productId: product.id, document: "ops_manager", sessionId: null, content: agreement(TERMS()) });
    expect(await kickOffWorkingAgreement(product.id)).toBeNull();
    expect(told).toHaveLength(1);
  });

  it("owes nothing on a managed product", async () => {
    const ours = await db.createProduct(`Ours ${tag()}`);
    expect(await kickOffWorkingAgreement(ours.id)).toBeNull();
  });

  it("wakes the drafter only once the code connection's repo has its row and a fetched mirror", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-agreement-upstream-"));
    execFileSync("git", ["init", "-q", "-b", "main", dir], { cwd: tmpdir() });
    execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one"], { cwd: dir });
    const repo = `example-org-${tag()}/payments-api`;
    playRepo("github", repo, dir);
    const product = await createProductWithWorkspace(`Payments ${tag()}`, { managed: false });
    await connect(product, { kind: "code", tool: "github", place: repo, public: false, credential: { value: "app: afk-reader" }, lapsesAt: null });
    let seen: { rows: string[]; fetched: boolean } | null = null;
    wireSessionFactories({
      tellRole: async () => {
        const now = (await db.getProduct(product.id))!;
        seen = { rows: now.repos.map((r) => r.name), fetched: await mirrorFetched(now, "payments-api") };
        return { woke: true } as never;
      },
    });
    expect(await kickOffWorkingAgreement(product.id)).toBe("woke");
    expect(seen).toEqual({ rows: ["payments-api"], fetched: true });
  });
});

describe("the ops manager's signed document on an unmanaged product", () => {
  it("files its first draft as the Working agreement, and Accept stamps it under that title", async () => {
    const product = await team();
    const { amendment, settled } = await accepted(product.id);
    expect(amendmentSubject(amendment, false)).toBe("Working agreement, first draft");
    expect(settled.outcome).toBe("accepted");
    const meta = (await db.signedDocFor(product.id, "ops_manager"))!;
    expect(meta.title).toBe("Working agreement");
    expect(meta.acceptedAt).not.toBeNull();
  });

  it("refuses a block with an unknown field, pull requests on, or a wiki entry with no wiki connection, and a confidential route the tracker lacks", async () => {
    const product = await team({ wiki: false });
    const draft = (terms: string) => fileFirstDraft({ productId: product.id, document: "ops_manager", sessionId: null, content: agreement(terms) });
    await expect(draft(TERMS({ wiki: false, extra: "reviewers: [sam]\n" }))).rejects.toThrow(/reviewers is not a field the agreement knows/);
    await expect(draft(TERMS({ wiki: false, prs: "on" }))).rejects.toThrow(/pull_requests takes only off/);
    await expect(draft(TERMS())).rejects.toThrow(/no wiki connection/);
    // Nothing of the refused drafts was filed.
    expect(await db.listPendingAmendments(product.id)).toEqual([]);
    expect((await draft(TERMS({ wiki: false }))).filed).toBe(true);
  });

  it("checks a change to an accepted agreement against the connections too", async () => {
    const product = await team();
    await accepted(product.id);
    const r = await applyAmendment(product.id, { oldString: "pull_requests: off", newString: "pull_requests: on", replaceAll: false });
    expect(r).toEqual({ error: expect.stringMatching(/pull_requests takes only off/) });
  });

  it("draws its card in words, as board 2 does", async () => {
    const product = await team();
    const { amendment } = await fileFirstDraft({ productId: product.id, document: "ops_manager", sessionId: null, content: agreement(TERMS()), why: "Drafted from their CONTRIBUTING.md, SECURITY.md and the fields PAY asks for.\n\nThey triage on Tuesdays." });
    const detail = await amendmentDetail(amendment);
    expect(detail.agreement).toBe(true);
    const card = detail.agreementCard!;
    expect(card.read).toBe("Drafted from their CONTRIBUTING.md, SECURITY.md and the fields PAY asks for.");
    expect(card.terms.find((t) => t.label === "Reads")?.words).toBe("GitHub example-org/payments-api, as connected");
    expect(card.terms.find((t) => t.label === "Files in")?.words).toBe("Jira PAY, as a Task, with components api, labelled afk");
    expect(card.sections.map((s) => s.heading)).toEqual(["What is worth filing", "What not to file", "How they like issues written", "What they have asked of afk"]);
    expect(card.accept).toBe("Accepting lets afk file in Jira and write in Confluence, as these terms say, and switches on the architect. Until then it files nothing.");
    expect(card.before).toBeUndefined();
  });

  it("draws a change with its terms before and after", async () => {
    const product = await team();
    await accepted(product.id);
    const meta = (await db.signedDocFor(product.id, "ops_manager"))!;
    const { hold } = await (await import("./store/bound/todo-writes")).fileHold({ productId: product.id, hold: "trust", title: "Fewer at once", body: "x", action: null, check: null, filedBy: { creator: "agent", sessionId: null }, forTodos: [] });
    const { draftOnTrust } = await import("./amendments");
    const a = await draftOnTrust(product.id, hold, null, { oldString: "tech_lead: off", newString: "tech_lead: on", replaceAll: false });
    const card = (await amendmentDetail(a)).agreementCard!;
    expect(card.before?.find((t) => t.label === "Roles")?.words).toBe("Architect and Security lead on. Tech lead off.");
    expect(card.terms.find((t) => t.label === "Roles")?.words).toBe("Architect, Security lead and Tech lead on.");
    expect(card.accept).toBe("Accept writes it word for word into the Working agreement, signed by you, and switches on the tech lead.");
    expect(meta.title).toBe("Working agreement");
  });
});

describe("its roles", () => {
  it("switches on the architect and tech lead its roles names at Accept, and never the Security lead off", async () => {
    const product = await team();
    await db.setProductRole(product.id, "security_lead", true);
    await accepted(product.id, TERMS().replace("security_lead: on", "security_lead: off"));
    expect(await applyAgreementRoles(product.id)).toEqual(["architect"]);
    const now = (await db.getProduct(product.id))!;
    expect(now.rolesOn).toContain("architect");
    expect(now.rolesOn).not.toContain("tech_lead");
    expect(now.rolesOn).toContain("security_lead");
  });

  it("refuses switching a role on before any agreement is accepted", async () => {
    const product = await team();
    const r = await switchUnderAgreement(product, "tech_lead", true);
    expect(r).toEqual({ proceed: false, refused: expect.stringMatching(/comes on with the Working agreement that names it, and none is accepted yet/) });
    // The Security lead's switch is its own, as on any product.
    expect(await switchUnderAgreement(product, "security_lead", true)).toEqual({ proceed: true });
  });

  it("drafts an amendment naming a role switched on that it doesn't name, and the role comes on at its Accept", async () => {
    const product = await team();
    await accepted(product.id);
    await applyAgreementRoles(product.id);
    const r = await switchUnderAgreement((await db.getProduct(product.id))!, "tech_lead", true);
    if (r.proceed || !("drafted" in r)) throw new Error("expected a drafted amendment");
    expect(r.drafted.title).toMatch(/Working agreement: the Tech lead on/);
    // Pressed again, the same one is handed back.
    const again = await switchUnderAgreement((await db.getProduct(product.id))!, "tech_lead", true);
    expect(again.proceed === false && "drafted" in again && again.drafted.id).toBe(r.drafted.id);
    const pending = (await db.listPendingAmendments(product.id)).find((a) => a.trustTodoId === r.drafted.id)!;
    expect((await db.getProduct(product.id))!.rolesOn).not.toContain("tech_lead");
    await settlePendingAmendment(pending.id, "accepted", null, null);
    expect(await applyAgreementRoles(product.id)).toEqual(["tech_lead"]);
  });

  it("clears a failing role's backoff when an Accept switches it on, as the role's own switch does (AFK-12149)", async () => {
    const { roleStartFailed, resetRoleStartsForTests } = await import("./role-start-failures");
    const { roleStartHold } = await import("./role-start-watch");
    resetRoleStartsForTests();
    const product = await team();
    await accepted(product.id);
    await applyAgreementRoles(product.id);
    roleStartFailed(product.id, "tech_lead", { why: "it broke", sessionRef: null, credentials: "", boardTold: false });
    const owner = { altitude: "product" as const, id: product.id };
    expect(await roleStartHold(owner, "tech_lead")).toMatchObject({ reason: "held" });
    const r = await switchUnderAgreement((await db.getProduct(product.id))!, "tech_lead", true);
    if (r.proceed || !("drafted" in r)) throw new Error("expected a drafted amendment");
    const pending = (await db.listPendingAmendments(product.id)).find((a) => a.trustTodoId === r.drafted.id)!;
    await settlePendingAmendment(pending.id, "accepted", null, null);
    expect(await applyAgreementRoles(product.id)).toEqual(["tech_lead"]);
    expect(await roleStartHold(owner, "tech_lead")).toBeNull();
  });

  it("switches a role off at once, and drafts the amendment taking it out", async () => {
    const product = await team();
    await accepted(product.id);
    await applyAgreementRoles(product.id);
    const r = await switchUnderAgreement((await db.getProduct(product.id))!, "architect", false);
    expect(r.proceed).toBe(true);
    if (!r.proceed || !r.drafted) throw new Error("expected a drafted amendment");
    const pending = (await db.listPendingAmendments(product.id)).find((a) => a.trustTodoId === r.drafted!.id)!;
    expect(pending.newString).toMatch(/architect: off/);
  });

  it("answers the role switch's route 202 with the amendment and its team, and 409 before acceptance", async () => {
    const { PATCH } = await import("@/app/api/products/[id]/roles/route");
    const product = await team();
    const press = async (role: string, on: boolean) =>
      await PATCH(new Request(`http://afk.test/api/products/${product.id}/roles`, { method: "PATCH", body: JSON.stringify({ role, on }) }), { params: Promise.resolve({ id: product.id }) });
    expect((await press("architect", true)).status).toBe(409);
    await accepted(product.id);
    await applyAgreementRoles(product.id);
    const r = await press("tech_lead", true);
    expect(r.status).toBe(202);
    const body = (await r.json()) as { amendment: { ref: string; team?: string } };
    expect(body.amendment.ref).toMatch(/-\d+$/);
    // The team the agreement is for, which the switch's line names (AFK-14305): a team of the product's name.
    expect(body.amendment.team).toBe(product.name);
  });
});

describe("in force", () => {
  it("is not in force with no agreement, while a draft waits, or while paused, and is once accepted", async () => {
    const product = await team();
    expect(await workingAgreementInForce(product.id)).toEqual({ inForce: false, why: "none" });
    const { amendment } = await fileFirstDraft({ productId: product.id, document: "ops_manager", sessionId: null, content: agreement(TERMS()) });
    expect(await workingAgreementInForce(product.id)).toEqual({ inForce: false, why: "none" });
    await settlePendingAmendment(amendment.id, "accepted", null, null);
    expect(await workingAgreementInForce(product.id)).toEqual({ inForce: true });
    expect(await workingAgreementInForce(product.id, { paused: true })).toEqual({ inForce: false, why: "paused" });
  });

  it("is never in force on a managed product", async () => {
    const ours = await db.createProduct(`Ours ${tag()}`);
    expect(await workingAgreementInForce(ours.id)).toEqual({ inForce: false, why: "none" });
  });
});
