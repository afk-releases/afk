import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct, getTodo, listTodosForProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { OPS_POLICY_TITLE, SECURITY_STANDARD_TITLE } from "@/lib/domain/sessions";
import { productTools } from "@/lib/harness-mcp";
import { ROLE_COPY } from "@/lib/role-copy";
import { figuresIn, readRewordAnswer, REWORD_RUBRIC } from "@/lib/trust-titles";
import { trustTitleNote } from "@/lib/trust-title-rule";

/*
 * AFK-11188: a trust todo's title opens with the verb of what Accept does,
 * and one opening with Reword stands only where afk's judge finds the edit
 * changes no rule. Numbers in the test names are the todo's criteria.
 */

// The judge's one turn, scripted: what it was asked, and what it says back.
const turns = vi.hoisted(() => ({ asked: [] as { call: string; prompt: string; rubric: string }[], say: "VERDICT: REWORDS" as string | null }));
vi.mock(import("@/lib/one-turn"), async (actual) => ({
  ...(await actual()),
  oneTurnOrWhy: async (ask: { call: string; prompt: string; rubric: string }) => {
    turns.asked.push({ call: ask.call, prompt: ask.prompt, rubric: ask.rubric });
    return turns.say === null ? { why: "the scripted call failed" } : { said: turns.say };
  },
}));
// The account the filing session's own calls run on: the judge's.
vi.mock(import("@/lib/session-pick"), async (actual) => ({
  ...(await actual()),
  ownCallAccount: async () => ({ id: "judge-account", provider: "anthropic" }) as never,
}));

const STANDARD = [
  "afk's security rules, changed only by an amendment the user accepts, with one exception: a change that only narrows may be written as a notice.",
  "",
  "## Secrets",
  "",
  "- Never in logs.",
  "- **The Mac agent** may read the login Keychain for its own token, for at most 30 minutes a day (AFK-1883).",
  "",
].join("\n");
const KEYCHAIN = "may read the login Keychain for its own token";
const POLICY = "## On stg\n\nA Do may read logs and get pods, for 20 minutes at a time.\n";

const CHANGES = "It lets the agent read any Keychain.\nVERDICT: CHANGES";
const REWORDS = "It says the same in other words.\nVERDICT: REWORDS";

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) =>
  JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);

/** A product with an accepted Security standard and Ops policy, and its Security lead's and ops manager's tools. */
async function board() {
  const product = await createProduct(`Titles ${randomUUID().slice(0, 8)}`);
  await setProductRole(product.id, "security_lead", true);
  await setProductRole(product.id, "ops_manager", true);
  const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, STANDARD);
  await setDocAccepted(standard.id, true);
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, POLICY);
  await setDocAccepted(policy.id, true);
  const lead = await createSession("product", product.id, "Security pass", "security_lead");
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  return { product, standard, policy, lead: await productTools(product.id, lead.id), ops: await productTools(product.id, ops.id) };
}

const trusts = async (productId: string) => (await listTodosForProduct(productId)).filter((t) => t.hold === "trust");

beforeEach(() => {
  turns.asked.length = 0;
  turns.say = REWORDS;
});

describe("the title rule, as the tools describe it (1)", () => {
  it("describes file_trust's title by the verbs of its document, without the document's name, for the ops manager and the Security lead", async () => {
    const { lead, ops } = await board();
    const titleOf = (tools: typeof lead) => {
      return (tools.find((t) => t.name === "file_trust")!.schema.title as { description?: string }).description!;
    };
    const words = [
      '"Let X do Y" where something becomes allowed',
      '"Prevent X from doing Y"',
      '"Require X before Y"',
      "A title opening with Reword is refused where afk's judge finds the edit changes what any rule allows, forbids, requires or measures",
    ];
    // Every word each copy says, and the old line in neither.
    expect([titleOf(lead), titleOf(ops)].map((said) => [words.filter((w) => !said.includes(w)), said.includes("The board's line for it")])).toEqual([[[], false], [[], false]]);
    expect([titleOf(lead).includes('leave out "Security standard"'), titleOf(ops).includes('leave out "Ops policy"')]).toEqual([true, true]);
  });
});

