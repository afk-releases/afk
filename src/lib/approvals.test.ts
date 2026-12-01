// Approvals that name who may give them (AFK-1041, ADR 0079): which group a
// card is, who may vote, how different approvers are counted, held settings,
// the provider-only lock and Audit's record.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listDecisions } from "./store/bound/audit";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { addGroupMapping, grantRole } from "./store/bound/roles";
import { deleteSetting } from "./store/bound/settings";
import { signInOnHub } from "./hub-sign-in";
import { approvalsLapsed, cardWhat, countLine, gateState, gateStates, groupOfCard, isProductionStep, neededAt, recordDecision, voteOnGate } from "./approvals";
import type { Gate } from "./approvals-types";
import { answerHeld, askProviderOnly, setApprovalsNeeded, withdrawHeld } from "./held-settings";
import { PROVIDER_ONLY_KEY, loadRoleWorld, roleAt } from "./roles";
import { auditCsv, auditRow, monthWindow } from "./audit";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, REPO_GUARDS_CARD } from "./transcript";
import type { Actor } from "./domain/jobs";

describe("what an approved push branch card records (AFK-10294)", () => {
  it("says the push branch set, or cleared", () => {
    const card = { kind: "push-branch", repo: "api", current: null };
    expect(cardWhat(DELIVERY_TOOL, { ...card, action: "set", proposed: "afk/line" }, "Acme")).toBe("setting Acme's api push branch to afk/line");
    expect(cardWhat(DELIVERY_TOOL, { ...card, action: "remove", current: "afk/line", proposed: null }, "Acme")).toBe("clearing Acme's api push branch");
  });
});

describe("what an approved pull-request mode card records (AFK-10411)", () => {
  it("says the repo set to land through pull requests, or straight onto main", () => {
    const card = { kind: "pull-requests", repo: "api", current: null };
    expect(cardWhat(DELIVERY_TOOL, { ...card, action: "set", proposed: "by rebase" }, "Acme")).toBe("setting Acme's api to land through pull requests");
    expect(cardWhat(DELIVERY_TOOL, { ...card, action: "remove", current: "by rebase", proposed: null }, "Acme")).toBe("setting Acme's api to land straight onto main");
  });
});

describe("which group a card waits on", () => {
  it("gives every delivery card and a prd tool card to Production, a policy write to Policy, and the rest to whoever steers", () => {
    expect(groupOfCard(DELIVERY_TOOL, { kind: "delivery", target: "stg" })).toBe("production");
    expect(groupOfCard(DELIVERY_TOOL, { kind: "target", action: "declare", name: "hub" })).toBe("production");
    expect(groupOfCard(REPO_GUARDS_CARD, { kind: "repo-guards", repo: "app", changes: [] })).toBe("guardrail");
    expect(groupOfCard(OPS_POLICY_TOOL, { action: "edit" })).toBe("policy");
    expect(groupOfCard(DECLARED_TOOL_CARD, { kind: "call", step: "prd" })).toBe("production");
    expect(groupOfCard(DECLARED_TOOL_CARD, { kind: "call", step: "stg" })).toBeNull();
    expect(groupOfCard(DECLARED_TOOL_CARD, { kind: "declaration", spec: { steps: [{ step: "stg" }, { step: "prd" }] } })).toBe("production");
    expect(groupOfCard("Bash", { command: "ls" })).toBeNull();
  });

  it("reads prd, prod and production as whole words of a step's name", () => {
    expect(isProductionStep("prd")).toBe(true);
    expect(isProductionStep("hub-prd")).toBe(true);
    expect(isProductionStep("production")).toBe(true);
    expect(isProductionStep("product-site")).toBe(false);
    expect(isProductionStep("stg")).toBe(false);
  });
});

