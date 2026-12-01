import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { claimUntoldAmendments, getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { listDocVersions } from "@/lib/store/bound/doc-versions";
import { createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { listInboxPushes } from "@/lib/store/bound/inbox-pushes";
import { listDecisions } from "@/lib/store/bound/audit";
import { addGroupMapping } from "@/lib/store/bound/roles";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { SECURITY_STANDARD_TITLE } from "@/lib/domain/sessions";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { setApprovalsNeeded } from "@/lib/held-settings";
import { readInbox, inboxCount, summaryOf } from "@/lib/inbox";
import { inboxPushTick } from "@/lib/inbox-push";
import { EVERYTHING } from "@/lib/sight";
import { readHistory } from "@/lib/inbox-history";
import { amendmentDetail } from "@/lib/inbox/amendments";
import { securityAmendmentsAnsweredTask } from "@/lib/wakes";
import { NARROWING_RUBRIC } from "@/lib/narrowing";
import { NOTICE_SUBJECT } from "@/lib/notices";
import { signedDocAmendmentTools } from "@/lib/tools/signed-amendments";
import { POST as answer } from "@/app/api/products/[id]/amendments/[amendmentId]/route";
import { POST as opened } from "@/app/api/inbox/opened/route";
import { withRequestNote, type RequestNote } from "@/lib/request-note";

/*
 * AFK-7227: a Security standard change the Security lead files as narrowing
 * goes to afk's judge; found narrowing, it is written at once and reaches the
 * user as a notice in History, unread and counted nowhere, with Undo; a
 * widening, or anything the judge doesn't find narrowing, is an amendment as
 * before.
 */

// The judge's one turn, scripted: what it was asked, and what it says back.
const turns = vi.hoisted(() => ({ asked: [] as { call: string; prompt: string; rubric: string }[], say: "VERDICT: NARROWS" as string | null }));
// The judge reads why a call failed (AFK-9497), so it calls oneTurnOrWhy.
vi.mock(import("@/lib/one-turn"), async (actual) => ({
  ...(await actual()),
  oneTurnOrWhy: async (ask: { call: string; prompt: string; rubric: string }) => {
    turns.asked.push({ call: ask.call, prompt: ask.prompt, rubric: ask.rubric });
    return turns.say === null ? { why: "the scripted call failed" } : { said: turns.say };
  },
}));
// The account the Security lead's own calls run on: the judge's.
vi.mock(import("@/lib/session-pick"), async (actual) => ({
  ...(await actual()),
  ownCallAccount: async () => ({ id: "judge-account", provider: "anthropic" }) as never,
}));
// Whose document it was hears an Undo through a live or woken session, which these tests don't start:
// the stand-in keeps whose document it told, and the request note it ran under (AFK-4710).
const told = vi.hoisted(() => [] as { whose: string; note: unknown }[]);
vi.mock(import("@/lib/sitting"), async (actual) => {
  const { requestNote } = await import("@/lib/request-note");
  return {
    ...(await actual()),
    tellOwnerOfAmendments: async (_productId: string, whose: string) => {
      told.push({ whose, note: requestNote() });
    },
  };
});

const STANDARD = [
  "afk's security rules, changed only by an amendment the user accepts, with one exception: a change that only narrows may be written as a notice.",
  "",
  "## Secrets",
  "",
  "- Never in logs.",
  "- **One exception (AFK-1):** the gateway's Envoy takes its token from its environment.",
  "- **The M5's Mac agent** may read the login Keychain for its own token (AFK-1883).",
  "",
  "### Limits",
  "",
  "- **Client isolation.** Nothing lets one client reach another.",
  "",
].join("\n");
const KEYCHAIN = "- **The M5's Mac agent** may read the login Keychain for its own token (AFK-1883).\n";
const RETIRE = { title: "Known exceptions: the M5's Keychain exception is retired", body: "WHY-TEXT: the Mac agent stopped serving the board on 9 Nov.", old_string: KEYCHAIN, new_string: "" };

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) =>
  JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);

/** A product with an accepted Security standard and its Security lead's file_trust. */
async function board() {
  const product = await createProduct(`Notice ${randomUUID().slice(0, 8)}`);
  await setProductRole(product.id, "security_lead", true);
  const doc = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, STANDARD);
  await setDocAccepted(doc.id, true);
  const lead = await createSession("product", product.id, "Security pass", "security_lead");
  const tools = signedDocAmendmentTools(product.id, lead.id, "security_lead", "a change to the Security standard");
  return { product, doc, lead, tools };
}

