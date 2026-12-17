import { z } from "zod";
import { pendingAmendmentFor } from "../store/bound/amendments";
import { getTodo } from "../store/bound/products";
import { fileHold } from "../store/bound/todo-writes";
import { NOTICE_WORDS, type AmendedDocument, type NoticeDocument } from "../domain/amendments";
import { ROLE_JOBS } from "../domain/jobs";
import { RELATIONSHIP_KINDS, type RelationshipWrite } from "../domain/relationships";
import { applyAmendment, documentName, draftOnTrust, draftRewriteOnTrust, redraftFirstOnTrust, rewriteVersion, type AmendmentEdit } from "../amendments";
import { CONTRACT_MAX, CROSSES_MAX, EVIDENCE_MAX, PATTERN_MAX, PIN_MAX, checkRelationshipWrites, type RelationshipWriteInput } from "../relationships";
import { bindToAmendment, requireConsulted } from "../consultations";
import { defTool, type HarnessTool } from "../harness-tool";
import { voiceOf, withTitleNote } from "./voice";
import { fileNarrowing } from "../notices";
import { requireRewordOn } from "../trust-titles";
import { trustTitleDescription, trustTitleNote } from "../trust-title-rule";
import { namedSet, renameSet, SET_DECISION_WORDS, SET_TOOL_WORDS, SET_WITH_WORDS, type SetNames } from "../amendment-sets";

/** What a refused Reword title leaves, by the tool that refused it (AFK-11188). */
export const NOTHING_FILED = "nothing was filed";
export const PENDING_STAYS = "the pending amendment stays as it was";

/** Relationship writes as an Architecture change and its consultation take them (AFK-2428, AFK-2429). */
export const relationshipWritesSchema = z
  .array(
    z.object({
      action: z.enum(["set", "remove"]).describe("set records it, or edits the one recorded for the same provider, consumer and kind; remove takes that one away"),
      provider: z.string().min(1).max(200).describe("The product that gives it, by id or name, of this client"),
      consumer: z.string().min(1).max(200).describe("The product that uses it, by id or name, of this client"),
      kind: z.enum(RELATIONSHIP_KINDS).describe("api, data, hosting, access or other"),
      crosses: z.string().max(CROSSES_MAX).optional().describe("What crosses, in a line: required on set"),
      contract: z.string().max(CONTRACT_MAX).optional().describe("Where it is defined: a repo path or a URL"),
      evidence: z.array(z.string().min(1).max(200)).max(EVIDENCE_MAX).optional().describe("Path globs in the provider's repos whose change touches it"),
      roles: z.array(z.enum(ROLE_JOBS)).max(ROLE_JOBS.length).optional().describe("Roles to consult beyond the kind's own: the architect always, the ops manager on hosting, the Security lead on access and data"),
      release: z
        .object({
          ref: z.enum(["main", "tags"]).describe("main: a commit on the default branch that changes the contract's path; tags: a tag matching pattern"),
          pattern: z.string().min(1).max(PATTERN_MAX).optional().describe("With tags, a glob of tag names as git takes it, such as v*"),
          repo: z.string().min(1).max(200).optional().describe("The provider's repo, where it has more than one"),
        })
        .nullable()
        .optional()
        .describe("Only where the provider is a product another team runs: which ref counts as a release, so afk tells the consumer's architect of each release past its pin. null takes it away; omitted keeps what is recorded"),
      pin: z.string().min(1).max(PIN_MAX).optional().describe("The release the consumer is on now (a tag, or with main a commit hash): required with a new or changed release ref"),
    }),
  )
  .max(20);

/**
 * The other amendments an amendment is accepted with, and the decision it
 * carries (AFK-13045): taken by every role's `file_trust` and
 * `draft_amendment`.
 */
export const SET_NAMES = {
  with: z.array(z.string().min(1).max(40)).max(10).optional().describe(SET_WITH_WORDS),
  decision: z
    .object({
      plan: z.string().min(1).max(200).optional().describe("A plan's document id"),
      answer: z.string().min(1).max(200).optional().describe("A stored question's whole id, answered by a person"),
    })
    .nullable()
    .optional()
    .describe(SET_DECISION_WORDS),
  tool: z
    .object({
      name: z.string().min(1).max(63).describe("The tool's name, as set_tool will take it"),
      spec: z.record(z.string(), z.unknown()).describe("The declaration, whole, as set_tool's spec will take it"),
    })
    .nullable()
    .optional()
    .describe(SET_TOOL_WORDS),
};