describe("a title that breaks the rule gets a voice note, and still writes (2)", () => {
  it("names the document's verbs where a title opens with none, or with a document's name", () => {
    expect(trustTitleNote("Ops policy: the rented Mac's upkeep daemon", "ops_manager")).toBe(
      "\"Ops policy: the rented Mac's upkeep daemon\" opens with a document's name. A trust todo's title opens with the verb of what Accept does (Let, Prevent, Require or Reword), names who or what it reaches, and leaves out the document's name, which the Inbox and Audit already give. Retitle it with update_todo.",
    );
    const opening = (title: string, document: Parameters<typeof trustTitleNote>[1]) => trustTitleNote(title, document)?.split(". A trust todo")[0] ?? null;
    expect([
      opening("Q8 is held by no check yet", "tech_lead"),
      trustTitleNote("The new hosts", "architect")?.includes("(Draw, Remove, Move or Reword)"),
      opening("Let afk update the rented Mac as root", "ops_manager"),
      opening("Prevent the workshop from restarting afk's own named runs", "security_lead"),
      // A policy verb on a register is no verb of the register's.
      opening("Let Q8 be read by eye", "tech_lead"),
    ]).toEqual([
      '"Q8 is held by no check yet" opens with no verb of what Accept does',
      true,
      null,
      null,
      '"Let Q8 be read by eye" opens with no verb of what Accept does',
    ]);
    expect(trustTitleNote("Q8 is held by no check yet", "tech_lead")).toContain("(Add, Drop, Raise, Lower or Reword)");
  });

  it("file_trust answers with the note, and writes the title as given", async () => {
    const { ops } = await board();
    const filed = await run(ops, "file_trust", { for: [], title: "Ops policy: pod reads", body: "Why.", old_string: "get pods", new_string: "get and describe pods" });
    expect(filed.voice.title).toContain("opens with a document's name");
    expect((await getTodo(filed.ref))!.title).toBe("Ops policy: pod reads");
  });

  it("update_todo answers a trust todo's title with the note, and writes it", async () => {
    const { ops } = await board();
    const filed = await run(ops, "file_trust", { for: [], title: "Let a Do describe pods on stg", body: "Why.", old_string: "get pods", new_string: "get and describe pods" });
    const retitled = await run(ops, "update_todo", { todo_id: filed.ref, title: "Pod reads on stg" });
    expect(retitled.voice.title).toContain("\"Pod reads on stg\" opens with no verb of what Accept does");
    expect((await getTodo(filed.ref))!.title).toBe("Pod reads on stg");
  });

  it("update_todo gives a trust todo's title that keeps the rule no note", async () => {
    const { product, ops } = await board();
    const filed = await run(ops, "file_trust", { for: [], title: "Ops policy: pod reads", body: "Why.", old_string: "get pods", new_string: "get and describe pods" });
    const kept = await run(ops, "update_todo", { todo_id: filed.ref, title: "Let a Do describe pods on stg" });
    expect(kept.voice?.title).toBeUndefined();
    expect((await trusts(product.id)).map((t) => t.title)).toEqual(["Let a Do describe pods on stg"]);
  });

  it("gives a work todo's title no note", async () => {
    const { product, ops } = await board();
    const work = await run(ops, "add_todo", { title: "A work todo", body: "Some work." });
    const retitled = await run(ops, "update_todo", { todo_id: work.ref, title: "A retitled work todo" });
    expect(retitled.voice?.title).toBeUndefined();
    expect((await getTodo(work.ref))!.productId).toBe(product.id);
  });
});

