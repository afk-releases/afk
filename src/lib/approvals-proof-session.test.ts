// Proof session on a fixture repo's Pull requests item (AFK-11839; trusts
// AFK-11853 and AFK-11856): staging's fixture identity votes as a Production
// approver on that one item, read from the stored item and the board's own
// records, and on no other card anywhere.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * This board's afk App: the account GitHub's `GET /app` names as its owner
 * now, null where the board has none, "throw" where GitHub gives no owner,
 * "sealed" where OpenBao hasn't given the App up. Its record names the
 * account it was made under, which a transfer leaves behind.
 */
let appOwner: string | null | "throw" | "sealed" = "Fixture-Org";
const MADE_UNDER = "creator-account";

vi.mock("./git-of-record", async (original) => ({
  ...(await original<typeof import("./git-of-record")>()),
  readAppReady: async () => {
    if (appOwner === "sealed") throw new Error("OpenBao hasn't given afk's secrets up yet");
    return appOwner ? { appId: 1, slug: "fixture-afk", name: "Fixture afk", htmlUrl: "", clientId: null, owner: MADE_UNDER, pem: "k", createdAt: "" } : null;
  },
  appOwnerNow: async () => {
    if (appOwner === "throw") throw new Error("Reading the App's owner failed: GitHub said 401 Bad credentials");
    return appOwner;
  },
}));

import { createClient } from "./store/bound/clients";
import { createProduct, createProductRepo } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { deferQuestion, getDeferredQuestion } from "./store/bound/deferred-questions";
import { deleteSetting, getSetting, setSetting } from "./store/bound/settings";
import { signInPerson } from "./store/bound/people";
import { gateVotes } from "./store/bound/audit";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { PROOF_SESSION_ENV, PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } from "./proof-session";
import { PROOF_SESSION_ITEM_REFUSAL, approvalsLapsed, cardVote, gateState, proofSessionMayVote } from "./approvals";
import { isProofSessionItem } from "./card-groups";
import { addresseesOf } from "./owners";
import { loadRoleWorld, type RoleWorld } from "./roles";
import { answerStoredCard } from "./stored-card-answers";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, REPO_GUARDS_CARD } from "./transcript";
import type { Actor } from "./domain/jobs";

const STAGING = { AFK_HUB: "1", AFK_OIDC_ISSUER: "https://idp-proof.example", AFK_HUB_ADMINS: "[]", [PROOF_SESSION_ENV]: "1", AFK_ENVIRONMENT_STAGING: "1", AFK_REAL_BOARD: "false" };

const pullRequests = (repo: string) => ({ kind: "pull-requests", action: "set", product: "Fixture PRs", repo, current: null, proposed: "merge by rebase once the repo's rules and every check on it pass", method: "rebase", merge: "checks" });

let stamp: string | null = null;
let proof: Actor;
let productId: string;
let sessionId: string;

