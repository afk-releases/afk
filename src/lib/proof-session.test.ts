// Proof session (AFK-9601): the fixture identity a proof's steps answer as
// on a staging board. Its reach from the board's record, each reader of the
// role world counting it or leaving it out, the steps token's ref, and the
// seed that makes it.

import { describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import { createClient } from "./store/bound/clients";
import { deleteSetting, getSetting, setSetting } from "./store/bound/settings";
import { personByIdentity, signInPerson } from "./store/bound/people";
import { groupsAt, heldBy, isFixtureIdentity, loadRoleWorld, roleAt, sightIn, type RoleWorld } from "./roles";
import { addresseesOf, answerRefusal, peopleOf } from "./owners";
import { accountRefusal, peopleWithRoleAt, pickerWarning } from "./account-holder";
import { nobodyHolds } from "./inbox-address";
import { groupNames, sourceText } from "./approvals";
import { PROOF_SESSION_ENV, PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT, fixtureAccept, isProofSessionPerson, proofSessionOn } from "./proof-session";
import { ensureProofSession } from "./hub-seed-proof-session";
import { peopleAt } from "./people-view";
import { ownerFromBody } from "./owners";
import { mintLinkCode } from "./hub-sign-in";
import { createProduct } from "./store/bound/products";
import { readEnvironmentToken } from "./gateway/environment-driver";
import { SEED_STAMP_KEY } from "./hub-seed-keep";

const C1 = { kind: "client", id: "c1" } as const;
const P1 = { kind: "product", id: "p1" } as const;

/** A fixture board: Laurence is Admin at All clients, and Proof session has its reach. */
function world(over: Partial<RoleWorld> = {}): RoleWorld {
  return {
    hub: true,
    chartAdminIds: new Set(["p-laurence"]),
    chartPending: [],
    macPersonId: null,
    grants: [],
    mappings: [],
    groups: new Map(),
    productClient: new Map([["p1", "c1"], ["p2", "c2"]]),
    fixture: { personId: "p-proof", clientIds: ["c1", "c2", "c3"] },
    ...over,
  };
}

const STAGING = { [PROOF_SESSION_ENV]: "1", AFK_ENVIRONMENT_STAGING: "1", AFK_REAL_BOARD: "false" };

describe("Proof session's reach, from the board's record", () => {
  it("is Admin and a Policy approver at each client on the board, never at All clients", () => {
    const w = world();
    expect(heldBy(w, "p-proof")).toHaveLength(6);
    expect(roleAt(w, "p-proof", { kind: "all" })).toBeNull();
    expect(roleAt(w, "p-proof", P1)?.role).toBe("admin");
    // A client with no product yet is its too.
    expect(roleAt(w, "p-proof", { kind: "client", id: "c3" })?.role).toBe("admin");
    expect(groupsAt(w, "p-proof", P1).map((g) => g.role)).toEqual(["policy"]);
    expect(sightIn(w, "p-proof")).toEqual({ all: null, clients: { c1: "admin", c2: "admin", c3: "admin" }, products: { p1: "admin", p2: "admin" } });
    expect(sourceText(heldBy(w, "p-proof")[0].source)).toBe("afk, on this fixture board");
  });

  it("holds nothing where the board gives it no reach, a grant to it included", () => {
    const w = world({ fixture: null, grants: [] });
    expect(heldBy(w, "p-proof")).toEqual([]);
    expect(isFixtureIdentity(w, "p-proof")).toBe(false);
    expect(peopleOf(w)).not.toContain("p-proof");
  });

  it("is on only where the deploy names it on a staging hub that is no real board", () => {
    expect(proofSessionOn(STAGING)).toBe(true);
    expect(proofSessionOn({ ...STAGING, [PROOF_SESSION_ENV]: undefined })).toBe(false);
    expect(proofSessionOn({ ...STAGING, AFK_ENVIRONMENT_STAGING: undefined })).toBe(false);
    expect(proofSessionOn({ ...STAGING, AFK_REAL_BOARD: "true" })).toBe(false);
    expect(proofSessionOn({ ...STAGING, AFK_REAL_BOARD: "1" })).toBe(false);
  });

  it("is read on each read of the role world: the person, the stamp and every client, one made since included", async () => {
    const stamp = await getSetting(SEED_STAMP_KEY);
    try {
      await setSetting(SEED_STAMP_KEY, "seeded");
      const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
      const before = await loadRoleWorld(true, STAGING);
      expect(before.fixture?.personId).toBe(proof.id);
      const later = await createClient(`Fixture ${Math.random()}`, "FXA");
      const after = await loadRoleWorld(true, STAGING);
      expect(after.fixture?.clientIds).toContain(later.id);
      expect(roleAt(after, proof.id, { kind: "client", id: later.id })?.role).toBe("admin");
      // Off the deploy's word, or without the stamp, it holds nothing.
      expect((await loadRoleWorld(true, { ...STAGING, [PROOF_SESSION_ENV]: undefined })).fixture).toBeNull();
      await deleteSetting(SEED_STAMP_KEY);
      expect((await loadRoleWorld(true, STAGING)).fixture).toBeNull();
      expect(await isProofSessionPerson(proof.id)).toBe(true);
    } finally {
      if (stamp) await setSetting(SEED_STAMP_KEY, stamp);
      else await deleteSetting(SEED_STAMP_KEY);
    }
  });
});

describe("each reader of the role world", () => {
  const w = world();

  it("counts it where it can answer: steerers, Admins and Policy approvers", () => {
    expect(addresseesOf({ kind: "steer", scope: P1 }, w)).toEqual(["p-laurence", "p-proof"]);
    expect(addresseesOf({ kind: "admins", scope: C1 }, w)).toEqual(["p-laurence", "p-proof"]);
    expect(addresseesOf({ kind: "group", group: "policy", scope: P1 }, w)).toEqual(["p-proof"]);
    // Never a Production or Guardrail approver.
    expect(addresseesOf({ kind: "group", group: "production", scope: P1 }, w)).toEqual([]);
    expect(addresseesOf({ kind: "group", group: "guardrail", scope: P1 }, w)).toEqual([]);
    // Nor at All clients, where it holds nothing.
    expect(addresseesOf({ kind: "admins", scope: { kind: "all" } }, w)).toEqual(["p-laurence"]);
  });

  it("counts it as a Policy approver nobody else holds, and names it among the group", () => {
    expect(nobodyHolds("policy", P1, w)).toBe(false);
    expect(nobodyHolds("production", P1, w)).toBe(true);
    expect(groupNames(w, "policy", P1, new Map([["p-proof", PROOF_SESSION_NAME]]))).toEqual([PROOF_SESSION_NAME]);
  });

  it("leaves it out of who holds a role at a scope, so a held account still runs unowned work", () => {
    expect(peopleWithRoleAt(w, P1)).toEqual(["p-laurence"]);
    const seat = { name: "kiro-seat", provider: "kiro" as const, holder: { id: "p-laurence", name: "Laurence" } };
    const people = peopleWithRoleAt(w, P1);
    expect(accountRefusal(seat, null, () => people)).toBeNull();
    expect(pickerWarning(seat, people)).toBeNull();
  });

  it("lets it answer owned work without taking it, and nobody else past the owner", () => {
    const owner = { id: "p-laurence", name: "Laurence" };
    expect(answerRefusal(owner, { id: "p-proof", name: PROOF_SESSION_NAME }, "FIX-1", true)).toBeNull();
    expect(answerRefusal(owner, { id: "p-jo", name: "Jo" }, "FIX-1")).toMatch(/Only Laurence/);
  });
});

describe("its seed", () => {
  const store = (stamp: string | null, had: { id: string; name: string } | null) => {
    const made: string[] = [];
    return {
      made,
      getSetting: async () => stamp,
      personByIdentity: async () => (had ? { ...had, email: null, firstSeenAt: "2026-11-24T00:00:00Z" } : null),
      signInPerson: async (a: { issuer: string; subject: string; name: string }) => {
        made.push(`${a.issuer} ${a.subject} ${a.name}`);
        return { id: had?.id ?? "p-new", name: a.name, email: null, firstSeenAt: "2026-11-24T00:00:00Z" };
      },
    };
  };

  it("makes it only where the store holds the fixture seed's stamp, under its own identity", async () => {
    const none = store(null, null);
    expect(await ensureProofSession(none)).toMatch(/no fixture seed's stamp/);
    expect(none.made).toEqual([]);
    const fresh = store("seeded", null);
    expect(await ensureProofSession(fresh)).toMatch(/Proof session made/);
    expect(fresh.made).toEqual(["afk:fixture proof-session Proof session"]);
    const kept = store("seeded", { id: "p-proof", name: PROOF_SESSION_NAME });
    expect(await ensureProofSession(kept)).toMatch(/is on the board/);
    expect(kept.made).toEqual([]);
  });

  it("is made on the store with the identity no sign-in maps", async () => {
    const person = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    expect((await personByIdentity(PROOF_SESSION_ISSUER, PROOF_SESSION_SUBJECT))?.id).toBe(person.id);
    expect(PROOF_SESSION_ISSUER).not.toMatch(/^https?:/);
  });
});

describe("the steps token's ref", () => {
  it("is read on a proof's steps alone, as a todo's ref", async () => {
    const { mintEnvironmentToken } = await import("./gateway/environment-token");
    const { gatewayPublicKey } = await import("./gateway/token");
    const { createPublicKey } = await import("node:crypto");
    const key = createPublicKey(gatewayPublicKey()).export({ type: "spki", format: "der" }).toString("base64");
    const host = "stg.example.test";
    const steps = mintEnvironmentToken(host, Date.now(), 3600, "steps", "AFK-9601");
    expect(steps).toMatch(/^afkenv1\.stg\.example\.test\.\d+\.\d+\.steps\.AFK-9601\.[0-9a-f]+$/);
    expect(readEnvironmentToken(steps, key)).toMatchObject({ host, steps: true, session: "AFK-9601" });
    // Without a ref, the steps as before.
    const bare = readEnvironmentToken(mintEnvironmentToken(host, Date.now(), 3600, "steps"), key);
    expect(bare).toMatchObject({ steps: true });
    expect(bare?.session).toBeUndefined();
    // A ref on any other kind, or not a todo's, is never minted.
    expect(() => mintEnvironmentToken(host, Date.now(), 3600, "proof", "AFK-9601")).toThrow(/proof's steps alone/);
    expect(() => mintEnvironmentToken(host, Date.now(), 3600, "steps", "afk-1")).toThrow(/proof's steps alone/);
  });

  it("refuses a ref the hub did not sign, or one on another kind", () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const iat = Math.floor(Date.now() / 1000);
    const sign = (body: string) => `${body}.${createSign("sha256").update(body).sign(pair.privateKey).toString("hex")}`;
    expect(readEnvironmentToken(sign(`afkenv1.h.test.${iat}.${iat + 60}.proof.AFK-1`), key)).toBeNull();
    // A ref spliced into a signed token without one breaks its signature.
    const signed = sign(`afkenv1.h.test.${iat}.${iat + 60}.steps`);
    const spliced = signed.replace(".steps.", ".steps.AFK-1.");
    expect(readEnvironmentToken(spliced, key)).toBeNull();
    expect(readEnvironmentToken(sign(`afkenv1.h.test.${iat}.${iat + 60}.steps.AFK-1`), key)).toMatchObject({ session: "AFK-1" });
  });
});

describe("a fixture identity's Accept (AFK-12333)", () => {
  it("is one a proof's steps pressed or Proof session answered, never a person's", async () => {
    const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    const person = await signInPerson({ issuer: "https://idp.test", subject: `accepter-${Math.random()}`, name: "Accepter" });
    const answers = [{ answeredBy: { id: person.id } }, { answeredBy: { id: person.id }, pressedBy: "AFK-1" }, { answeredBy: { id: proof.id } }, { answeredBy: null }];
    expect(await Promise.all(answers.map((q) => fixtureAccept(q)))).toEqual([false, true, true, false]);
  });
});

describe("People and who owns work", () => {
  async function board() {
    const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    const laurence = await signInPerson({ issuer: "https://idp.test", subject: `laurence-${Math.random()}`, name: "Laurence" });
    const client = await createClient(`Fixture ${Math.random()}`, "FXB");
    const product = await createProduct(`Fixture product ${Math.random()}`, { clientId: client.id });
    const w = world({
      chartAdminIds: new Set([laurence.id]),
      productClient: new Map([[product.id, client.id]]),
      fixture: { personId: proof.id, clientIds: [client.id] },
    });
    return { proof, laurence, client, product, w };
  }

  it("draws its row with afk's own source, no menu to change it, never signing in, and leaves it out of Add person…", async () => {
    const { proof, laurence, client, w } = await board();
    const all = await peopleAt({ kind: "all" }, laurence.id, w);
    const row = all.people.find((p) => p.person.id === proof.id)!;
    expect(row).toMatchObject({ fixture: true, person: { lastSeenAt: null, email: null }, pending: false });
    expect(all.candidates.map((c) => c.id)).not.toContain(proof.id);
    expect(all.candidates.map((c) => c.id)).toContain(laurence.id);
    const here = await peopleAt({ kind: "client", id: client.id }, laurence.id, w);
    expect(here.people.find((p) => p.person.id === proof.id)).toMatchObject({ fixture: true, role: { role: "admin", from: { source: { kind: "fixture" } } } });
    expect(here.approvers.find((a) => a.group === "policy")!.members.map((m) => m.id)).toEqual([proof.id]);
    expect(here.approvers.find((a) => a.group === "production")!.members).toEqual([]);
  });

  it("is never made an owner by Reassign…, and never given a sign-in by a link code", async () => {
    const { proof, product } = await board();
    expect(await ownerFromBody({ personId: proof.id }, { kind: "product", id: product.id })).toEqual({ error: "Proof session is a fixture identity, and owns no work" });
    await expect(mintLinkCode({ id: proof.id, name: PROOF_SESSION_NAME })).rejects.toThrow(/never signs in/);
  });
});

describe("what agents are told of Proof session's items (AFK-9601)", () => {
  it("tells a Do through staging_steps that such an item is its own act, never the user's, and what stays a person's", async () => {
    const { stagingReadsTools } = await import("./tools/staging-reads");
    const steps = stagingReadsTools({ productId: "p", sessionId: "s" }).find((t) => t.name === "staging_steps")!.description;
    expect(steps).toContain("your steps answer as Proof session on what records a decision about fixture work");
    expect(steps).toContain("Such an item on the fixture board is your own act through these steps, never an Ask or a Question for the user: press it yourself.");
    // A fixture product's Pull requests item is Proof session's too (AFK-11839), and every other Delivery stays a person's.
    expect(steps).toContain("and a fixture product's Pull requests item, stored or live, for a repo on the GitHub owner of staging's own afk App (AFK-11839).");
    for (const kept of ["any other Delivery or a tool's permission", "an ask's paste or hand-back", "a trust todo's Done or reopening", "a by-eye check", "an override of an origin's answer", "a kick-off's feedback line", "a step that proves only a person's own act"]) {
      expect([kept, steps.includes(kept)]).toEqual([kept, true]);
    }
    // A kick-off, its sitting, a proposal and What to place next are Proof session's to answer (AFK-9887).
    expect(steps).toContain("Hold a kick-off and its sitting's start, answers, place, message, Finish and End, a proposal's or What to place next's answer and messages (each told to the product manager as Proof session's)");
  });

  it("tells the ops manager, in its composed briefing, never to make one an Ask or a Question for the user", async () => {
    const { seatBriefings } = await import("./seat-briefings");
    const ops = (await seatBriefings()).find((s) => s.seat === "ops")!.briefings.map((b) => b.text).join("\n");
    expect(ops).toContain("On staging's fixture board, an item Proof session may answer is the asking Do's own act through its steps lease: never an Ask or a Question for the user.");
    expect(ops).toContain("Still a person's there: every Delivery but a fixture repo's Pull requests item, a permission, an override, a held setting, an ask's paste or hand-back, a trust todo, a by-eye check, a terminal, a screen's control, an owner, a kick-off's feedback line, and a Question asking a person's own word, such as consent to a click op's next use, which Proof session's answer can't give.");
  });
});

describe("an ask Proof session sends back or declines (AFK-9601)", () => {
  it("writes its body line as Proof session's, and tells the ops manager so, never as the user's", async () => {
    const { createProduct: make } = await import("./store/bound/products");
    const { fileHold } = await import("./store/bound/todo-writes");
    const { getTodo } = await import("./store/bound/products");
    const { sendBack, decline } = await import("./ask-send-back");
    const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    const product = await make(`Asks ${Math.random()}`);
    const { setProductRole } = await import("./store/bound/products");
    await setProductRole(product.id, "ops_manager", true);
    const ask = async () =>
      (await fileHold({ productId: product.id, hold: "ask", title: "Take a tap", body: "x", action: null, check: null, filedBy: { creator: "agent", sessionId: null }, forTodos: [] })).hold;
    const told: string[] = [];
    const world = { tell: async (_p: string, task: { toString(): string }) => (told.push(String(task)), "message" as const) };
    const one = await ask();
    await sendBack(one.ref, "the step names no key", { person: { id: proof.id, name: PROOF_SESSION_NAME }, world: world as never });
    expect((await getTodo(one.id))!.body).toContain("**Sent back** by Proof session, a proof's steps on this fixture board,");
    const two = await ask();
    await decline(two.ref, "a fixture's", { person: { id: proof.id, name: PROOF_SESSION_NAME }, world: world as never });
    expect((await getTodo(two.id))!.body).toContain("**Declined** by Proof session, a proof's steps on this fixture board,");
    expect(told).toHaveLength(2);
    for (const t of told) expect(t).not.toMatch(/The user/);
  });
});