/** A hub with a client, a product, and its Production, Policy and Guardrail approvers from provider groups. */
async function hub() {
  const iss = `https://idp-${Math.random()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  const client = await createClient(`Approvals ${Math.random()}`);
  const product = await createProduct(`approvals-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const tag = Math.random().toString(36).slice(2);
  const prd = `afk-prd-${tag}`;
  const guard = `afk-guard-${tag}`;
  const members = `afk-members-${tag}`;
  await addGroupMapping({ value: prd, scope: { kind: "client", id: client.id }, role: "production", by: null });
  await addGroupMapping({ value: guard, scope: { kind: "all" }, role: "guardrail", by: null });
  await addGroupMapping({ value: members, scope: { kind: "client", id: client.id }, role: "member", by: null });
  const sign = (subject: string, name: string, groups: string[]) =>
    signInOnHub({ issuer: iss, subject, name, email: null, groups, signedInAt: new Date().toISOString() });
  const avery = await sign("avery", "Avery Quinn", [prd, guard, members]);
  const sam = await sign("sam", "Sam Okafor", [prd, members]);
  const jo = await sign("jo", "Jo Bell", [guard, members]);
  const tom = await sign("tom", "Tom Reed", [members]);
  return { iss, client, product, prd, guard, members, avery, sam, jo, tom, sign };
}

function deliveryGate(productId: string, key = `card:${Math.random()}`): Gate {
  return { key, group: "production", scope: { kind: "product", id: productId }, what: "delivering fixture abc to prd", on: "FIX-1" };
}