beforeAll(async () => {
  stamp = await getSetting(SEED_STAMP_KEY);
  await setSetting(SEED_STAMP_KEY, "seeded");
  const person = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
  proof = { id: person.id, name: person.name };
  const client = await createClient(`Fixture ${Math.random()}`);
  const product = await createProduct(`fixture-prs-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  productId = product.id;
  await createProductRepo(product.id, "prs", { remoteUrl: "https://github.com/fixture-org/prs.git" });
  await createProductRepo(product.id, "elsewhere", { remoteUrl: "git@github.com:acme/app.git" });
  await createProductRepo(product.id, "lab", { remoteUrl: "https://gitlab.com/fixture-org/prs.git" });
  await createProductRepo(product.id, "local");
  await createProductRepo(product.id, "made-under", { remoteUrl: `https://github.com/${MADE_UNDER}/prs.git` });
  sessionId = (await createSession("product", product.id, "Fixture PRs exploration")).id;
});

afterAll(async () => {
  if (stamp) await setSetting(SEED_STAMP_KEY, stamp);
  else await deleteSetting(SEED_STAMP_KEY);
});

beforeEach(() => {
  appOwner = "Fixture-Org";
  for (const [k, v] of Object.entries(STAGING)) vi.stubEnv(k, v);
});

/** A stored item on the fixture product, as a session's tool raised it. */
async function stored(tool: string, proposal: unknown) {
  return deferQuestion({
    productId,
    todoId: null,
    sessionId,
    question: "Land Fixture PRs's prs through pull requests",
    header: "Pull requests",
    options: [{ label: "Accept", recommended: true }, { label: "Decline" }],
    card: { tool, proposal } as never,
  });
}

const press = (id: string, label: "Accept" | "Decline", pressedBy: string | null = "AFK-1") => answerStoredCard(id, [label], null, `person:${proof.id}`, pressedBy);

describe("the one kind of item Proof session may answer", () => {
  it("is a Delivery-tool item of kind pull-requests, and no other card", () => {
    expect(isProofSessionItem(DELIVERY_TOOL, pullRequests("prs"))).toBe(true);
    for (const kind of ["delivery", "target", "chain", "remote", "push-branch", "release-branch"]) expect([kind, isProofSessionItem(DELIVERY_TOOL, { kind })]).toEqual([kind, false]);
    expect(isProofSessionItem(OPS_POLICY_TOOL, { kind: "pull-requests" })).toBe(false);
    expect(isProofSessionItem(REPO_GUARDS_CARD, { kind: "pull-requests" })).toBe(false);
    expect(isProofSessionItem(DECLARED_TOOL_CARD, { kind: "pull-requests" })).toBe(false);
    expect(isProofSessionItem(DELIVERY_TOOL, null)).toBe(false);
  });
});

describe("Proof session's press on a fixture repo's Pull requests item", () => {
  it("accepts it as a Production approver, recorded with the steps that pressed, and the Accept stands", async () => {
    const q = await stored(DELIVERY_TOOL, pullRequests("prs"));
    expect(await press(q.id, "Accept")).toMatchObject({ labels: ["Accept"], pressedBy: "AFK-1" });
    const [vote] = await gateVotes(`card:${q.id}`);
    expect(vote).toMatchObject({ verdict: "approve", person: { id: proof.id }, asRole: "Production approver", asSource: "afk, on this fixture board, by AFK-1's steps" });
    expect(vote.what).toMatch(/to land through pull requests/);
    expect(await approvalsLapsed({ id: q.id, productId, card: { tool: DELIVERY_TOOL, proposal: pullRequests("prs") } })).toBeNull();
  });

  it("declines it", async () => {
    const q = await stored(DELIVERY_TOOL, pullRequests("prs"));
    expect(await press(q.id, "Decline")).toMatchObject({ labels: ["Decline"] });
    expect((await gateVotes(`card:${q.id}`)).map((v) => v.verdict)).toEqual(["decline"]);
  });

  it("stops counting once the board no longer gives Proof session its reach", async () => {
    const q = await stored(DELIVERY_TOOL, pullRequests("prs"));
    await press(q.id, "Accept");
    vi.stubEnv(PROOF_SESSION_ENV, "");
    const state = await gateState(`card:${q.id}`, "production", { kind: "product", id: productId });
    expect(state.approvals).toEqual([]);
  });

  it("joins no group: Proof session is still no Production approver anywhere", async () => {
    const world = await loadRoleWorld();
    expect(world.fixture?.personId).toBe(proof.id);
    expect(addresseesOf({ kind: "group", group: "production", scope: { kind: "product", id: productId } }, world)).not.toContain(proof.id);
  });
});

describe("what stays refused to Proof session", () => {
  const refused = async (tool: string, proposal: unknown, pressedBy: string | null = "AFK-1") => {
    const q = await stored(tool, proposal);
    await expect(press(q.id, "Accept", pressedBy)).rejects.toMatchObject({ status: 403, message: PROOF_SESSION_ITEM_REFUSAL });
    expect(await gateVotes(`card:${q.id}`)).toEqual([]);
    expect((await getDeferredQuestion(q.id))?.answeredAt).toBeNull();
  };

  it("a repo on any other GitHub owner, on another host, or with no remote", async () => {
    await refused(DELIVERY_TOOL, pullRequests("elsewhere"));
    await refused(DELIVERY_TOOL, pullRequests("lab"));
    await refused(DELIVERY_TOOL, pullRequests("local"));
    await refused(DELIVERY_TOOL, pullRequests("no-such-repo"));
  });

  it("every other Delivery-tool kind, and a Policy card though it is a Policy approver", async () => {
    await refused(DELIVERY_TOOL, { kind: "delivery", target: "stg", commit: "abc1234" });
    await refused(DELIVERY_TOOL, { kind: "push-branch", action: "set", repo: "prs", proposed: "afk/line" });
    await refused(DELIVERY_TOOL, { kind: "remote", action: "set", repo: "prs", proposed: "https://github.com/fixture-org/other.git" });
    await refused(DELIVERY_TOOL, { kind: "target", action: "declare", name: "prd" });
    await refused(OPS_POLICY_TOOL, { action: "edit" });
    await refused(DECLARED_TOOL_CARD, { kind: "call", step: "prd" });
  });

  it("a press the proxy handed no steps' ref", async () => {
    await refused(DELIVERY_TOOL, pullRequests("prs"), null);
  });

  it("a board with no afk App, one GitHub gives no owner for, or one whose App's secret isn't given up yet", async () => {
    appOwner = null;
    await refused(DELIVERY_TOOL, pullRequests("prs"));
    appOwner = "throw";
    await refused(DELIVERY_TOOL, pullRequests("prs"));
    appOwner = "sealed";
    await refused(DELIVERY_TOOL, pullRequests("prs"));
  });

  it("a repo on the account the App was made under, which its record still names after a transfer", async () => {
    await refused(DELIVERY_TOOL, pullRequests("made-under"));
  });

  it("an App installed on another owner reaches nothing", async () => {
    appOwner = "fixture-org-2";
    await refused(DELIVERY_TOOL, pullRequests("prs"));
  });

  it("at the vote itself, the same as at the stored item", async () => {
    const verdict = await cardVote({ key: `card:${crypto.randomUUID()}`, tool: DELIVERY_TOOL, proposal: { kind: "delivery", target: "stg" }, productId, on: null, person: proof, approve: true, pressedBy: "AFK-1" });
    expect(verdict).toEqual({ kind: "refused", reason: PROOF_SESSION_ITEM_REFUSAL });
  });
});

describe("where Proof session can't exist", () => {
  const item = () => ({ tool: DELIVERY_TOOL, proposal: pullRequests("prs"), productId });

  it("production's board, a pinned copy and any board that doesn't name it give it no vote", async () => {
    for (const off of [{ [PROOF_SESSION_ENV]: "" }, { AFK_ENVIRONMENT_STAGING: "" }, { AFK_REAL_BOARD: "true" }]) {
      for (const [k, v] of Object.entries(off)) vi.stubEnv(k, v);
      const world = await loadRoleWorld();
      expect(world.fixture).toBeNull();
      expect(await proofSessionMayVote(world, proof.id, item())).toBe(false);
      vi.unstubAllEnvs();
      for (const [k, v] of Object.entries(STAGING)) vi.stubEnv(k, v);
    }
  });

  it("a product whose client isn't one of its fixture clients, and anyone who isn't it", async () => {
    const world = await loadRoleWorld();
    expect(await proofSessionMayVote(world, proof.id, item())).toBe(true);
    const narrowed: RoleWorld = { ...world, fixture: { ...world.fixture!, clientIds: world.fixture!.clientIds.filter((c) => c !== world.productClient.get(productId)) } };
    expect(await proofSessionMayVote(narrowed, proof.id, item())).toBe(false);
    expect(await proofSessionMayVote(world, "p-someone", item())).toBe(false);
  });
});
