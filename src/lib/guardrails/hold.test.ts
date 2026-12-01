// Held guardrail changes (AFK-1004, ADR 0081 as amended by AFK-2863): the
// manifest, the lander's verdict, the Security lead's final verdict and the
// widening it may ask for, who may judge, and what people see: an alert, or
// the item behind a Security lead that is off, never a diff to answer.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wakeRole = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, sessionId: "role" }));
const tellDoOnTodo = vi.fn(async (..._args: unknown[]) => true);
const sendPlatformMessage = vi.fn(async (..._args: unknown[]) => undefined);
type Live = { id: string; sendPlatformMessage: typeof sendPlatformMessage };
const liveRoleOf = vi.fn(async (..._args: unknown[]): Promise<Live | undefined> => undefined);
// The one door (AFK-2018) as these tests see it: told where `liveRoleOf` names a live session, else woken.
const tellOnce = async (to: { roleOf: { productId: string; job: string } }, say: (live: unknown) => Promise<{ message: string; event: unknown } | null>, opts: { wake?: object }): Promise<object> => {
  const live = await liveRoleOf(to.roleOf.productId, to.roleOf.job);
  const said = await say(live ?? null);
  if (!said) return { dropped: "nothing to say" };
  if (live) {
    await live.sendPlatformMessage(said.message, said.event);
    return { told: live };
  }
  const woke = (await wakeRole({ altitude: "product", id: to.roleOf.productId }, to.roleOf.job, { ...opts.wake, task: said.message })) as { ok: boolean; sessionId?: string; reason?: string };
  return woke.ok ? { woke: woke.sessionId } : { refused: woke.reason };
};
const tell = vi.fn(async (to: { roleOf: { productId: string; job: string } }, say: (live: unknown) => Promise<{ message: string; event: unknown } | null>, opts: { wake?: object; settled?: (r: object) => Promise<void> }) => {
  const r = await tellOnce(to, say, opts);
  await opts.settled?.(r);
  return r;
});
const ifWokenStartFails = vi.fn();
const toldHow = (r: object) => ("told" in r || "held" in r ? "message" : "woke" in r ? "wake" : null);
vi.mock("../session-manager", () => ({ sessionManager: { wakeRole, tellDoOnTodo, liveRoleOf, tell, ifWokenStartFails }, toldHow }));
vi.mock("../session-tells", () => ({ sessionTells: { tellDoOnTodo: (...a: unknown[]) => tellDoOnTodo(...a) } }));
// Called through, since hold.ts imports role-wakes.ts as it loads, before these consts exist.
vi.mock("../role-wakes", () => ({
  roleWakes: {
    wakeRole: (...a: Parameters<typeof wakeRole>) => wakeRole(...a),
    tell: (...a: Parameters<typeof tell>) => tell(...a),
    ifWokenStartFails: (...a: Parameters<typeof ifWokenStartFails>) => ifWokenStartFails(...a),
  },
}));

import { listDecisions } from "../store/bound/audit";
import { createDoc, setDocAccepted } from "../store/bound/docs";
import { createGuardrailHold, getGuardrailHold, judgeGuardrailHold } from "../store/bound/guardrail-holds";
import { createProduct, getTodo, setProductRole, setTodoHold, setTodoWait } from "../store/bound/products";
import * as sessionsStore from "../store/bound/sessions";
import { appendSessionEvent, createSession, recordSessionStatus, setSessionCliId } from "../store/bound/sessions";
import { deleteSetting, setSetting } from "../store/bound/settings";
import { createTodo } from "../store/bound/todo-writes";
import { type Product } from "../domain/products";
import { SECURITY_STANDARD_TITLE } from "../domain/sessions";
import { ALWAYS_GUARDED, GUARDRAILS_PATH, globToRegExp, guardedAmong, guardrailDigest, parseGuardrails } from "./manifest";
import {
  VERDICT_ALERT_MS,
  guardrailItems,
  guardrailPage,
  guardrailSweep,
  guardrailVerdict,
  guardrailWaitFor,
  egressHeldNext,
  heldNext,
  holdKey,
  queuedHeldNext,
  unacceptedStandard,
  widenedChanges,
  judgeGuardrail,
  settleWidenings,
  type LandingFacts,
} from "./hold";
import { draftOnTrust, fileFirstDraft, settlePendingAmendment } from "../amendments";
import { setGuardrailSwitch } from "../held-settings";
import { countStatements } from "../store/connection";
import { platformPutBack } from "../lost-tells";
import { LOST_TELLS, sweepLostTells } from "../lost-tells-sweep";
import { log } from "../log";