/**
 * A hub where a provider group holds the product's Policy approvers, and
 * Avery is an Admin of every client outside it (AFK-7550): an Undo is a
 * Policy approver's alone. `laurence` signs in as a Policy approver.
 */
async function onHub(productId: string) {
  const iss = `https://idp-${randomUUID()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  const policy = `afk-policy-${randomUUID().slice(0, 8)}`;
  await addGroupMapping({ value: policy, scope: { kind: "product", id: productId }, role: "policy", by: null });
  const sign = (subject: string, name: string, groups: string[]) =>
    signInOnHub({ issuer: iss, subject, name, email: null, groups, signedInAt: new Date().toISOString() });
  return { policy, sign, laurence: () => sign("laurence", "Laurence Hartgill", [policy]), avery: () => sign("avery", "Avery Quinn", []) };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const undo = (productId: string, amendmentId: string, who: string, note: string) =>
  answer(
    new Request(`http://x/api/products/${productId}/amendments/${amendmentId}`, {
      method: "POST",
      headers: { "content-type": "application/json", [PERSON_HEADER]: who },
      body: JSON.stringify({ outcome: "undone", note }),
    }),
    { params: Promise.resolve({ id: productId, amendmentId }) },
  );

beforeEach(() => {
  told.length = 0;
  turns.asked.length = 0;
  turns.say = "It retires an exception and allows nothing new.\nVERDICT: NARROWS";
});

describe("a narrowing the Security lead files (criterion 1)", () => {
  it("goes to afk's judge, one call with no tools, which reads the whole standard and the lines, never the title, body or why", async () => {
    const { tools } = await board();
    await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    expect(turns.asked).toHaveLength(1);
    const [turn] = turns.asked;
    expect(turn).toMatchObject({ call: "narrowing-judge", rubric: NARROWING_RUBRIC });
    expect(turn.prompt).toContain(STANDARD);
    expect(turn.prompt).toContain(KEYCHAIN.trim());
    expect(turn.prompt).not.toContain("WHY-TEXT");
    expect(turn.prompt).not.toContain(RETIRE.title);
  });
});

describe("what code holds, whatever the judge answers (criterion 2)", () => {
  it("keeps a deletion under Limits an amendment, and the judge is never asked", async () => {
    const { tools } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, old_string: "- **Client isolation.** Nothing lets one client reach another.\n", narrowing: true });
    expect(filed).toMatchObject({ written: false, amendment_waits: expect.stringMatching(/code holds it as not narrowing: it takes text out under Limits/) });
    expect(turns.asked).toEqual([]);
    expect(await pendingAmendmentFor((await getTodo(filed.ref))!.id)).toMatchObject({ notice: null, outcome: null });
  });
});