/** A `draft_amendment` call as `namesOnly` reads it: its text, if any, beside the set and decision it names. */
type DraftCall = SetNames & { trust: string; old_string?: string; new_string?: string; replace_all?: boolean; content?: string; rewrite?: string; relationships?: unknown };

/** Whether a `draft_amendment` call names only a set, a decision or a tool, and no text (AFK-13045, AFK-13479). */
export function namesOnly(args: DraftCall): boolean {
  const text = [args.old_string, args.new_string, args.replace_all, args.content, args.rewrite, args.relationships].some((v) => v !== undefined);
  return !text && (args.with !== undefined || args.decision !== undefined || args.tool !== undefined);
}

/**
 * `draft_amendment`'s run, with a call that names only a set or a decision
 * taken first (AFK-13045): that names them again on the waiting amendment,
 * its text left as it is, and `run` takes every other call.
 */
export function renamingFirst<A extends DraftCall>(productId: string, run: (args: A) => Promise<string>): (args: A) => Promise<string> {
  return async (args) => {
    if (!namesOnly(args)) return await run(args);
    const trust = await getTodo(args.trust);
    if (!trust || trust.productId !== productId) throw new Error(`no todo ${args.trust} on this product`);
    const marked = await renameSet(productId, trust, args);
    return JSON.stringify({ trust: trust.ref, amendment: marked.id, with: marked.with.length, decision: marked.decision, tool: marked.tool?.name ?? null });
  };
}

/**
 * A first draft's redraw (AFK-3547): the whole text, in place of an edit,
 * on a trust todo `create_doc` filed it on. Shared by every role's
 * `draft_amendment`.
 */
export const FIRST_DRAFT_CONTENT = z
  .string()
  .min(1)
  .optional()
  .describe("Where the trust todo contains a first draft, which create_doc files: the whole redrawn document, in place of old_string and new_string");

/**
 * A rewrite (AFK-6983): the whole new text of the accepted document, in
 * place of an edit. Shared by every role's `file_trust` and
 * `draft_amendment`; refused for an Architecture and a Working agreement.
 */
export function rewriteSchema(name: string) {
  return z
    .string()
    .min(1)
    .optional()
    .describe(
      `A rewrite: the whole new text of the accepted ${name}, in place of old_string and new_string, for a change too wide for an exact edit. It records the accepted version it replaces, and Accept writes it only while that version is still the accepted one: once any other change to the ${name} is accepted first, it settles at once as not written and you are told.`,
    );
}

/** A rewrite's text, refused beside an edit (AFK-6983). */
export function rewriteOnly(args: { rewrite?: string; old_string?: string; new_string?: string; replace_all?: boolean; content?: string }): string {
  if (args.old_string !== undefined || args.new_string !== undefined || args.replace_all !== undefined || args.content !== undefined) {
    throw new Error("rewrite replaces the document whole: pass it alone, without old_string, new_string, replace_all or content");
  }
  return args.rewrite!;
}

/** `draft_amendment`'s content, refused beside an edit. */
export function firstDraftOnly(args: { content?: string; old_string?: string; new_string?: string; replace_all?: boolean }): string {
  if (args.old_string !== undefined || args.new_string !== undefined || args.replace_all !== undefined) {
    throw new Error("content redraws a first draft whole: pass it alone, without old_string, new_string or replace_all");
  }
  return args.content!;
}

/** `draft_amendment`'s edit, where it names no content. */
export function editOnly<T extends { old_string?: string; new_string?: string; replace_all?: boolean }>(args: T): { old_string: string; new_string: string; replace_all?: boolean } {
  if (args.old_string === undefined || args.new_string === undefined) {
    throw new Error("an amendment is old_string and new_string, or rewrite, the whole new text, or, on a first draft's trust todo, content");
  }
  return { old_string: args.old_string, new_string: args.new_string, replace_all: args.replace_all };
}