describe("a gate on a hub", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await deleteSetting(PROVIDER_ONLY_KEY);
  });

  it("refuses anyone outside its group, saying who may by name where it has members", async () => {
    const h = await hub();
    const verdict = await voteOnGate(deliveryGate(h.product.id), h.tom, "approve");
    expect(verdict.kind).toBe("refused");
    expect(verdict.kind === "refused" && verdict.reason).toMatch(/Only Production approvers at approvals-.* can answer it: Avery Quinn and Sam Okafor\./);
  });

  it("tells an Admin who presses on an empty group that they can fill it on People, with the link", async () => {
    const h = await hub();
    const gate: Gate = { key: `amendment:${Math.random()}`, group: "policy", scope: { kind: "product", id: h.product.id }, what: "accepting a Security standard amendment", on: "FIX-2" };
    const verdict = await voteOnGate(gate, h.avery, "approve");
    expect(verdict).toEqual({
      kind: "refused",
      reason: `Nobody is a Policy approver at ${h.product.name} yet, so nobody can answer it. You're an Admin there, so you can make yourself or someone else a Policy approver on People, in the Settings of ${h.product.name}.`,
      people: `/p/${h.product.slug}/settings#people`,
    });
  });

  it("tells anyone else who presses on an empty group which Admins can fill it", async () => {
    const h = await hub();
    // Production approvers are the first client's: a product of another client has none.
    const other = await createProduct(`approvals-${Math.random().toString(36).slice(2)}`, { clientId: (await createClient(`Approvals ${Math.random()}`)).id });
    const verdict = await voteOnGate(deliveryGate(other.id), h.tom, "approve");
    expect(verdict).toEqual({
      kind: "refused",
      reason: `Nobody is a Production approver at ${other.name} yet, so nobody can answer it. Avery Quinn, an Admin of ${other.name}, can make someone one on People, in the Settings of ${other.name}.`,
      people: `/p/${other.slug}/settings#people`,
    });
  });

  it("tells the asker who is a group's only member that it needs a second, not that nobody is one", async () => {
    const h = await hub();
    const scope = { kind: "product" as const, id: h.product.id };
    await grantRole({ personId: h.sam.id, scope, role: "policy", by: h.avery });
    const gate: Gate = { key: `held:${Math.random()}`, group: "policy", scope, what: "lowering Policy approvals", on: null, notBy: h.sam.id };
    const verdict = await voteOnGate(gate, h.sam, "approve");
    expect(verdict.kind === "refused" && verdict.reason).toBe(
      `You asked for this, so it waits for another Policy approver. You're the only Policy approver at ${h.product.name}, so it needs a second. Avery Quinn, an Admin of ${h.product.name}, can make someone one on People, in the Settings of ${h.product.name}.`,
    );
    // Read by someone else, it names who asked.
    expect(await voteOnGate(gate, h.tom, "approve")).toMatchObject({
      kind: "refused",
      reason: `Sam Okafor is the only Policy approver at ${h.product.name}, and asked for it, so it needs a second. Avery Quinn, an Admin of ${h.product.name}, can make someone one on People, in the Settings of ${h.product.name}.`,
    });
  });

  it("goes ahead at 1 on its first approval", async () => {
    const h = await hub();
    expect((await voteOnGate(deliveryGate(h.product.id), h.sam, "approve")).kind).toBe("go");
  });

  it("at 2, waits on one approval, counts the same person once, and goes on a second person's", async () => {
    const h = await hub();
    expect(await setApprovalsNeeded({ kind: "product", id: h.product.id }, "production", 2, h.avery)).toEqual({ kind: "set", needed: 2 });
    const gate = deliveryGate(h.product.id);
    const first = await voteOnGate(gate, h.sam, "approve");
    expect(first.kind).toBe("waiting");
    expect(first.kind === "waiting" && countLine(first.state)).toBe("1 of 2 approved · Sam Okafor");
    expect((await voteOnGate(gate, h.sam, "approve")).kind).toBe("waiting");
    const second = await voteOnGate(gate, h.avery, "approve");
    expect(second.kind).toBe("go");
    // Both approvals are in Audit, each with its group and where it came from.
    // Two votes can share a millisecond, and Audit lists by time alone, so their order here is the person's.
    const rows = (await listDecisions({ productId: h.product.id })).filter((d) => d.gate === gate.key);
    expect(rows.map((r) => [r.personName, r.asRole, r.asSource, r.what]).sort((a, b) => a[0].localeCompare(b[0]))).toEqual([
      ["Avery Quinn", "Production approver", `Provider group ${h.prd}`, "Approved delivering fixture abc to prd, the second of 2"],
      ["Sam Okafor", "Production approver", `Provider group ${h.prd}`, "Approved delivering fixture abc to prd, the first of 2"],
    ]);
  });

  it("settles on one Decline, whatever approvals it already had", async () => {
    const h = await hub();
    await setApprovalsNeeded({ kind: "product", id: h.product.id }, "production", 2, h.avery);
    const gate = deliveryGate(h.product.id);
    await voteOnGate(gate, h.sam, "approve");
    expect(await voteOnGate(gate, h.avery, "decline", { note: "Wait for Friday" })).toMatchObject({ kind: "declined" });
    const decline = (await listDecisions({ productId: h.product.id })).find((d) => d.gate === gate.key && d.verdict === "decline");
    expect(decline?.what).toBe('Declined delivering fixture abc to prd: "Wait for Friday"');
  });

  it("stops counting an approver who leaves the group, so an Accept no longer stands", async () => {
    const h = await hub();
    await setApprovalsNeeded({ kind: "product", id: h.product.id }, "production", 2, h.avery);
    const id = `q-${Math.random()}`;
    const gate = deliveryGate(h.product.id, `card:${id}`);
    await voteOnGate(gate, h.sam, "approve");
    expect((await voteOnGate(gate, h.avery, "approve")).kind).toBe("go");
    const card = { id, productId: h.product.id, card: { tool: DELIVERY_TOOL, proposal: { kind: "delivery" } } };
    expect(await approvalsLapsed(card)).toBeNull();
    await h.sign("sam", "Sam Okafor", [h.members]);
    expect(await approvalsLapsed(card)).toMatch(/1 of the 2 Production approvers/);
    expect((await gateState(gate.key, "production", gate.scope)).approvals.map((a) => a.name)).toEqual(["Avery Quinn"]);
  });

  it("reads several gates at once as it reads each alone, each with its own votes and number (AFK-2127)", async () => {
    const h = await hub();
    await setApprovalsNeeded({ kind: "product", id: h.product.id }, "production", 2, h.avery);
    const a = deliveryGate(h.product.id, `card:a-${Math.random()}`);
    const b = deliveryGate(h.product.id, `card:b-${Math.random()}`);
    await voteOnGate(a, h.sam, "approve");
    await voteOnGate(b, h.avery, "approve");
    const policy = { key: `amendment:${Math.random()}`, group: "policy" as const, scope: { kind: "client" as const, id: h.client.id } };
    const all = await gateStates([a, b, policy].map((g) => ({ key: g.key, group: g.group, scope: g.scope })));
    for (const g of [a, b, policy]) expect(all.get(g.key)).toEqual(await gateState(g.key, g.group, g.scope));
    expect(all.get(a.key)).toMatchObject({ needed: 2, approvals: [{ name: "Sam Okafor" }] });
    expect(all.get(b.key)).toMatchObject({ needed: 2, approvals: [{ name: "Avery Quinn" }] });
    expect(all.get(policy.key)).toMatchObject({ needed: 1, approvals: [] });
  });

  it("takes the narrowest number: a product's over its client's over All clients'", async () => {
    const h = await hub();
    const p = { kind: "product" as const, id: h.product.id };
    expect(await neededAt(p, "policy")).toEqual({ needed: 1, from: null });
    await setApprovalsNeeded({ kind: "client", id: h.client.id }, "policy", 3, h.avery);
    expect(await neededAt(p, "policy")).toEqual({ needed: 3, from: { kind: "client", id: h.client.id } });
  });
});