describe("a doubt keeps it an amendment (criterion 3)", () => {
  for (const [what, say] of [
    ["an error", null],
    ["an unreadable answer", "It narrows, mostly."],
    ["a doubt", "Unsure whether the Keychain line guards anything else.\nVERDICT: AMENDMENT"],
  ] as const) {
    it(`on ${what}, files an ordinary amendment waiting in For you, and writes nothing`, async () => {
      const { tools, doc, product } = await board();
      turns.say = say;
      const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
      expect(filed.written).toBe(false);
      const trust = (await getTodo(filed.ref))!;
      expect(trust.state).toBe("open");
      const pending = (await pendingAmendmentFor(trust.id))!;
      expect(pending).toMatchObject({ outcome: null, notice: null });
      expect((await getDoc(doc.id))!.content).toBe(STANDARD);
      const item = (await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`);
      expect(item).toMatchObject({ product: { id: product.id }, subject: "Security standard amendment" });
    });
  }
});

describe("a change found narrowing (criteria 4 to 7)", () => {
  it("is written at once as a new version, its trust todo closed done, and lands in History as an unread notice counted nowhere", async () => {
    const { tools, doc, product } = await board();
    const before = await readInbox();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    expect(filed).toMatchObject({ written: true });
    expect((await getDoc(doc.id))!).toMatchObject({ content: STANDARD.replace(KEYCHAIN, ""), acceptedAt: expect.any(String) });
    expect((await listDocVersions(doc.id)).versions[0]).toMatchObject({ kind: "notice" });
    const trust = (await getTodo(filed.ref))!;
    expect(trust).toMatchObject({ state: "closed", outcome: "done" });
    const a = (await getAmendment(filed.amendment))!;
    expect(a).toMatchObject({ outcome: "accepted", answeredBy: null, notice: { openedAt: null, undone: null }, wrote: expect.any(Number) });

    // Never an item: no For you, no count anywhere, and nothing the push tick records, so no push.
    const inbox = await readInbox();
    expect(inbox.items.some((i) => i.key.includes(a.id))).toBe(false);
    expect(inbox.notices).toContainEqual({ key: `notice:${a.id}`, productId: product.id });
    expect(inboxCount(inbox)).toBe(inboxCount(before));
    expect(summaryOf(inbox).keys).toEqual(summaryOf(before).keys);
    const world = { read: readInbox, watched: () => false, notify: vi.fn(async () => 0), close: async () => {}, sightOf: async () => EVERYTHING };
    await inboxPushTick(world);
    await inboxPushTick(world, new Date(Date.now() + 10 * 60_000));
    expect((await listInboxPushes()).some((r) => r.key.includes(a.id))).toBe(false);
    expect(world.notify.mock.calls.flat().some((c) => JSON.stringify(c).includes(a.id))).toBe(false);

    const row = (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.notice?.id === a.id)!;
    expect(row).toMatchObject({ kind: "amendment", ref: trust.ref, subject: NOTICE_SUBJECT, title: RETIRE.title, settled: { how: "Written · Undo available" } });

    // Opening it marks it read, for History's "N new".
    const res = await opened(new Request("http://x/api/inbox/opened", { method: "POST", body: JSON.stringify({ key: `notice:${a.id}` }) }));
    expect(await res.json()).toEqual({ ok: true, opened: true });
    expect((await readInbox()).notices?.some((n) => n.key === `notice:${a.id}`) ?? false).toBe(false);
  });

  /* AFK-4710, Verification standard 2.44: the Security lead hears an Undo after the reply, as the server's own work, never the person's request. */
  it("tells the Security lead of an Undo outside the person's request", async () => {
    const { tools, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    const person = await (await onHub(product.id)).laurence();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    const res = await withRequestNote(note, () => undo(product.id, filed.amendment, `person:${person.id}`, "Not yet."));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(told.map((t) => t.whose)).toEqual(["security_lead"]));
    expect(told.map((t) => t.note)).toEqual([undefined]);
  });

  it("draws the diff, the judge's line and the why in its pane, and Undo writes the old lines back, naming the person, and tells the Security lead", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    const detail = await amendmentDetail((await getAmendment(filed.amendment))!);
    expect(detail).toMatchObject({ oldString: KEYCHAIN, newString: "", why: RETIRE.body, notice: { undo: "available", judged: "It retires an exception and allows nothing new." } });

    // One Policy approver, as most products have: Undo is theirs as it always was (AFK-7550 criterion 3).
    const person = await (await onHub(product.id)).laurence();
    expect((await undo(product.id, filed.amendment, `person:${person.id}`, "  ")).status).toBe(400);
    const res = await undo(product.id, filed.amendment, `person:${person.id}`, "The rehearsal Mac still runs the agent until Friday.");
    expect(res.status).toBe(200);
    expect((await getDoc(doc.id))!.content).toBe(STANDARD);
    expect((await listDocVersions(doc.id)).versions[0]).toMatchObject({ kind: "undo" });
    const undone = (await getAmendment(filed.amendment))!;
    expect(undone.notice!.undone).toMatchObject({ by: { id: person.id, name: "Laurence Hartgill" }, note: "The rehearsal Mac still runs the agent until Friday." });
    const row = (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.notice?.id === filed.amendment)!;
    expect(row.settled).toEqual({ how: "Undone", by: { id: person.id, name: "Laurence Hartgill" }, at: null, then: "" });
    expect((await amendmentDetail(undone)).notice).toMatchObject({ undo: "undone", undone: { by: { id: person.id } } });
    // Undone once: a second is refused.
    expect((await undo(product.id, filed.amendment, `person:${person.id}`, "again")).status).toBe(409);

    // The reason reaches the Security lead as its word against the change.
    const told = await claimUntoldAmendments(product.id, "security_lead");
    expect(told.map((t) => t.id)).toEqual([filed.amendment]);
    const trust = (await getTodo(filed.ref))!;
    const task = String(securityAmendmentsAnsweredTask([{ trustRef: trust.ref, trustTitle: trust.title, outcome: "accepted", note: null, undone: { note: undone.notice!.undone!.note, by: "Laurence Hartgill" } }]));
    expect(task).toContain("Laurence Hartgill undid it");
    expect(task).toContain("\"The rehearsal Mac still runs the agent until Friday.\"");
    expect(task).toContain("never file it as narrowing again");
  });

  it("is undone only by a person's press", async () => {
    const { tools, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    const res = await answer(
      new Request(`http://x/api/products/${product.id}/amendments/${filed.amendment}`, { method: "POST", body: JSON.stringify({ outcome: "undone", note: "no" }) }),
      { params: Promise.resolve({ id: product.id, amendmentId: filed.amendment }) },
    );
    expect(res.status).toBe(403);
    expect((await getAmendment(filed.amendment))!.notice!.undone).toBeNull();
  });

  it("reads Written, with no Undo, once the standard changes again in those lines", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    // A later change in the line beside it, as an accepted amendment writes one.
    turns.say = "VERDICT: AMENDMENT";
    const later = await run(tools, "file_trust", { title: "Envoy reads a file", body: "why", old_string: "from its environment.", new_string: "from a mounted file." });
    const { settlePendingAmendment } = await import("@/lib/amendments");
    await settlePendingAmendment((await pendingAmendmentFor((await getTodo(later.ref))!.id))!.id, "accepted", null, null);
    expect((await getDoc(doc.id))!.content).toContain("from a mounted file.");

    const row = (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.notice?.id === filed.amendment)!;
    expect(row.settled).toEqual({ how: "Written", at: null, then: "" });
    expect((await amendmentDetail((await getAmendment(filed.amendment))!)).notice).toMatchObject({ undo: "gone" });
    const person = await (await onHub(product.id)).laurence();
    const res = await undo(product.id, filed.amendment, `person:${person.id}`, "too late");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "the Security standard has changed in those lines since, so there is nothing to undo" });
  });
});