const MANIFEST = "paths:\n  - src/lib/guardrails/**\n  - plugin/afk/hooks/register.js\n";

const diffOf = (body: string) => async () =>
  `diff --git a/src/lib/guardrails/approval.ts b/src/lib/guardrails/approval.ts\nindex 1a2b..3c4d 100644\n--- a/src/lib/guardrails/approval.ts\n+++ b/src/lib/guardrails/approval.ts\n@@ -10,3 +10,4 @@ x\n ${body}`;

describe("the manifest", () => {
  it("reads its paths, and refuses one with none", () => {
    expect(parseGuardrails(MANIFEST)).toEqual(["src/lib/guardrails/**", "plugin/afk/hooks/register.js"]);
    expect(() => parseGuardrails("checks: {}\n")).toThrow(/paths/);
  });

  it("matches ** across directories, * within one name, and a bracket literally", () => {
    expect(globToRegExp("src/lib/guardrails/**").test("src/lib/guardrails/a/b.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globToRegExp("deploy/**/gateway.yaml").test("deploy/gateway.yaml")).toBe(true);
    expect(globToRegExp("src/app/api/runner/[id]/grant/route.ts").test("src/app/api/runner/[id]/grant/route.ts")).toBe(true);
  });

  it("always holds the manifest itself, and the two allowlists at the root (AFK-4860)", () => {
    expect(guardedAmong(["README.md", GUARDRAILS_PATH, "src/lib/guardrails/hold.ts"], ["plugin/**"])).toEqual([GUARDRAILS_PATH]);
    expect(guardedAmong(["README.md", ".gitleaks.toml", ".afk/published", "deploy/.gitleaks.toml"], [])).toEqual([".gitleaks.toml", ".afk/published"]);
    expect(ALWAYS_GUARDED).toEqual([GUARDRAILS_PATH, ".gitleaks.toml", ".afk/published", ".afk/checks.yaml"]);
  });

  it("keeps a digest through a rebase that moves the hunk, and loses it with any edit", () => {
    const a = "diff --git a/x b/x\nindex 111..222 100644\n@@ -10,3 +10,4 @@ f\n+one";
    const moved = "diff --git a/x b/x\nindex 333..444 100644\n@@ -40,3 +40,4 @@ f\n+one";
    expect(guardrailDigest(a)).toBe(guardrailDigest(moved));
    expect(guardrailDigest(a)).not.toBe(guardrailDigest(`${a}\n+two`));
  });
});

let product: Product;
let todoId: string;
let standardId: string;

const STANDARD = "## The fence\n\n### Routes\n\n- A read route at read.\n";

function facts(over: Partial<LandingFacts> = {}): LandingFacts {
  return {
    product,
    repoName: "afk",
    ref: "FIX-9",
    todoId,
    sessionId: "writer",
    branch: "work",
    landingId: `landing-${Math.random()}`,
    what: "Refuse NotebookEdit in a shared checkout",
    paths: ["src/lib/guardrails/approval.ts", "README.md"],
    manifest: async () => MANIFEST,
    diffOf: diffOf("+const EDIT_TOOLS = 1;"),
    ...over,
  };
}

const held = async (over: Partial<LandingFacts> = {}) => ((await guardrailVerdict(facts(over))) as { hold: { id: string } }).hold.id;
const verdict = (id: string, v: "approve" | "decline", by = "judge") => judgeGuardrail(product.id, by, id, { verdict: v, rule: "The fence › Routes", why: "Because." });

/** A trust todo carrying a pending Security standard amendment, as the role's file_trust leaves one. */
async function widening(): Promise<{ trustId: string; ref: string; amendmentId: string }> {
  const t = await createTodo(product.id, "Routes at steer are accepted", { creator: "agent" });
  await setTodoHold(t.id, "trust", null, null, null, null, null);
  const trust = (await getTodo(t.id))!;
  const a = await draftOnTrust(product.id, trust, null, { oldString: "- A read route at read.", newString: "- A read route at read.\n- A steer route at steer.", replaceAll: false }, "security_lead");
  return { trustId: trust.id, ref: trust.ref, amendmentId: a.id };
}

describe("the Security lead's verdict", () => {
  beforeEach(async () => {
    wakeRole.mockClear();
    tellDoOnTodo.mockClear();
    product = await createProduct(`guard-${Math.random().toString(36).slice(2)}`);
    todoId = (await createTodo(product.id, "Refuse NotebookEdit in a shared checkout", { creator: "human" })).id;
    await setSetting(holdKey(product.id), "on");
    await setProductRole(product.id, "security_lead", true);
    standardId = (await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, STANDARD)).id;
    await setDocAccepted(standardId, true);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await deleteSetting(holdKey(product.id));
  });

  it("lands as now where the hold is off, main has no manifest, or nothing guarded changes", async () => {
    await deleteSetting(holdKey(product.id));
    expect((await guardrailVerdict(facts())).kind).toBe("go");
    await setSetting(holdKey(product.id), "on");
    expect((await guardrailVerdict(facts({ manifest: async () => null }))).kind).toBe("go");
    expect((await guardrailVerdict(facts({ paths: ["README.md"] }))).kind).toBe("go");
    expect(wakeRole).not.toHaveBeenCalled();
  });

  it("holds the allowlists and a first manifest where main has no manifest, and lands any other path at once (AFK-4860)", async () => {
    const none = { repoName: "deploy", manifest: async () => null };
    expect(await guardrailVerdict(facts({ ...none, paths: ["src/lib/guardrails/approval.ts", "terraform/main.tf"] }))).toMatchObject({ kind: "go" });
    expect(wakeRole).not.toHaveBeenCalled();
    for (const path of ALWAYS_GUARDED) {
      const v = await guardrailVerdict(facts({ ...none, ref: `FIX-${path}`, paths: [path, "terraform/main.tf"], diffOf: diffOf(`+${path}`) }));
      expect(v).toMatchObject({ kind: "held", fresh: true, hold: { repoName: "deploy", guarded: [path], others: ["terraform/main.tf"] } });
    }
    expect(wakeRole).toHaveBeenCalledTimes(ALWAYS_GUARDED.length);
  });

  it("fails a landing while main's manifest doesn't parse", async () => {
    const v = await guardrailVerdict(facts({ manifest: async () => "paths: 3\n" }));
    expect(v).toMatchObject({ kind: "error" });
  });

  it("holds a guardrail change once, asks the Security lead, and lands it on its approve, recorded with its rule", async () => {
    const first = await guardrailVerdict(facts());
    expect(first).toMatchObject({ kind: "held", fresh: true });
    const hold = (first as { hold: { id: string; guarded: string[]; others: string[] } }).hold;
    expect(hold.guarded).toEqual(["src/lib/guardrails/approval.ts"]);
    expect(hold.others).toEqual(["README.md"]);
    expect(wakeRole).toHaveBeenCalledTimes(1);
    expect(wakeRole.mock.calls[0][1]).toBe("security_lead");
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/recommend_guardrail[\s\S]*widen/) });
    expect((await getGuardrailHold(hold.id))!.judgeAskedAt).not.toBeNull();

    // The same diff again joins the same hold, and asks nobody twice.
    expect(await guardrailVerdict(facts())).toMatchObject({ kind: "held", fresh: false, hold: { id: hold.id } });
    expect(wakeRole).toHaveBeenCalledTimes(1);

    // Its approve is final: the Do is told, and the landing goes through. Nobody else answers.
    expect(await verdict(hold.id, "approve")).toMatchObject({ outcome: "approved", byRole: true, rule: "The fence › Routes" });
    expect(tellDoOnTodo).toHaveBeenCalledWith(todoId, expect.stringMatching(/The fence › Routes[\s\S]*Call land again/), expect.anything());
    expect(await guardrailVerdict(facts())).toMatchObject({ kind: "go" });
    const audit = (await listDecisions({ productId: product.id })).find((d) => d.gate === `guardrail:${hold.id}`);
    expect(audit).toMatchObject({ personName: "Security lead", verdict: "approve", asSource: "Security standard: The fence › Routes", policyDocId: standardId });
    expect(audit!.policyAcceptedAt).not.toBeNull();

    // Any other guardrail diff from the branch is held afresh.
    expect(await guardrailVerdict(facts({ diffOf: diffOf("+const EDIT_TOOLS = 2;") }))).toMatchObject({ kind: "held", fresh: true });
  });

  it("hands a verdict on a landing in flight to the lander that another bundle's copy was handed (AFK-3100)", async () => {
    // The lander hands its handler to the copy its own bundle loads; the amendments route judges through another.
    vi.resetModules();
    const landers = await import("./hold");
    const take = vi.fn(async () => true);
    landers.onVerdictInFlight(take);
    try {
      const id = await held();
      await verdict(id, "approve");
      expect(take).toHaveBeenCalledWith(expect.objectContaining({ id, outcome: "approved" }));
      // The lander took it, so the Do hears it from the landing's end, not from here.
      expect(tellDoOnTodo).not.toHaveBeenCalled();
    } finally {
      (globalThis as unknown as { __afkVerdictInFlight: { take: null } }).__afkVerdictInFlight.take = null;
    }
  });

  it("supersedes the branch's open hold when its guardrail diff changes", async () => {
    const a = await held();
    await guardrailVerdict(facts({ diffOf: diffOf("+other") }));
    expect((await getGuardrailHold(a))!.outcome).toBe("superseded");
  });

  it("declines on its decline, tells the Do why, and never lands that diff", async () => {
    const id = await held();
    expect(await verdict(id, "decline")).toMatchObject({ outcome: "declined", byRole: true });
    expect(await guardrailVerdict(facts())).toMatchObject({ kind: "declined" });
    expect(tellDoOnTodo.mock.calls.at(-1)![1]).toMatch(/declined it under the rule The fence › Routes of its Security standard: "Because\."/);
    await expect(verdict(id, "approve")).rejects.toThrow(/already declined/);
  });

  it("refuses a verdict from the session that wrote the change, and before the standard's first acceptance", async () => {
    const id = await held();
    await expect(verdict(id, "approve", "writer")).rejects.toThrow(/wrote that change/);
    await expect(judgeGuardrail(product.id, "judge", id, { verdict: "approve", rule: " ", why: "Fine." })).rejects.toThrow(/as `rule`/);
    await setDocAccepted(standardId, false);
    await expect(verdict(id, "approve")).rejects.toThrow(/no accepted text/);
  });

  it("waits on the standard's first acceptance, then asks for its verdict", async () => {
    await setDocAccepted(standardId, false);
    const id = await held();
    expect(wakeRole).not.toHaveBeenCalled();
    await guardrailSweep();
    expect((await getGuardrailHold(id))!.judgeAskedAt).toBeNull();
    await setDocAccepted(standardId, true);
    await guardrailSweep();
    expect(wakeRole).toHaveBeenCalledTimes(1);
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
  });

  it("names the first draft a change waits on while the standard was never accepted, lists it on the draft's item, and raises no alert (AFK-5356)", async () => {
    await setDocAccepted(standardId, false);
    expect(await unacceptedStandard(product.id)).toEqual({ draft: null });
    const first = await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: null, content: STANDARD, headline: "Fixture's Security standard" });
    const draft = { ref: first.trust.ref, title: "Fixture's Security standard" };
    const id = await held();
    const hold = (await getGuardrailHold(id))!;
    const u = await unacceptedStandard(product.id);
    expect(u).toEqual({ draft });

    // What the asker hears: the draft by ref, the Security lead asked once it is accepted, and no verdict coming.
    for (const said of [heldNext(hold, u), queuedHeldNext(hold, u), egressHeldNext(hold, u)]) {
      expect(said).toContain(`no verdict can come yet`);
      expect(said).toContain(`first draft, ${draft.ref}, waits in the Inbox for a person to accept it, and the Security lead is asked about this change once they do`);
      expect(said).not.toMatch(/waits for the Security lead's verdict|has been asked for its verdict/);
    }
    expect(egressHeldNext(hold, u)).toContain(`it waits on a person accepting ${draft.ref}, not on the Security lead`);
    expect(heldNext(hold, { draft: null })).toMatch(/hasn't filed a first draft of it yet/);
    // An accepted standard's answers read as before.
    expect(heldNext(hold)).toMatch(/so it waits for the Security lead's verdict under this product's Security standard\. Nothing has landed/);
    expect(egressHeldNext(hold)).toMatch(/^Refuse NotebookEdit in a shared checkout waits for the Security lead's verdict/);

    // A Do parked on it waits on the draft, and the draft's item lists the change, while no alert is raised, however long it waits.
    expect(await guardrailWaitFor(todoId)).toEqual({ kind: "guardrail", holdId: id, draft });
    const waiting = await widenedChanges([{ trustTodoId: first.trust.id, productId: product.id, creates: true }]);
    expect(waiting.get(first.trust.id)).toEqual([{ ref: "FIX-9", change: "Refuse NotebookEdit in a shared checkout" }]);
    expect((await guardrailItems(Date.parse(hold.askedAt) + 10 * VERDICT_ALERT_MS)).some((i) => i.key === `alert:guardrail-${id}`)).toBe(false);
    await setTodoWait(null, todoId, { on: (await guardrailWaitFor(todoId))!, why: "held" });

    // Accepting the draft: the sweep asks the Security lead, and the parked wait is on its verdict again.
    await settlePendingAmendment(first.amendment.id, "accepted", null, { id: "p1", name: "Example Person" });
    expect(await unacceptedStandard(product.id)).toBeNull();
    expect(wakeRole).not.toHaveBeenCalled();
    await guardrailSweep();
    expect(wakeRole).toHaveBeenCalledTimes(1);
    expect((await getTodo(todoId))!.waitOn).toEqual({ kind: "guardrail", holdId: id });
    expect(await guardrailWaitFor(todoId)).toEqual({ kind: "guardrail", holdId: id });
  });

  it("never tells the writer: a fresh session replaces it where it is the live one", async () => {
    liveRoleOf.mockResolvedValueOnce({ id: "writer", sendPlatformMessage });
    const id = await held();
    expect(sendPlatformMessage).not.toHaveBeenCalled();
    expect(wakeRole).toHaveBeenCalledWith(expect.anything(), "security_lead", expect.objectContaining({ replaceIfLive: true }));
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
  });

  it("leaves it for the sweep where the writer is mid-turn and the replace is refused", async () => {
    liveRoleOf.mockResolvedValueOnce({ id: "writer", sendPlatformMessage });
    wakeRole.mockResolvedValueOnce({ ok: false, reason: "already-live" } as never);
    const id = await held();
    expect((await getGuardrailHold(id))!.judgeAskedAt).toBeNull();
    await guardrailSweep();
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
  });

  it("hands another live Security lead its task as a message rather than a wake it would refuse", async () => {
    liveRoleOf.mockResolvedValueOnce({ id: "judge", sendPlatformMessage });
    const id = await held();
    expect(wakeRole).not.toHaveBeenCalled();
    expect(sendPlatformMessage).toHaveBeenCalledWith(expect.stringMatching(/recommend_guardrail/), expect.objectContaining({ type: "guardrail_task" }));
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
  });

  it("waits on a widening's amendment, and judges it again once the user accepts it", async () => {
    const id = await held();
    const w = await widening();
    await expect(judgeGuardrail(product.id, "judge", id, { verdict: "widen", rule: "The fence › Routes", why: "A steer route." })).rejects.toThrow(/names the trust todo/);
    const widened = await judgeGuardrail(product.id, "judge", id, { verdict: "widen", rule: "The fence › Routes", why: "A steer route.", trust: w.ref });
    expect(widened).toMatchObject({ outcome: null, verdict: "widen", wideningTrustId: w.trustId });
    // No verdict stands over a widening until the user answers it: not the approve it would have needed, nor a second widen.
    await expect(verdict(id, "approve")).rejects.toThrow(/waits on the amendment to the Security standard on .* until the user accepts it/);
    await expect(verdict(id, "decline")).rejects.toThrow(/waits on the amendment/);
    await expect(judgeGuardrail(product.id, "judge", id, { verdict: "widen", rule: "The fence › Routes", why: "Again.", trust: w.ref })).rejects.toThrow(/waits on the amendment/);
    expect((await getGuardrailHold(id))!).toMatchObject({ outcome: null, verdict: "widen" });
    expect(await guardrailWaitFor(todoId)).toEqual({ kind: "guardrail", holdId: id, amendment: { ref: w.ref, title: "Routes at steer are accepted" } });
    expect((await guardrailPage(product.id)).widenings).toEqual([{ id, ref: "FIX-9", title: "Refuse NotebookEdit in a shared checkout", trust: { ref: w.ref, title: "Routes at steer are accepted" } }]);
    // Nothing changes until it is answered.
    await settleWidenings();
    expect((await getGuardrailHold(id))!.verdict).toBe("widen");

    wakeRole.mockClear();
    await settlePendingAmendment(w.amendmentId, "accepted", null, { id: "p1", name: "Example Person" });
    await settleWidenings(w.trustId);
    const again = (await getGuardrailHold(id))!;
    expect(again).toMatchObject({ outcome: null, verdict: null });
    expect(again.widenedAt).not.toBeNull();
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/accepted the amendment it waited on/) });
    expect(await guardrailWaitFor(todoId)).toEqual({ kind: "guardrail", holdId: id });
    expect(await verdict(id, "approve")).toMatchObject({ outcome: "approved" });
  });

  it("declines the change where the user declines its widening, and tells the Do", async () => {
    const id = await held();
    const w = await widening();
    await judgeGuardrail(product.id, "judge", id, { verdict: "widen", rule: "The fence › Routes", why: "A steer route.", trust: w.ref });
    await settlePendingAmendment(w.amendmentId, "rejected", "Not on this product", { id: "p1", name: "Example Person" });
    await settleWidenings();
    expect(await getGuardrailHold(id)).toMatchObject({ outcome: "declined", byRole: false, settledBy: { name: "Example Person" }, note: "Not on this product" });
    expect(tellDoOnTodo.mock.calls.at(-1)![1]).toMatch(/Example Person declined the amendment to the Security standard it needed: "Not on this product"/);
    expect(await guardrailVerdict(facts())).toMatchObject({ kind: "declined" });
  });

  it("retries on the sweep a wake or a tell that didn't go out", async () => {
    wakeRole.mockResolvedValueOnce({ ok: false, reason: "already-live" } as never);
    const id = await held();
    expect((await getGuardrailHold(id))!.judgeAskedAt).toBeNull();
    await guardrailSweep();
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();

    tellDoOnTodo.mockResolvedValueOnce(false);
    await verdict(id, "approve");
    expect((await getGuardrailHold(id))!.toldAt).toBeNull();
    await guardrailSweep();
    expect((await getGuardrailHold(id))!.toldAt).not.toBeNull();
  });

  it("asks again on the sweep where the Security lead's woken session never came up (AFK-2569)", async () => {
    const id = await held();
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
    const { settled } = tell.mock.calls.at(-1)![2];
    await settled!({ refused: "start-failed" });
    expect((await getGuardrailHold(id))!.judgeAskedAt).toBeNull();
    await guardrailSweep();
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
  });

  /**
   * AFK-4616: an ask stamped before `tell` put back words told into a
   * starting session (AFK-4905), or whose put-back a restart dropped, is
   * asked again once the session it went into ended before its first turn.
   */
  async function askedInto(holdId: string, life: [type: string, payload: unknown][], after: [type: string, payload: unknown][]): Promise<string> {
    const s = await createSession("product", product.id, "Security lead");
    await recordSessionStatus(s.id, "starting");
    for (const [type, payload] of life) await appendSessionEvent(s.id, type, payload);
    await appendSessionEvent(s.id, "guardrail_task", { hold: holdId, label: "Judge" });
    for (const [type, payload] of after) await appendSessionEvent(s.id, type, payload);
    return s.id;
  }
  const init: [string, unknown] = ["sdk", { type: "system", subtype: "init" }];
  const died = (message: string): [string, unknown][] => [
    ["error", { message }],
    ["status", { status: "error" }],
  ];

  it("asks again on the sweep where its ask went into a session that ended before its first turn (AFK-4616)", async () => {
    const id = await held();
    const stamped = (await getGuardrailHold(id))!.judgeAskedAt;
    expect(stamped).not.toBeNull();
    await askedInto(id, [], died("its runner did not say hello within 20 min"));
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).toHaveBeenCalledTimes(1);
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/recommend_guardrail/) });
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
    // Judged, so later sweeps in this file don't ask it again.
    await verdict(id, "approve");
  });

  it("leaves an ask stamped where the session it went into was up when told, however it ended (AFK-4616)", async () => {
    const id = await held();
    await askedInto(id, [init], [["status", { status: "ended" }]]);
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).not.toHaveBeenCalled();
  });

  it("leaves an ask stamped where its session failed its start on an OpenBao outage, whose wake goes again (AFK-4616)", async () => {
    const id = await held();
    await askedInto(id, [], died("OpenBao at http://bao.test:8200 is sealed"));
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).not.toHaveBeenCalled();
  });

  it("leaves an ask stamped while the session it went into may still come up (AFK-4616)", async () => {
    const id = await held();
    await askedInto(id, [], [["cell_waiting", { line: "waiting for a node" }]]);
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).not.toHaveBeenCalled();
  });

  /**
   * AFK-5993: the ask's event carries its stamp, so a Security lead that
   * came up, was told, and ended without hearing it has the hold put back
   * by the lost-tells sweep (AFK-5650), and the next `guardrailSweep` asks
   * again. Heard, and the bound of one put-back a day, are that sweep's.
   */
  type Step = "requesting" | "ok" | "error" | "idle";
  /** The event the last ask wrote, as `tell` hands it to the session. */
  const lastAsk = async () => (await tell.mock.calls.at(-1)![1](null))!.event as { type: string; payload: unknown };
  /** A Security lead session already up when told the ask, then `steps`. */
  async function toldInto(event: { type: string; payload: unknown }, steps: Step[]): Promise<string> {
    const s = await createSession("product", product.id, "Security lead", "security_lead");
    await recordSessionStatus(s.id, "starting");
    await setSessionCliId(s.id, `cli-${s.id}`);
    await appendSessionEvent(s.id, ...init);
    await appendSessionEvent(s.id, event.type, event.payload);
    for (const step of steps) {
      if (step === "requesting") await appendSessionEvent(s.id, "sdk", { type: "system", subtype: "status", status: "requesting" });
      else if (step === "ok") await appendSessionEvent(s.id, "sdk", { type: "result", subtype: "success", is_error: false });
      else await recordSessionStatus(s.id, step);
    }
    return s.id;
  }
  /** The lost-tells sweep over the store, nothing live or reviving, a tick past its grace. */
  const lostTick = () =>
    sweepLostTells(new Date(Date.now() + LOST_TELLS.graceMs + 60_000), {
      ...sessionsStore,
      ...platformPutBack,
      liveStatus: () => null,
      openBao: () => null,
      reviving: () => false,
      adoptionSettled: () => true,
    });

  it("asks again once the Security lead it told comes up and dies mid-turn, its revive giving up (AFK-5993)", async () => {
    const id = await held();
    const stamped = (await getGuardrailHold(id))!.judgeAskedAt;
    const ask = await lastAsk();
    expect(ask).toMatchObject({ type: "guardrail_task", payload: { hold: id, told: { kind: "guardrail", hold: id, at: stamped } } });
    // It reached the conversation, then its runner died; the revive gave up, leaving `error`.
    await toldInto(ask, ["requesting", "error"]);
    // The first-turn rule passes over a session that came up (AFK-4616).
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).not.toHaveBeenCalled();
    expect(await lostTick()).toBe(1);
    expect((await getGuardrailHold(id))!.judgeAskedAt).toBeNull();
    await guardrailSweep();
    expect(wakeRole).toHaveBeenCalledTimes(1);
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/recommend_guardrail/) });
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
    await verdict(id, "approve");
  });

  it("leaves a hold asked where the Security lead heard its ask, a turn ending after the request that carried it (AFK-5993)", async () => {
    const id = await held();
    await toldInto(await lastAsk(), ["requesting", "ok", "idle"]);
    expect(await lostTick()).toBe(0);
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).not.toHaveBeenCalled();
    await verdict(id, "approve");
  });

  it("leaves a hold asked the second time its ask is lost within the day, with one log line (AFK-5993)", async () => {
    const id = await held();
    await toldInto(await lastAsk(), ["requesting", "error"]);
    expect(await lostTick()).toBe(1);
    await guardrailSweep();
    // The ask again writes a fresh `at`, and its session dies the same way.
    const again = await lastAsk();
    expect((again.payload as { told: { at: string } }).told.at).toBe((await getGuardrailHold(id))!.judgeAskedAt);
    await toldInto(again, ["requesting", "error"]);
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    expect(await lostTick()).toBe(0);
    expect(await lostTick()).toBe(0);
    expect(warned.mock.calls.filter(([from]) => from === "lost-tells")).toHaveLength(1);
    warned.mockRestore();
    expect((await getGuardrailHold(id))!.judgeAskedAt).not.toBeNull();
    wakeRole.mockClear();
    await guardrailSweep();
    expect(wakeRole).not.toHaveBeenCalled();
    await verdict(id, "approve");
  });

  it("alerts people two hours without a verdict, never with the diff, and leaves once judged", async () => {
    const id = await held();
    const asked = Date.parse((await getGuardrailHold(id))!.askedAt);
    expect((await guardrailItems(asked + VERDICT_ALERT_MS - 1000)).some((i) => i.key === `alert:guardrail-${id}`)).toBe(false);
    const alert = (await guardrailItems(asked + VERDICT_ALERT_MS)).find((i) => i.key === `alert:guardrail-${id}`);
    expect(alert).toMatchObject({ kind: "alert", ref: "FIX-9" });
    expect(alert!.alert!.body.join(" ")).toMatch(/verdict from [^/]*Security lead, and has waited 2 hours/);
    expect(JSON.stringify(alert)).not.toContain("EDIT_TOOLS");
    expect(alert).not.toHaveProperty("guardrail");
    await verdict(id, "approve");
    expect((await guardrailItems(asked + VERDICT_ALERT_MS)).some((i) => i.key === `alert:guardrail-${id}`)).toBe(false);
  });

  it("holds a change behind an item offering to switch the Security lead on, where it is off", async () => {
    await setProductRole(product.id, "security_lead", false);
    const id = await held();
    expect(wakeRole).not.toHaveBeenCalled();
    const item = (await guardrailItems()).find((i) => i.guardrail?.id === id);
    expect(item).toMatchObject({ kind: "guardrail", subject: "Security lead is off", guardrail: { productId: product.id, change: "Refuse NotebookEdit in a shared checkout" } });
    expect(JSON.stringify(item)).not.toContain("EDIT_TOOLS");
    await setProductRole(product.id, "security_lead", true);
    await guardrailSweep();
    expect(wakeRole).toHaveBeenCalledTimes(1);
    expect((await guardrailItems()).some((i) => i.guardrail?.id === id)).toBe(false);
  });

  it("shows the Security lead's page its verdicts with their rules, and no rate", async () => {
    const id = await held();
    await verdict(id, "decline");
    const page = await guardrailPage(product.id);
    expect(page).toEqual({ hold: true, recent: [expect.objectContaining({ id, outcome: "declined", byRole: true, rule: "The fence › Routes" })], widenings: [] });
  });

  it("reads only the five newest settled holds for the page, and never a diff or a verdict's reasons, however many there are", async () => {
    // 3N holds, each with a diff as long as the real board's (AFK-3567): the page's read must not grow with them.
    // Each is settled a second after the last, so no two share a settled_at and the order is the clock's.
    const ids: string[] = [];
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 15; i++) {
      vi.setSystemTime(start + i * 1000);
      const h = await createGuardrailHold({
        productId: product.id,
        repoName: "afk",
        ref: `FIX-${100 + i}`,
        todoId,
        sessionId: null,
        branch: `work-${i}`,
        landingId: null,
        what: `Change ${i}`,
        digest: `digest-${i}`,
        guarded: ["src/lib/guardrails/approval.ts"],
        others: [],
        diff: "SECRET_DIFF ".repeat(800),
      });
      await judgeGuardrailHold(h.id, "approve", "SECRET_WHY", "The fence");
      ids.push(h.id);
    }
    vi.useRealTimers();
    const { value: page, statements } = await countStatements(() => guardrailPage(product.id));
    expect(page.recent.map((r) => r.id)).toEqual(ids.slice(-5).reverse());
    const holdReads = statements.filter((s) => /\bguardrail_holds\b/.test(s));
    expect(holdReads.length).toBeGreaterThan(0);
    for (const sql of holdReads) {
      expect(sql).not.toMatch(/SELECT \*/);
      expect(sql).not.toMatch(/\bdiff\b|recommendation_why|\begress\b(?! IS NOT NULL)/);
    }
    expect(JSON.stringify(page)).not.toMatch(/SECRET_DIFF|SECRET_WHY/);
  });

  it("names a settled allow-list change on the page by what it changes, not by its asking todo", async () => {
    const h = await createGuardrailHold({
      productId: product.id,
      repoName: "egress",
      ref: "FIX-9",
      todoId,
      sessionId: null,
      branch: "egress",
      landingId: null,
      what: "Add api.example.com to the allow-list, tunnelled",
      digest: "egress-digest",
      guarded: [],
      others: [],
      diff: "+ api.example.com:443",
      egress: { action: "add", productId: product.id, host: "api.example.com", port: 443, entry: { mode: "tunnel" }, before: null, why: "The docs", by: "FIX-9" },
    });
    await judgeGuardrailHold(h.id, "approve", "A vendor's docs", "Egress");
    expect((await guardrailPage(product.id)).recent[0]).toMatchObject({ id: h.id, title: "Add api.example.com to the allow-list, tunnelled" });
  });

  it("switches the hold at once on a Mac", async () => {
    expect(await setGuardrailSwitch(product.id, false, null)).toEqual({ kind: "switched", on: false });
    expect((await guardrailPage(product.id)).hold).toBe(false);
  });
});