describe("held settings", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await deleteSetting(PROVIDER_ONLY_KEY);
  });

  it("raises a number at once, and holds a lowering for a Guardrail approver who isn't its asker", async () => {
    const h = await hub();
    const scope = { kind: "product" as const, id: h.product.id };
    await setApprovalsNeeded(scope, "production", 2, h.avery);
    const asked = await setApprovalsNeeded(scope, "production", 1, h.avery);
    expect(asked.kind).toBe("held");
    const held = asked.kind === "held" ? asked.held : null!;
    expect((await neededAt(scope, "production")).needed).toBe(2);
    // The asker can't approve it, and a Member who isn't a Guardrail approver can't either.
    expect(await answerHeld(held.id, h.avery, true, null)).toMatchObject({ kind: "refused", status: 403, error: expect.stringMatching(/^You asked for this, so it waits for another Guardrail approver\. Only Guardrail approvers at approvals-.* can answer it: .*Jo Bell/) });
    expect(await answerHeld(held.id, h.tom, true, null)).toMatchObject({ kind: "refused", status: 403 });
    expect(await answerHeld(held.id, h.jo, true, null)).toMatchObject({ kind: "settled", held: { outcome: "approved", settledBy: { id: h.jo.id } } });
    expect((await neededAt(scope, "production")).needed).toBe(1);
    const rows = await listDecisions({ productId: h.product.id });
    expect(rows.map((r) => r.what)).toContain(`Approved lowering Production approvals on ${h.product.name} to 1, asked for by Avery Quinn`);
    expect(rows.map((r) => r.what)).toContain(`Asked to lower Production approvals on ${h.product.name} to 1`);
  });

  it("lets only its asker withdraw it", async () => {
    const h = await hub();
    const scope = { kind: "product" as const, id: h.product.id };
    await setApprovalsNeeded(scope, "policy", 3, h.avery);
    const asked = await setApprovalsNeeded(scope, "policy", 2, h.avery);
    const id = asked.kind === "held" ? asked.held.id : "";
    expect(await withdrawHeld(id, h.jo)).toMatchObject({ kind: "refused", status: 403 });
    expect(await withdrawHeld(id, h.avery)).toMatchObject({ kind: "settled", held: { outcome: "withdrawn" } });
  });

  it("locks roles to the provider at once once approved, so afk's own grants stop counting", async () => {
    const h = await hub();
    const p = { kind: "product" as const, id: h.product.id };
    const priya = await h.sign("priya", "Priya Shah", []);
    await grantRole({ personId: priya.id, scope: p, role: "viewer", by: h.avery });
    expect(roleAt(await loadRoleWorld(), priya.id, p)?.role).toBe("viewer");
    const asked = await askProviderOnly(true, h.avery);
    expect(asked.kind).toBe("held");
    expect((await loadRoleWorld()).providerOnly).toBe(false);
    const id = asked.kind === "held" ? asked.held.id : "";
    expect(await answerHeld(id, h.jo, true, null)).toMatchObject({ kind: "settled" });
    const w = await loadRoleWorld();
    expect(w.providerOnly).toBe(true);
    expect(roleAt(w, priya.id, p)).toBeNull();
    // Provider roles and the chart's Admin are untouched.
    expect(roleAt(w, h.sam.id, p)?.role).toBe("member");
    expect(roleAt(w, h.avery.id, { kind: "all" })?.role).toBe("admin");
  });
});