describe("file_trust refuses a Reword title on an edit that changes a rule (3, 8)", () => {
  it("asks the judge with the whole standard and the lines, never the title or body, and files nothing on CHANGES", async () => {
    const { product, lead } = await board();
    turns.say = CHANGES;
    await expect(
      run(lead, "file_trust", { title: "Reword the Keychain line", body: "BODY-TEXT: only words.", old_string: KEYCHAIN, new_string: "may read any Keychain for its own token" }),
    ).rejects.toThrow(
      "A title opening with Reword says the change alters no rule, and afk's judge found it changes a rule: It lets the agent read any Keychain, so nothing was filed. Keep each figure and rule as written, or title it with the verb of what Accept does (Let, Prevent or Require).",
    );
    expect(turns.asked).toHaveLength(1);
    const [turn] = turns.asked;
    expect(turn).toMatchObject({ call: "reword-judge", rubric: REWORD_RUBRIC });
    expect(turn.prompt).toContain(STANDARD);
    expect(turn.prompt).toContain(`<<<OLD\n- **The Mac agent** ${KEYCHAIN}, for at most 30 minutes a day (AFK-1883).\nOLD>>>`);
    expect(turn.prompt).toContain("<<<NEW\n- **The Mac agent** may read any Keychain for its own token, for at most 30 minutes a day (AFK-1883).\nNEW>>>");
    expect(turn.prompt).not.toContain("Reword the Keychain line");
    expect(turn.prompt).not.toContain("BODY-TEXT");
    expect(await trusts(product.id)).toEqual([]);
  });

  it("refuses on the Security lead's narrowing route too, before the narrowing judge", async () => {
    const { product, lead } = await board();
    turns.say = CHANGES;
    await expect(
      run(lead, "file_trust", { title: "Reword the Keychain line", body: "Why.", old_string: KEYCHAIN, new_string: "may read the login Keychain", narrowing: true }),
    ).rejects.toThrow("so nothing was filed.");
    expect(turns.asked.map((t) => t.call)).toEqual(["reword-judge"]);
    expect(await trusts(product.id)).toEqual([]);
  });

  it("refuses a rewrite the judge finds changes a rule, reading the whole new text", async () => {
    const { product, ops } = await board();
    turns.say = CHANGES;
    const rewrite = POLICY.replace("logs and get pods", "logs, get pods and exec");
    await expect(run(ops, "file_trust", { for: [], title: "Reword the stg section", body: "Why.", rewrite })).rejects.toThrow("so nothing was filed.");
    expect(turns.asked[0].prompt).toContain(`The whole new text the change puts in its place, between the markers:\n<<<NEW\n${rewrite}\nNEW>>>`);
    expect(await trusts(product.id)).toEqual([]);
  });

  it("refuses a changed figure in code, asking no judge", async () => {
    const { product, ops } = await board();
    await expect(
      run(ops, "file_trust", { for: [], title: "Reword the stg line", body: "Why.", old_string: "for 20 minutes at a time", new_string: "for up to 30 minutes at once" }),
    ).rejects.toThrow("A title opening with Reword says the change alters no rule, and the change takes out 20 and puts in 30, so it changes a figure a rule measures, so nothing was filed.");
    expect(turns.asked).toEqual([]);
    expect(await trusts(product.id)).toEqual([]);
  });
});

describe("update_todo refuses a Reword title on a trust todo whose pending edit changes a rule (4)", () => {
  it("keeps the title as it was", async () => {
    const { ops } = await board();
    const filed = await run(ops, "file_trust", { for: [], title: "Let a Do describe pods on stg", body: "Why.", old_string: "get pods", new_string: "get and describe pods" });
    turns.say = CHANGES;
    await expect(run(ops, "update_todo", { todo_id: filed.ref, title: "Reword the stg reads" })).rejects.toThrow(
      "A title opening with Reword says the change alters no rule, and afk's judge found it changes a rule: It lets the agent read any Keychain, so the title stays as it was.",
    );
    expect(turns.asked.map((t) => t.prompt.includes("<<<NEW\nA Do may read logs and get and describe pods, for 20 minutes at a time.\nNEW>>>"))).toEqual([true]);
    expect((await getTodo(filed.ref))!.title).toBe("Let a Do describe pods on stg");
  });

  it("writes a Reword title unjudged where no amendment is pending", async () => {
    const { ops } = await board();
    const filed = await run(ops, "file_trust", { for: [], title: "Let a Do describe pods on stg", body: "Why.", old_string: "get pods", new_string: "get and describe pods" });
    const pending = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    const { settlePendingAmendment } = await import("@/lib/amendments");
    await settlePendingAmendment(pending.id, "rejected", "No.", { id: "person-1", name: "Laurence" });
    turns.say = CHANGES;
    await run(ops, "update_todo", { todo_id: filed.ref, title: "Reword the stg reads" });
    expect(turns.asked).toEqual([]);
    expect((await getTodo(filed.ref))!.title).toBe("Reword the stg reads");
  });
});

describe("draft_amendment refuses a redraft under a Reword title that changes a rule (5)", () => {
  it("keeps the pending amendment as it was, for the Security lead", async () => {
    const { lead } = await board();
    const filed = await run(lead, "file_trust", { title: "Reword the Keychain line", body: "Why.", old_string: KEYCHAIN, new_string: "may read its login Keychain for its own token" });
    const before = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    turns.say = CHANGES;
    await expect(run(lead, "draft_amendment", { trust: filed.ref, old_string: KEYCHAIN, new_string: "may read any Keychain for its own token" })).rejects.toThrow("so the pending amendment stays as it was.");
    expect((await pendingAmendmentFor((await getTodo(filed.ref))!.id))!.id).toBe(before.id);
  });

  it("keeps the pending amendment as it was, for the ops manager", async () => {
    const { ops } = await board();
    const filed = await run(ops, "file_trust", { for: [], title: "Reword the stg line", body: "Why.", old_string: "A Do may read logs", new_string: "A Do may read the logs" });
    const before = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    turns.say = CHANGES;
    await expect(run(ops, "draft_amendment", { trust: filed.ref, old_string: "A Do may read logs", new_string: "Any session may read logs" })).rejects.toThrow("so the pending amendment stays as it was.");
    expect((await pendingAmendmentFor((await getTodo(filed.ref))!.id))!.id).toBe(before.id);
  });
});