/** The `narrowing` mark's words, by the document it narrows (AFK-7227, AFK-13648). */
const NARROWING_WORDS: Record<NoticeDocument, string> = {
  security_lead:
    "true where the change only narrows what the Security standard allows: a tightening, an exception taken out whole that carries no condition or refusal of its own, or a dropped name that grants nothing. Taken only as one old_string → new_string edit. afk's judge reads it against the whole standard, never your title, body or why. Found narrowing, it is written at once as a new version, reaches the user as a notice with Undo, in the History tab of the Inbox, and the trust todo closes itself; otherwise it files as an ordinary amendment and the answer says why. Never mark a widening, an accepted risk, or a change to the standard's opening exception for narrowing. Where one change narrows and also rewrites, file the narrowing alone with this mark and the rest as an ordinary amendment without it. A correction that renames, re-homes or rewords a rule is not narrowing unless the new words allow nothing the old ones didn't: a new kind of data, a wider set of hosts or a new reading of an image allows more. Three more shapes are never narrowing, so file each without this mark: a rule that says when it may later be relaxed (\"accepted only where…\") or that a gap stays open until a todo lands; a change to which control counts for a rule; and a new rule on a subject the standard didn't name before, since naming it says what is accepted there. Nor is retiring an exception that carries a condition or refusal or sits under Limits, since code holds any of those taken out, or a gap's \"open until AFK-n lands\" marker, since nothing in the change shows its control is live: file each without this mark.",
  ops_manager:
    "true where the change only narrows what the Ops policy allows: it takes an act away from sessions, adds a condition, a wait, an approval or a check before one, keeps more for the user, or drops a name that licenses nothing. Taken only as one old_string → new_string edit, on a product afk manages. afk's judge reads it against the whole policy, never your title, body or why. Found narrowing, it is written at once as a new version, reaches the user as a notice with Undo, in the History tab of the Inbox, and the trust todo closes itself; otherwise it files as an ordinary amendment, holding the work in for, and the answer says why. Never mark a change that licenses an act, adds a target, raises a money line, widens a window or a reach, or changes the policy's opening exception for narrowing. Code keeps as an amendment any edit of the opening, any change to the schedule block but a soak: line, and any words taken out under Production, Always the user's own hand or Money, or out of a line naming one of them. Where one change narrows and also licenses or rewrites, file the narrowing alone with this mark and the rest as an ordinary amendment without it.",
};

/** The `narrowing` mark on a keeper's `file_trust`: the Security lead's (AFK-7227) or the ops manager's (AFK-13648). */
export function narrowingSchema(document: NoticeDocument): z.ZodOptional<z.ZodBoolean> {
  return z.boolean().optional().describe(NARROWING_WORDS[document]);
}

/** A `file_trust` call marked narrowing, as `fileNarrowedEdit` takes it. */
export type NarrowedCall = SetNames & { title: string; body: string; for?: string[]; old_string?: string; new_string?: string; replace_all?: boolean; rewrite?: string; relationships?: unknown[] };

/**
 * A change marked narrowing (AFK-7227, AFK-13648): judged, then written as a
 * notice or filed as an amendment, and the answer says which. `forTodos` is
 * the work its trust todo holds where it stays an amendment.
 */
export async function fileNarrowedEdit({ productId, sessionId, document }: { productId: string; sessionId: string; document: NoticeDocument }, raw: NarrowedCall, forTodos: string[]): Promise<string> {
  if (raw.rewrite !== undefined || raw.relationships?.length) throw new Error("a narrowing is one old_string → new_string edit: pass it without rewrite");
  // A notice is written at once and never waits, so nothing can be accepted with it (AFK-13045).
  if (raw.with?.length) throw new Error("a narrowing is written at once as a notice, so it is accepted with nothing: file it without with, or without narrowing");
  if (raw.tool) throw new Error("a narrowing is written at once as a notice, so it declares no tool: file it without tool, or without narrowing");
  const args = { ...raw, ...editOnly(raw) };
  await requireRewordOn({ productId, sessionId, title: args.title, document, change: { oldString: args.old_string, newString: args.new_string }, unchanged: NOTHING_FILED });
  const edit: AmendmentEdit = { oldString: args.old_string, newString: args.new_string, replaceAll: args.replace_all ?? false };
  const filed = await fileNarrowing({ productId, sessionId, title: args.title, body: args.body, forTodos, edit, document });
  const name = NOTICE_WORDS[document].document;
  return JSON.stringify({
    ref: filed.trust.ref,
    amendment: filed.amendment.id,
    holds: filed.holds.map((t) => t.ref),
    ...(filed.written
      ? { written: true, notice: `afk's judge found it only narrows, so it is written into the ${name} and reaches the user as a notice with Undo. ${filed.trust.ref} is closed done.` }
      : { written: false, amendment_waits: `It waits in the user's Inbox as an ordinary amendment on ${filed.trust.ref}: ${filed.why}` }),
    ...withTitleNote(voiceOf([{ text: args.title }, { text: args.body }, { text: args.new_string, before: args.old_string }], "trust"), trustTitleNote(args.title, document)),
  });
}