describe("on a Mac", () => {
  beforeEach(() => vi.stubEnv("AFK_HUB", ""));
  afterEach(() => vi.unstubAllEnvs());

  it("needs one approval from its one person, and refuses a number or a lock", async () => {
    const client = await createClient(`Mac ${Math.random()}`);
    const product = await createProduct(`mac-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    const p = { kind: "product" as const, id: product.id };
    expect(await neededAt(p, "production")).toEqual({ needed: 1, from: null });
    expect(await voteOnGate(deliveryGate(product.id), null, "approve")).toMatchObject({ kind: "go" });
    expect(await setApprovalsNeeded(p, "production", 2, null)).toMatchObject({ kind: "error", status: 409 });
    expect(await askProviderOnly(true, null)).toMatchObject({ kind: "error", status: 409 });
  });

  it("records a decision as this Mac's person, Admin from this Mac", async () => {
    const client = await createClient(`Mac ${Math.random()}`);
    const product = await createProduct(`mac-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    await recordDecision({ person: null, kind: "setting", what: "Changed something", scope: { kind: "product", id: product.id } });
    const [row] = await listDecisions({ productId: product.id });
    expect(row).toMatchObject({ asRole: "Admin", asSource: "this Mac", what: "Changed something", clientId: client.id });
  });
});

describe("Audit's export", () => {
  it("writes the page's rows as CSV, quoting what needs it and defusing a formula", () => {
    const by: Actor = { id: "p", name: "Sam Okafor" };
    const csv = auditCsv([
      auditRow({
        id: "1",
        at: "2026-10-17T13:22:00.000Z",
        person: by,
        personName: by.name,
        asRole: "Production approver",
        asSource: "Entra group afk-prd",
        kind: "approval",
        verdict: "approve",
        what: 'Answered "Preset?": No, thanks',
        on: "SHOP-944",
        clientId: null,
        productId: null,
        gate: null,
        group: "production",
        policyDocId: "doc",
        policyAcceptedAt: "2026-10-01T00:00:00.000Z",
      }),
      { at: "x", who: "=cmd()", personId: null, as: "", source: "", kind: "role", what: "", on: null, policy: null, policyAcceptedAt: null },
    ]);
    expect(csv.split("\r\n")).toEqual([
      "When,Who,As,Source,Kind,What,On,Policy,Policy accepted",
      '2026-10-17T13:22:00.000Z,Sam Okafor,Production approver,Entra group afk-prd,approval,"Answered ""Preset?"": No, thanks",SHOP-944,doc,2026-10-01T00:00:00.000Z',
      "x,'=cmd(),,,role,,,,",
      "",
    ]);
  });

  it("reads a month as its window at the board's midnights, with the process in UTC (AFK-10044)", () => {
    const wasTz = process.env.TZ;
    process.env.TZ = "UTC";
    vi.stubEnv("AFK_TIME_ZONE", "Europe/London");
    try {
      // London's October starts in summer time and ends in winter's.
      expect(monthWindow("2026-10")).toEqual({ month: "2026-10", since: "2026-09-30T23:00:00.000Z", until: "2026-11-01T00:00:00.000Z" });
      expect(monthWindow("nonsense", new Date("2026-12-05T00:00:00Z")).month).toBe("2026-12");
      // 23:30 UTC on 31 May is 00:30 on 1 Jun on the board: June's, never May's.
      const late = new Date("2027-05-31T23:30:00.000Z");
      const june = monthWindow(null, late);
      expect(june).toEqual({ month: "2027-06", since: "2027-05-31T23:00:00.000Z", until: "2027-06-30T23:00:00.000Z" });
      expect(june.since <= late.toISOString() && late.toISOString() < june.until).toBe(true);
      expect(monthWindow("2027-05").until <= late.toISOString()).toBe(true);
      expect(monthWindow("2026-12").until).toBe("2027-01-01T00:00:00.000Z");
    } finally {
      if (wasTz === undefined) delete process.env.TZ;
      else process.env.TZ = wasTz;
      vi.unstubAllEnvs();
    }
  });
});