describe("a judge that errs or can't be read refuses with a line to call again (6)", () => {
  it("says to call again where the judge errs, and files nothing", async () => {
    const { product, lead } = await board();
    turns.say = null;
    await expect(run(lead, "file_trust", { title: "Reword the Keychain line", body: "Why.", old_string: KEYCHAIN, new_string: "may read its login Keychain for its own token" })).rejects.toThrow(
      "A title opening with Reword is read by afk's judge, and afk's judge could not be asked (the scripted call failed), so nothing was filed: call again.",
    );
    expect(await trusts(product.id)).toEqual([]);
  });

  it("says to call again where the answer can't be read, and files nothing", async () => {
    const { product, lead } = await board();
    turns.say = "It rewords.";
    await expect(run(lead, "file_trust", { title: "Reword the Keychain line", body: "Why.", old_string: KEYCHAIN, new_string: "may read its login Keychain for its own token" })).rejects.toThrow(
      "A title opening with Reword is read by afk's judge, and afk's judge gave no verdict it could read, so nothing was filed: call again.",
    );
    expect(await trusts(product.id)).toEqual([]);
  });
});

describe("a Reword title on an edit that changes no rule files as before (7)", () => {
  it("files the trust todo and its amendment", async () => {
    const { product, lead, standard } = await board();
    const filed = await run(lead, "file_trust", { title: "Reword the Keychain line", body: "Why.", old_string: KEYCHAIN, new_string: "may read its login Keychain for its own token" });
    expect(turns.asked).toHaveLength(1);
    expect(filed.voice?.title).toBeUndefined();
    const trust = (await getTodo(filed.ref))!;
    expect(await pendingAmendmentFor(trust.id)).toMatchObject({ document: "security_lead", newString: "may read its login Keychain for its own token" });
    // Filed under its title, and the standard waits for the Accept.
    expect([trust.title, (await getDoc(standard.id))!.content, (await trusts(product.id)).map((t) => t.ref)]).toEqual(["Reword the Keychain line", STANDARD, [filed.ref]]);
  });

  it("asks no judge for a title with another verb", async () => {
    const { lead } = await board();
    await run(lead, "file_trust", { title: "Let the Mac agent read any Keychain", body: "Why.", old_string: KEYCHAIN, new_string: "may read any Keychain for its own token" });
    expect(turns.asked).toEqual([]);
  });
});

describe("the parts the judge and code read", () => {
  it("counts a figure standing alone, never a ref, a section or list number, an id or a hash", () => {
    expect(figuresIn("At most 30 minutes, 1.5 GiB and 15% (AFK-1883), per 1.2.14 and Q8, at doc:8288a446-0539-4a2c and commit b6531f1.")).toEqual(["30", "1.5", "15"]);
    expect(figuresIn("1. The first.\n### 2.3 A heading\n- 20 a day.")).toEqual(["20"]);
    expect(figuresIn("after 20.")).toEqual(["20"]);
  });

  it("reads only a final VERDICT line", () => {
    expect(readRewordAnswer("It moves a sentence.\n**VERDICT: REWORDS**")).toEqual({ rewords: true, reason: "It moves a sentence." });
    expect(readRewordAnswer("VERDICT: REWORDS\nbut then")).toBeNull();
    expect(readRewordAnswer("It widens.\nVERDICT: CHANGES.")).toEqual({ rewords: false, reason: "It widens." });
  });
});

describe("each role served file_trust is told of the Reword refusal (11)", () => {
  it("names it in the ops manager's, the Security lead's, the tech lead's, the Delivery lead's and the architect's briefing", () => {
    const roles = ["ops_manager", "security_lead", "tech_lead", "delivery_lead", "architect"] as const;
    expect(roles.filter((role) => !ROLE_COPY[role].docShape?.includes("file_trust, draft_amendment and update_todo refuse a title opening with Reword where afk's judge"))).toEqual([]);
    expect([
      ROLE_COPY.tech_lead.docShape?.includes("its verb (Add, Drop, Raise, Lower or Reword)"),
      ROLE_COPY.architect.docShape?.includes("its verb (Draw, Remove, Move or Reword)"),
      ROLE_COPY.ops_manager.docShape?.includes('its verb (Let, Prevent, Require or Reword), then who or what the change reaches, without the words "Ops policy"'),
    ]).toEqual([true, true, true]);
  });
});