/**
 * Amendments to a role's signed document while the user is away, as the ops
 * manager's `file_trust` and `draft_amendment` amend the Ops policy: an exact
 * edit on a trust todo, answered in the Inbox, written word for word on
 * Accept. The Security lead's are the Security standard's (AFK-1004), the
 * tech lead's the Quality register's (AFK-2051), the Delivery lead's the
 * Balance standard's (AFK-2421). Each seat is wired to its
 * own document alone, so none can propose a change to another role's.
 * These carry no auto-mode writes; a rule that binds a session's act is
 * still the ops manager's.
 */
export function signedDocAmendmentTools(
  productId: string,
  sessionId: string,
  document: Exclude<AmendedDocument, "ops_manager">,
  /** When this role files one: the reason the file_trust description gives. */
  when: string,
): HarnessTool[] {
  const name = documentName(document);
  const edit = {
    old_string: z.string().min(1).describe(`The exact text of the accepted ${name} this replaces, whitespace included — unique in it unless replace_all`),
    new_string: z.string().describe(`What replaces it, word for word as the ${name} will read`),
    replace_all: z.boolean().optional().describe("Replace every occurrence of old_string (default false)"),
  };
  // An Architecture's pane draws views, so it changes by an edit alone (AFK-6983).
  const rewrite: Record<string, z.ZodType> = document === "architect" ? {} : { rewrite: rewriteSchema(name) };
  const rewriteOf = (raw: object): string | undefined => (raw as { rewrite?: string }).rewrite;
  // A Security standard change that only narrows may be written as a notice (AFK-7227): the Security lead's file_trust alone takes the mark here.
  const narrowing: Record<string, z.ZodType> = document === "security_lead" ? { narrowing: narrowingSchema("security_lead") } : {};
  const narrowingOf = (raw: object): boolean => (raw as { narrowing?: boolean }).narrowing === true;
  const route = `The amendment is an exact edit of the accepted ${name} (old_string → new_string, edit_doc's contract), checked against it as it stands, or a rewrite, its whole new text. It shows on the trust todo in the user's Inbox word for word, an edit as both versions and a rewrite as its new text, and the user's Accept writes it and stamps it accepted. You are then told the answer: close the trust todo once it is accepted; redraft or close it as won't do where it was declined. That is the only way the ${name} changes when the user is not in your conversation.`;
  const asEdit = (args: { old_string: string; new_string: string; replace_all?: boolean }): AmendmentEdit => ({
    oldString: args.old_string,
    newString: args.new_string,
    replaceAll: args.replace_all ?? false,
  });
  // An Architecture change may carry relationship writes (AFK-2428); no other document records one.
  const relates = document === "architect";
  const relationships: Record<string, z.ZodType> = relates
    ? {
        relationships: relationshipWritesSchema
          .optional()
          .describe(
            "Relationships this change records or removes between this product and another product of the same client, accepted with the text. You record what this product gives; one it uses only while the provider has no architect taking questions — otherwise ask the provider's architect (ask_questions naming that product, kind architecture). The text must leave the context view drawing the other product as a System labelled with the product name. Consult on exactly these first (consult): this refuses until every role it reached has answered, and the card shows who was asked.",
          ),
      }
    : {};
  /** The relationship writes, checked against the text this edit leaves. */
  const checkedRelationships = async (edit: AmendmentEdit, inputs: RelationshipWriteInput[] | undefined): Promise<RelationshipWrite[]> => {
    if (!relates || !inputs?.length) return [];
    const after = await applyAmendment(productId, edit, document);
    if ("error" in after) throw new Error(after.error);
    return await checkRelationshipWrites(productId, inputs, after.content);
  };
  /** A redraft that names no relationships keeps those the pending change carried, checked again. */
  const carried = (writes: readonly RelationshipWrite[]): RelationshipWriteInput[] =>
    writes.map((w) =>
      w.action === "remove"
        ? { action: "remove", provider: w.providerId, consumer: w.consumerId, kind: w.kind }
        : {
            action: "set",
            provider: w.providerId,
            consumer: w.consumerId,
            kind: w.kind,
            crosses: w.crosses,
            contract: w.contract,
            evidence: w.evidence,
            roles: w.roles,
            ...(w.release !== undefined ? { release: w.release } : {}),
            ...(w.pin !== undefined ? { pin: w.pin } : {}),
          },
    );
  /** A change marked narrowing (AFK-7227): judged, then written as a notice or filed as an amendment, and the answer says which. */
  const fileNarrowed = async (raw: NarrowedCall): Promise<string> => await fileNarrowedEdit({ productId, sessionId, document: "security_lead" }, raw, raw.for ?? []);
  return [
    defTool(
      "file_trust",
      `File a trust todo containing one amendment to this product's ${name}: ${when}. ${route} The body states what the document now says and why, with the evidence behind it. It blocks no work unless you name some in \`for\`.`,
      {
        title: z.string().min(1).max(200).describe(trustTitleDescription(document, name)),
        body: z.string().min(1).max(8000).describe("What the document now says, and why"),
        for: z.array(z.string().min(1)).max(20).optional().describe("Refs of open work this blocks until it closes, where any"),
        ...edit,
        old_string: edit.old_string.optional(),
        new_string: edit.new_string.optional(),
        ...rewrite,
        ...relationships,
        ...narrowing,
        ...SET_NAMES,
      },
      async (raw) => {
        if (narrowingOf(raw)) return await fileNarrowed(raw);
        // A rewrite replaces the document whole (AFK-6983), checked before anything is filed.
        if (rewriteOf(raw) !== undefined) {
          const text = rewriteOnly({ ...raw, rewrite: rewriteOf(raw) });
          if ((raw as { relationships?: unknown[] }).relationships?.length) throw new Error("a rewrite records no relationships");
          await rewriteVersion(productId, text, document);
          const set = await namedSet({ productId, trust: null, names: raw, document, shape: "rewrite" });
          await requireRewordOn({ productId, sessionId, title: raw.title, document, change: { rewrite: text }, unchanged: NOTHING_FILED });
          const { hold, work } = await fileHold({
            productId,
            hold: "trust",
            title: raw.title,
            body: raw.body,
            action: null,
            check: null,
            filedBy: { creator: "agent", sessionId },
            forTodos: raw.for ?? [],
          });
          const drafted = await draftRewriteOnTrust(productId, hold, sessionId, text, document, set);
          return JSON.stringify({
            ref: hold.ref,
            amendment: drafted.id,
            rewrites: drafted.rewrites,
            holds: work.map((t) => t.ref),
            ...withTitleNote(voiceOf([{ text: raw.title }, { text: raw.body }, { text }], "trust"), trustTitleNote(raw.title, document)),
          });
        }
        const args = { ...raw, ...editOnly(raw) };
        const amendment = asEdit(args);
        const applies = await applyAmendment(productId, amendment, document);
        if ("error" in applies) throw new Error(applies.error);
        const set = await namedSet({ productId, trust: null, names: args, document, shape: "edit" });
        await requireRewordOn({ productId, sessionId, title: args.title, document, change: amendment, unchanged: NOTHING_FILED });
        const writes = await checkedRelationships(amendment, (args as { relationships?: RelationshipWriteInput[] }).relationships);
        // Its relationships reach the user only once the other side's roles have answered (AFK-2429).
        const consulted = await requireConsulted(productId, writes);
        const { hold, work } = await fileHold({
          productId,
          hold: "trust",
          title: args.title,
          body: args.body,
          action: null,
          check: null,
          filedBy: { creator: "agent", sessionId },
          forTodos: args.for ?? [],
        });
        const drafted = await draftOnTrust(productId, hold, sessionId, amendment, document, writes, set);
        await bindToAmendment(consulted, drafted.id);
        return JSON.stringify({
          ref: hold.ref,
          amendment: drafted.id,
          holds: work.map((t) => t.ref),
          ...(writes.length ? { relationships: writes.length } : {}),
          ...(consulted ? { consultation: consulted.id } : {}),
          ...withTitleNote(voiceOf([{ text: args.title }, { text: args.body }, { text: amendment.newString, before: amendment.oldString }], "trust"), trustTitleNote(args.title, document)),
        });
      },
    ),
    defTool(
      "draft_amendment",
      `Redraft the ${name} amendment a trust todo of this product contains — after the user declined it or asked for a change, or the ${name} moved under it. It replaces the one the trust todo contained. ${route} Say in the trust todo's body (edit_todo) what changed and why. trust is the trust todo's ref. With only with, decision or tool, and no text, it names the set, the decision or the tool again and leaves the waiting amendment's text as it is: how the first of a set names the others once they are filed.`,
      {
        trust: z.string().min(1).describe("The trust todo's ref"),
        ...edit,
        old_string: edit.old_string.optional(),
        new_string: edit.new_string.optional(),
        content: FIRST_DRAFT_CONTENT,
        ...rewrite,
        ...relationships,
        ...SET_NAMES,
      },
      // Only the set or the decision named again, its text as it is (AFK-13045), is taken first.
      renamingFirst(productId, async (raw) => {
        const trust = await getTodo(raw.trust);
        if (!trust || trust.productId !== productId) throw new Error(`no todo ${raw.trust} on this product`);
        if (rewriteOf(raw) !== undefined) {
          if ((raw as { relationships?: unknown[] }).relationships?.length) throw new Error("a rewrite records no relationships");
          const text = rewriteOnly({ ...raw, rewrite: rewriteOf(raw) });
          const set = await namedSet({ productId, trust, names: raw, document, shape: "rewrite" });
          await requireRewordOn({ productId, sessionId, title: trust.title, document, change: { rewrite: text }, unchanged: PENDING_STAYS });
          const drafted = await draftRewriteOnTrust(productId, trust, sessionId, text, document, set);
          return JSON.stringify({ trust: trust.ref, amendment: drafted.id, rewrites: drafted.rewrites, ...voiceOf([{ text }], "amendment") });
        }
        // A first draft is redrawn whole (AFK-3547), and carries no relationships.
        if (raw.content !== undefined) {
          if ((raw as { relationships?: unknown[] }).relationships?.length) throw new Error("a first draft records no relationships: propose them once it is accepted");
          const set = await namedSet({ productId, trust, names: raw, document, shape: "first" });
          const drafted = await redraftFirstOnTrust(productId, trust, sessionId, firstDraftOnly(raw), document, set);
          return JSON.stringify({ trust: trust.ref, amendment: drafted.id, ...voiceOf([{ text: raw.content }], "amendment") });
        }
        const args = { ...raw, ...editOnly(raw) };
        const named = (args as { relationships?: RelationshipWriteInput[] }).relationships;
        const inputs = named ?? (relates ? carried((await pendingAmendmentFor(trust.id))?.relationships ?? []) : undefined);
        const writes = await checkedRelationships(asEdit(args), inputs);
        const set = await namedSet({ productId, trust, names: args, document, shape: "edit" });
        await requireRewordOn({ productId, sessionId, title: trust.title, document, change: asEdit(args), unchanged: PENDING_STAYS });
        const consulted = await requireConsulted(productId, writes);
        const drafted = await draftOnTrust(productId, trust, sessionId, asEdit(args), document, writes, set);
        await bindToAmendment(consulted, drafted.id);
        return JSON.stringify({
          trust: trust.ref,
          amendment: drafted.id,
          ...(writes.length ? { relationships: writes.length } : {}),
          ...(consulted ? { consultation: consulted.id } : {}),
          ...voiceOf([{ text: args.new_string, before: args.old_string }], "amendment"),
        });
      }),
    ),
  ];
}