describe("who may Undo a notice (AFK-7550)", () => {
  it("refuses an Admin outside the product's Policy approvers, saying who may, and writes nothing (criterion 1)", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    const hub = await onHub(product.id);
    await hub.laurence();
    const avery = await hub.avery();
    const res = await undo(product.id, filed.amendment, `person:${avery.id}`, "I'd rather keep it.");
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/^Only Policy approvers at .* can answer it: Laurence Hartgill\.$/);
    expect((await getDoc(doc.id))!.content).not.toContain(KEYCHAIN);
    expect((await getAmendment(filed.amendment))!.notice!.undone).toBeNull();
    expect((await listDecisions({ productId: product.id })).filter((d) => d.gate === `amendment:${filed.amendment}`)).toEqual([]);
  });

  it("lets one of several Policy approvers undo it alone, recorded as the gate's decline with their reason (criterion 2)", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    const hub = await onHub(product.id);
    const avery = await hub.avery();
    expect(await setApprovalsNeeded({ kind: "product", id: product.id }, "policy", 2, avery)).toEqual({ kind: "set", needed: 2 });
    const person = await hub.laurence();
    const sam = await hub.sign("sam", "Sam Okafor", [hub.policy]);
    expect((await amendmentDetail((await getAmendment(filed.amendment))!)).notice!.approvers.map((p) => p.id).sort()).toEqual([person.id, sam.id].sort());

    const res = await undo(product.id, filed.amendment, `person:${person.id}`, "The rehearsal Mac still runs the agent until Friday.");
    expect(res.status).toBe(200);
    expect((await getDoc(doc.id))!.content).toBe(STANDARD);
    const rows = (await listDecisions({ productId: product.id })).filter((d) => d.gate === `amendment:${filed.amendment}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ verdict: "decline", personName: "Laurence Hartgill", asRole: "Policy approver", what: expect.stringContaining('"The rehearsal Mac still runs the agent until Friday."') });
    // Undone once: Sam's second is refused, and records nothing.
    expect((await undo(product.id, filed.amendment, `person:${sam.id}`, "again")).status).toBe(409);
    expect((await listDecisions({ productId: product.id })).filter((d) => d.gate === `amendment:${filed.amendment}`)).toHaveLength(1);
  });
});

describe("a widening (criterion 8)", () => {
  it("still arrives as an amendment, unchanged, and no judge is asked", async () => {
    const { tools, doc } = await board();
    const filed = await run(tools, "file_trust", { title: "The rehearsal Mac may read the Keychain too", body: "why", old_string: "the login Keychain", new_string: "the login Keychain and the rehearsal Mac's" });
    expect(filed.written).toBeUndefined();
    expect(turns.asked).toEqual([]);
    const pending = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    expect(pending).toMatchObject({ outcome: null, notice: null, document: "security_lead" });
    expect((await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`)).toMatchObject({ subject: "Security standard amendment" });
    expect((await getDoc(doc.id))!.content).toBe(STANDARD);
  });

  it("filed as narrowing but judged a widening, waits as an amendment too", async () => {
    const { tools } = await board();
    turns.say = "It lets the rehearsal Mac read the Keychain.\nVERDICT: AMENDMENT";
    const filed = await run(tools, "file_trust", { title: "Widen", body: "why", old_string: "the login Keychain", new_string: "the login Keychain and the rehearsal Mac's", narrowing: true });
    expect(filed).toMatchObject({ written: false, amendment_waits: expect.stringMatching(/does more than narrow: It lets the rehearsal Mac read the Keychain\./) });
  });
});

describe("only the Security lead files a narrowing", () => {
  it("offers the mark on the Security standard's file_trust alone", async () => {
    const product = await createProduct(`Other ${randomUUID().slice(0, 8)}`);
    const s = await createSession("product", product.id, "Tech", "tech_lead");
    const fileTrust = signedDocAmendmentTools(product.id, s.id, "tech_lead", "x").find((t) => t.name === "file_trust")!;
    expect(JSON.stringify(fileTrust)).not.toContain("narrowing");
    const { tools } = await board();
    expect(JSON.stringify(tools.find((t) => t.name === "file_trust"))).toContain("narrowing");
  });
});

/* AFK-10265: a notice and its Undo each move the standard, as an Accept does, so each settles a waiting edit it left stale. */
describe("an edit a notice or its Undo left stale (AFK-10265)", () => {
  it("settles as not written once the notice rewrites the lines it quotes, and one that still applies waits", async () => {
    const { tools, product } = await board();
    turns.say = "VERDICT: AMENDMENT";
    const stale = await run(tools, "file_trust", { title: "The Keychain token is the agent's alone", body: "why", old_string: "for its own token (AFK-1883)", new_string: "for its own token alone (AFK-1883)" });
    const apart = await run(tools, "file_trust", { title: "Nothing in logs at all", body: "why", old_string: "- Never in logs.", new_string: "- Never in logs, nor in traces." });
    turns.say = "It retires an exception and allows nothing new.\nVERDICT: NARROWS";
    expect(await run(tools, "file_trust", { ...RETIRE, narrowing: true })).toMatchObject({ written: true });

    const settled = (await getAmendment(stale.amendment))!;
    expect(settled).toMatchObject({ outcome: "refused", answeredBy: null, note: expect.stringMatching(/no longer applies: the amendment does not apply to the Security standard/) });
    expect(await pendingAmendmentFor((await getTodo(apart.ref))!.id)).toMatchObject({ outcome: null });
    expect((await claimUntoldAmendments(product.id, "security_lead")).map((a) => a.id)).toContain(stale.amendment);
  });

  it("settles as not written once an Undo puts back the lines it was drafted over", async () => {
    const { tools, product } = await board();
    const filed = await run(tools, "file_trust", { ...RETIRE, narrowing: true });
    // Drafted over the standard as the notice left it, where the Keychain line no longer stands between these two.
    turns.say = "VERDICT: AMENDMENT";
    const joined = "the gateway's Envoy takes its token from its environment.\n\n### Limits";
    const waiting = await run(tools, "file_trust", { title: "Limits follow the exception", body: "why", old_string: joined, new_string: joined.replace("### Limits", "### The limits") });
    const person = await (await onHub(product.id)).laurence();
    expect((await undo(product.id, filed.amendment, `person:${person.id}`, "Not yet.")).status).toBe(200);
    expect(await getAmendment(waiting.amendment)).toMatchObject({ outcome: "refused", answeredBy: null });
  });
});
