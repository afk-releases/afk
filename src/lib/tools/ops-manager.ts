import { bySession } from "../domain/todos";
import { z } from "zod";
import { listAlertGroupStates, markAlertsRead, listAlertSources } from "../store/bound/alert-poll";
import { pendingAmendmentFor } from "../store/bound/amendments";
import { credentialForClickOp, listClientCredentials, listCredentials } from "../store/bound/credentials";
import { deleteExpiry, getExpiry, upsertExpiry } from "../store/bound/expiries";
import { needsForTodos } from "../store/bound/needs";
import { recentOpsWakes, recordRehearsal } from "../store/bound/ops";
import { sentBackView } from "../ask-send-back";
import { addNeedOnOpenAsk, asksFiledSince, getProduct, getTodo, listOpenHolds, listOpenHoldsIn, listProductsForClient, setAskCheck, setAskSteps, setAskWorking, setClickOp, raiseAsk } from "../store/bound/products";
import { fileHold } from "../store/bound/todo-writes";
import { askTeamOf, askTeamParts, askTeamSaid, judgeAskOrRefuse, judgeAskRewrite } from "../requests/ask-team";
import { applyAmendment, draftOnTrust, draftRewriteOnTrust, redraftFirstOnTrust, rewriteVersion, type AmendmentEdit, type SetNamed } from "../amendments";
import { namedSet, type AmendmentShape, type SetNames } from "../amendment-sets";
import { editOnly, fileNarrowedEdit, FIRST_DRAFT_CONTENT, firstDraftOnly, narrowingSchema, NOTHING_FILED, PENDING_STAYS, rewriteOnly, rewriteSchema, renamingFirst, SET_NAMES } from "./signed-amendments";
import { requireRewordOn, type RewordChange } from "../trust-titles";
import { trustTitleDescription, trustTitleNote } from "../trust-title-rule";
import { CREDENTIAL_JOBS } from "../domain/credentials";
import { SESSION_JOBS } from "../domain/jobs";
import { PROBE_PROVIDERS, type AskCheck, type AskPaste, type AskStep, type AskWorking, type Todo, type ListedTodo } from "../domain/todos";
import { CLICK_OP_APPROVERS, CLICK_OP_SIGN_INS, CLICK_OP_SIGN_INS_TAKEN, signInTaken, SETTINGS_WRITES, type ClickOp, type ClickOpAws, type StoredClickOp } from "../domain/click-ops";
import { CREDENTIAL_SCOPES } from "../domain/credentials";
import { readSettingsWrite, settingsWords, SETTINGS_PLATFORM } from "../settings-click-op";
import { notePaceAcross } from "../settings-pace";
import { noRowFor } from "../click-op";
import { clickOpTodoIds } from "../click-op-driver";
import { needEndsFor } from "../wait-loops";
import { awsStartUrl } from "../aws-names";
import { DEVICE_CODE_PROVIDERS, deviceProvidersHere, ownHostRefusal, providerFor } from "../click-op-device";
import { boardOrigin, driverPlan, type PlanWorld } from "../click-op-plan";
import { planWorldFor, platformOf } from "../click-op-declared";
import { declaredKeepsRefusal, platformNamed, platformsHere } from "../click-op-platforms";
import { scriptAt } from "../click-op-script";
import { handBack } from "../ask-hand-back";
import { askStepsOf, isSentBack, MAX_ASK_FENCE_CHARS, MAX_ASK_STEP_CHARS, MAX_ASK_STEPS, MAX_CHOICES, MAX_STEP_FIELDS, MIN_CHOICES, readAskCheck, readAskSteps, samePlatform, sayAskCheck, sayAskWorking } from "../holds";
import { ASK_STEPS_RULE, ASK_WALLS, NO_CLICK_OPS, askWallsRule, isAskWall, linksAPage, sourcingOrder, type ClickOpsFacts } from "../walls";
import { CLICK_OPS_OFF_REFUSAL, clickOpsOn, DECLARED_OFF_REFUSAL } from "../click-ops-switch";
import { readinessView, recordReadiness, deferReadinessCheck } from "../readiness";
import { isPersistentBad } from "../alert-poll-logic";
import { OPS_SCHEDULE_FENCE } from "../ops-schedule";
import {
  platformOpsWorld,
  readExpiries,
  UNMANAGED_EXPIRY_SCHEDULE,
  readOpsPolicy,
  readRehearsal,
  readReleaseTrain,
  type OpsWorld,
} from "../ops-wakes";
import { defTool, type HarnessTool } from "../harness-tool";
import { voiceOf, withTitleNote, withVoice } from "./voice";
import { callerFor } from "../reach";
import { callerSees } from "../ref-sight";
import { signingIdentityTools } from "./signing-identity";
import { holdLatest, holdUntilWords, RELEASE_HOLD_LONGEST_MS, RELEASE_HOLD_WHY_MAX, type ReleaseHold, type ReleaseHoldUntil } from "../release-hold-words";
import { credentialReachTools } from "./credential-reach";
import { deliveryVerdictTools } from "./delivery-verdicts";

/**
 * The ops manager's own reach into its scheduled wakes (AFK-440): what the
 * release train, expiry and rehearsal wakes woke it for, the register it
 * owns, and the rehearsal record the cadence counts from. Gated where
 * `read_alerts` is: an ops-manager session, on a product with the role on.
 * Each wake's task is fixed, so these are where its specifics live.
 */

/**
 * Asks and trust todos (AFK-525): what a todo needs from outside a session,
 * filed as a hold the work needs, so the ready sweep holds the work instead
 * of a card holding the user. An ask is filed on any product with an ops
 * manager (AFK-464, as amended by AFK-561), and only behind one of the four
 * walls, its working given; a trust todo on every product too (AFK-687),
 * whose amendment the user answers in the Inbox. The work's refs are this
 * product's own: a hold is filed where its work is.
 */
const HOLD_FOR = z
  .array(z.string().min(1))
  .min(1)
  .max(20)
  .describe("The refs of this product's open work todos this blocks — each comes to need it in the same write");

/**
 * An Ops policy amendment as `file_trust` and `draft_amendment` take it
 * (AFK-526): an exact edit of the accepted policy, Edit's contract. It waits
 * on the trust todo, in the user's Inbox, word for word (AFK-687); the
 * user's Accept there is what writes it.
 */
const AMENDMENT = {
  old_string: z
    .string()
    .min(1)
    .describe("The exact text of the accepted Ops policy this replaces, whitespace included — unique in it unless replace_all"),
  new_string: z.string().describe("What replaces it, word for word as the policy will read"),
  replace_all: z.boolean().optional().describe("Replace every occurrence of old_string (default false)"),
};

/** What `file_trust` files (AFK-13045): a rewrite where it carries the whole text, else an edit. */
function filingShape(text: string | null): AmendmentShape {
  return text !== null ? "rewrite" : "edit";
}

/** What `draft_amendment` redraws past a rewrite (AFK-13045): a first draft where it carries content, else an edit. */
function redraftShape(args: { content?: string }): AmendmentShape {
  return args.content !== undefined ? "first" : "edit";
}

/** What the Reword judge reads of a filed change (AFK-11188): its edit, or else the rewrite's whole text. */
function changeOf(edit: AmendmentEdit | null, text: string | null): RewordChange {
  return edit ?? { rewrite: text! };
}

/** A redraft of the Ops policy edit on a trust todo, judged first where its title opens with Reword (AFK-11188). */
async function redraftEdit(productId: string, sessionId: string, trust: Todo, { edit, set }: { edit: AmendmentEdit; set: SetNamed }) {
  await requireRewordOn({ productId, sessionId, title: trust.title, document: "ops_manager", change: edit, unchanged: PENDING_STAYS });
  return await draftOnTrust(productId, trust, sessionId, edit, "ops_manager", [], set);
}

/** `file_trust`'s rewrite and its narrowing mark (AFK-13648), beside the edit's fields. */
const FILE_TRUST_TEXT = { rewrite: rewriteSchema("Ops policy"), narrowing: narrowingSchema("ops_manager") };

/** What `file_trust`'s run reads of the ops manager's tools. */
interface FileTrustAt {
  productId: string;
  sessionId: string;
  requireProduct: () => Promise<{ managed?: boolean }>;
  ownWork: (refs: string[]) => Promise<string[]>;
}

/** `file_trust`'s run: a narrowing written as a notice or filed (AFK-13648), else an unmarked amendment. */
function fileTrustRun({ productId, sessionId, requireProduct, ownWork }: FileTrustAt) {
  return narrowingFirst<OpsTrustCall & { narrowing?: boolean }>(
    async () => (await requireProduct()).managed !== false,
    async (raw) => await fileNarrowedEdit({ productId, sessionId, document: "ops_manager" }, raw, await ownWork(raw.for ?? [])),
    async (raw) => {
      await requireProduct();
      return await fileOpsAmendment({ productId, sessionId, ownWork }, raw);
    },
  );
}

/** An unmarked `file_trust` call, as `fileOpsAmendment` reads it. */
type OpsTrustCall = SetNames & { title: string; body: string; for?: string[]; old_string?: string; new_string?: string; replace_all?: boolean; rewrite?: string };

/**
 * An unmarked `file_trust` of the Ops policy: an edit or a rewrite (AFK-6983),
 * checked before anything is filed, on a trust todo that holds the work in
 * `for`. `ownWork` reads those refs as this product's own work.
 */
async function fileOpsAmendment(
  { productId, sessionId, ownWork }: { productId: string; sessionId: string; ownWork: (refs: string[]) => Promise<string[]> },
  raw: OpsTrustCall,
): Promise<string> {
  // A rewrite replaces the policy whole (AFK-6983), checked before anything is filed.
  const text = raw.rewrite !== undefined ? rewriteOnly(raw) : null;
  if (text !== null) await rewriteVersion(productId, text);
  const args = text !== null ? null : { ...raw, ...editOnly(raw) };
  const edit = args ? amendmentEdit(args) : null;
  // Checked before anything is filed, so a trust todo never stands
  // without an amendment the Inbox can show.
  if (edit) {
    const applies = await applyAmendment(productId, edit);
    if ("error" in applies) throw new Error(applies.error);
  }
  const set = await namedSet({ productId, trust: null, names: raw, document: "ops_manager", shape: filingShape(text) });
  await requireRewordOn({ productId, sessionId, title: raw.title, document: "ops_manager", change: changeOf(edit, text), unchanged: NOTHING_FILED });
  const { hold, work } = await fileHold({
    productId,
    hold: "trust",
    title: raw.title,
    body: raw.body,
    action: null,
    check: null,
    filedBy: { creator: "agent", sessionId },
    forTodos: await ownWork(raw.for!),
  });
  if (edit) await draftOnTrust(productId, hold, sessionId, edit, "ops_manager", [], set);
  else await draftRewriteOnTrust(productId, hold, sessionId, text!, "ops_manager", set);
  return JSON.stringify({
    ...(await holdView(hold, work.map((t) => t.ref))),
    ...withTitleNote(voiceOf([{ text: raw.title }, { text: raw.body }, edit ? { text: edit.newString, before: edit.oldString } : { text: text! }], "trust"), trustTitleNote(raw.title, "ops_manager")),
  });
}

/**
 * `file_trust`'s run with an Ops policy change that only narrows taken first
 * (AFK-13648): `narrowed` writes it as a notice or files it as an
 * amendment, refused on a Working agreement; `amend` takes every unmarked
 * call, which names the work it holds.
 */
function narrowingFirst<A extends { narrowing?: boolean; for?: string[] }>(
  managed: () => Promise<boolean>,
  narrowed: (raw: A) => Promise<string>,
  amend: (raw: A) => Promise<string>,
): (raw: A) => Promise<string> {
  return async (raw) => {
    if (raw.narrowing !== true) {
      if (raw.for === undefined) throw new Error("for names the work this amendment holds: give at least one ref, or mark a change that only narrows with narrowing");
      return await amend(raw);
    }
    if (!(await managed())) throw new Error("a Working agreement takes no narrowing: file it without narrowing, as an amendment");
    return await narrowed(raw);
  };
}

function amendmentEdit(args: { old_string: string; new_string: string; replace_all?: boolean }): AmendmentEdit {
  return { oldString: args.old_string, newString: args.new_string, replaceAll: args.replace_all ?? false };
}

const AMENDMENT_ROUTE = `The amendment is an exact edit of the accepted Ops policy (old_string → new_string, edit_doc's contract), checked against the policy as it stands, or a rewrite, the policy's whole new text. The trust todo shows it word for word in the user's Inbox, and the user's Accept there writes the policy edit and stamps it accepted. You are then handed the answer. That is the only way the policy changes when the user is not in your conversation: edit_doc and update_doc on it are refused.`;

/**
 * An ask's working as `file_ask` and `show_ask_working` take it (AFK-464,
 * Decided 4): the gate is in the tool, since a caveat in a briefing is read
 * past. Every field is required and none may be blank.
 */
const WORKING = {
  wall: z.enum(ASK_WALLS).describe("Which of the four walls stopped the act"),
  platform: z
    .string()
    .min(1)
    .max(80)
    .describe('The platform where the wall is, e.g. "Stripe", "Apple", "Entra"'),
  why: z
    .string()
    .min(1)
    .max(1000)
    .describe('The fact that makes it that wall, e.g. "afk@acme.example is not a member of Stripe" or "Apple keeps entitlement requests to the Account Holder"'),
  tried: z
    .string()
    .min(1)
    .max(2000)
    .describe("What you found by routes 1–3 of the sourcing order: the policy, the vaults, the keys held, the platform's machine identities. With wall not_invited, it links the platform's API reference page read for this act, as an http(s) URL"),
};

/** A `then` anywhere but on a choice's option (AFK-11610): kept in the schema so the call is refused with the reason rather than the key dropped. */
const THEN_REFUSED = z.unknown().optional().describe("Refused here: then goes on one of a choice's options");

/** An option of a choice: its words, or its words and the short text box picking it opens (AFK-11610). */
const OPTION = z.union([
  z.string().min(1).max(60),
  z.object({
    option: z.string().min(1).max(60).describe("The option's words, e.g. \"Differs\""),
    then: z
      .object({
        label: z.string().min(1).max(80).describe("The words over the box, e.g. \"What differs\""),
        pattern: z.string().min(1).max(200).optional().describe("A regular expression the words must match, as a text field's"),
        example: z.string().min(1).max(200).optional().describe("Words of the right shape, matching the pattern: the box's placeholder"),
      })
      .describe("One line of text the answer needs once this option is picked, kept apart from the option: the closing line reads NAME is Option: words"),
  }),
]);

/** One answer a step takes (AFK-10867): a choice where the answers are known in advance, else one line of text, or what a command printed (AFK-10868). */
const FIELD = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("choice"),
    name: z.string().min(1).describe("What the answer is, as a variable-like name the closing line records it under, e.g. RESTARTS"),
    label: z.string().min(1).max(80).describe("The words over it on the pane, e.g. \"Restarts since 10:16\""),
    options: z
      .array(OPTION)
      .min(MIN_CHOICES)
      .max(MAX_CHOICES)
      .describe(`${MIN_CHOICES} to ${MAX_CHOICES} answers, every one the person could give; an option that needs a few words after it, such as what differs, is { option, then: { label, pattern, example } }`),
    then: THEN_REFUSED,
  }),
  z.object({
    kind: z.literal("text"),
    name: z.string().min(1).describe("What the answer is, as a variable-like name the closing line records it under, e.g. VERSION_SHOWN"),
    label: z.string().min(1).max(80).describe("The words over it on the pane, e.g. \"The line it prints\""),
    pattern: z.string().min(1).max(200).optional().describe("A regular expression the answer must match, where you know its shape (^afk [0-9a-f]{7}$): the tick refuses one that doesn't"),
    example: z.string().min(1).max(200).optional().describe("An answer of the right shape, matching the pattern (afk 0000000): the field's placeholder, and what a refused answer is told it should look like. Give one with every pattern"),
    then: THEN_REFUSED,
  }),
  z.object({
    kind: z.literal("output"),
    name: z.string().min(1).describe("What the output is, as a variable-like name the closing line counts its lines under, e.g. READING_LOG"),
    label: z.string().min(1).max(80).describe("The words over the box on the pane, e.g. \"What it printed\""),
    then: THEN_REFUSED,
  }).describe("A box for all a command printed, on the step that runs the command: at most 64 KB, its secrets taken out before it is kept. One a step"),
]);

/** An ask's steps (AFK-684), on `file_ask` and `show_ask_working`. */
const STEPS = z
  .array(
    z.object({
      text: z
        .string()
        .min(1)
        .describe(`One act, imperative, with every value written in — at most ${MAX_ASK_STEP_CHARS} characters outside its command; a link as markdown. A command the user runs goes in one fenced block on lines of its own after the words, never inline, with no # comment on any line: at most ${MAX_ASK_FENCE_CHARS} characters`),
      paste: z
        .union([
          z.object({
            name: z.string().min(1).describe("The credential's variable, the same name the ask's credential check reads"),
            scope: z.enum(CREDENTIAL_SCOPES).describe("Whose Credentials card: this product's, or the client's"),
            jobs: z.array(z.enum(CREDENTIAL_JOBS)).min(1).describe("The jobs the key reaches, as the Credentials card lists them"),
            todos: z
              .array(z.string().min(1))
              .min(1)
              .optional()
              .describe("Todo refs on this product whose Dos and their Verifies alone the key reaches, from the moment it is saved: for a key a licence gives one todo's session. Takes scope product and jobs [\"do\"]"),
          }),
          // Kept so a call in the old shape gets the refusal that names the text field, until a release takes it away (AFK-783).
          z.object({
            name: z.string().min(1),
            plain: z.literal(true).describe("Refused: a value that is no key is a text field in the step's fields"),
            pattern: z.string().min(1).optional(),
          }),
        ])
        .optional()
        .describe("Where this step ends in a key afk stores: saved to the Credentials card and read by the ask's credential check, and saving it closes the ask. Never beside fields"),
      fields: z
        .array(FIELD)
        .min(1)
        .max(MAX_STEP_FIELDS)
        .optional()
        .describe(`The answers this step takes, on the step where the person sees what each records, at most ${MAX_STEP_FIELDS}: a tick saves the step's answers and Done sends them all. Each answer its own field, never several in one text. An ask with fields takes no check and no key step`),
    }),
  )
  .min(1)
  .max(MAX_ASK_STEPS)
  .describe(`1 to ${MAX_ASK_STEPS} steps the user follows in their own browser, terminal or hand`);

/** An ask's lapse (AFK-684), optional on `file_ask` and `show_ask_working`. */
const DUE = z
  .string()
  .min(1)
  .optional()
  .describe("When the ask lapses, where you know — an invitation's expiry, a renewal — as an ISO date or date-time");

/** A credential check (AFK-684), beside `at_assembly`. */
const CREDENTIAL_CHECK = z
  .object({
    scope: z.enum(CREDENTIAL_SCOPES),
    name: z.string().min(1),
    probe: z
      .object({
        provider: z
          .enum(PROBE_PROVIDERS)
          .describe("anthropic: a Claude API key. bedrock_api_key: a Bedrock API key. aws_iam: AWS IAM credentials, pasted as STS prints them ({\"Credentials\":{…}})"),
        region: z.string().min(1).optional().describe("The AWS Region the key is for, e.g. eu-north-1 — for bedrock_api_key and aws_iam only"),
      })
      .optional()
      .describe(
        "Where the key is for a provider afk can try (AFK-920): the check also makes one cheap call to it with the key — a one-token Claude call — and the ask stays open, with the provider's reason, until the provider accepts it",
      ),
  })
  .optional()
  .describe("Lifts once this variable is on the Credentials card of this product or of the client and, where a probe is set, that provider accepts it");

/** A host a click op names: a name alone, with no scheme, port or path. */
const CLICK_OP_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

/** What each sign-in Approve takes means, as file_ask's `sign_in` says it (AFK-11239). */
const SIGN_IN_MEANS: Record<(typeof CLICK_OP_SIGN_INS_TAKEN)[number], string> = {
  device_code: "a run signs itself in by device code",
  screen: "the person signs in on afk's browser",
};

/**
 * A click op (AFK-10219, part 1 of the click ops plan), optional on
 * `file_ask` and `show_ask_working`: the act afk does once a person in the
 * group it needs approves it. Its steps are the ask's own, which Do it
 * myself opens; until a driver exists, Approve records the approval and
 * starts nothing.
 */
const CLICK_OP = z
  .object({
    effect: z.string().min(1).max(600).describe("What is true once it is done, in one or two sentences, worded for the person deciding: the pane leads with it"),
    reach: z.string().min(1).max(300).describe("What it touches, e.g. \"acme's repositories\""),
    undo: z.string().min(1).max(300).describe("Whether and how it can be undone, or that it can't"),
    platform: z.string().min(1).max(80).describe('Where it acts, e.g. "GitHub"'),
    account: z.string().min(1).max(120).describe('As whom, e.g. "acme-bot"'),
    hosts: z
      .array(z.string().regex(CLICK_OP_HOST, "a host name alone, with no scheme, port or path"))
      .min(1)
      .max(20)
      .describe("The exact hosts afk's browser may reach, the platform's sign-in and asset hosts included; the pane names each before Approve"),
    sign_in: z.enum(CLICK_OP_SIGN_INS).describe(`${CLICK_OP_SIGN_INS_TAKEN.map((kind) => `${kind}: ${SIGN_IN_MEANS[kind]}`).join("; ")}. Approve takes no other sign-in yet`),
    device_code_provider: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe(`With sign_in device_code, the provider the run signs in with: ${DEVICE_CODE_PROVIDERS.filter((p) => !p.off).map((p) => p.name).join(" or ")}`),
    run: z
      .object({
        repo: z.string().min(1).max(100).describe("One of this product's repos"),
        commit: z.string().regex(/^[0-9a-f]{40}$/, "a commit by its whole hash").describe("A commit on the main branch of that repo, by its whole hash"),
        path: z.string().min(1).max(300).describe("The script's path in the repo at that commit"),
      })
      .optional()
      .describe("With sign_in device_code, the script the run executes once signed in, fixed at a commit on the main branch of its repo; the pane names it under Runs"),
    aws: z
      .object({
        start_url: z.string().min(1).max(200).describe("The IAM Identity Center start URL, https://<one label>.awsapps.com/start"),
        region: z.string().min(1).max(30).describe("The Identity Center's region, e.g. eu-west-2"),
        account_id: z.string().min(1).max(20).describe("The AWS account the script acts in, its 12 digits"),
        role: z.string().min(1).max(64).describe("The permission set the script acts as in that account"),
      })
      .optional()
      .describe("With device_code_provider AWS, where the run signs in: the pane shows each before Approve. `account` is the Identity Center user the person signs in as, and `hosts` the exact service endpoints the script calls, each <service>.amazonaws.com or <service>.<region>.amazonaws.com"),
    keeps: z
      .array(z.object({ name: z.string().min(1), scope: z.enum(CREDENTIAL_SCOPES), jobs: z.array(z.enum(CREDENTIAL_JOBS)).min(1) }))
      .max(4)
      .optional()
      .describe("Keys afk may keep from a page, each shaped as a paste slot"),
    uses: z.array(z.string().min(1)).max(4).optional().describe("Credentials afk may type into a page, by their variable"),
    approvers: z
      .enum(CLICK_OP_APPROVERS)
      .optional()
      .describe("The group whose Approve it needs: production (Production approvers, the default) or guardrail (Guardrail approvers, for a held setting)"),
  })
  .optional()
  .describe("Where afk can do the act once a person approves it, the click op: the pane shows its effect, account, reach, undo and hosts first, with Approve, and the steps folded under Do it myself");

/**
 * A click op's sign-in refused unless Approve takes it (AFK-11239): the
 * schema keeps `none` among its values, since narrowing it would break a
 * caller, so file_ask refuses it here.
 */
function assertSignInTaken(raw: NonNullable<z.infer<typeof CLICK_OP>>): void {
  if (!signInTaken(raw.sign_in)) throw new Error(`afk's Approve takes no click op signed in by ${raw.sign_in} yet: sign_in is ${CLICK_OP_SIGN_INS_TAKEN.join(" or ")}`);
}

/**
 * A click op, in a browser or on afk's own Settings, refused while Click ops
 * are off (AFK-10228): a session spawned while they were on keeps words that
 * offer one, and one filed now could never be approved.
 */
async function refuseClickOpWhileOff(args: { settings?: unknown; click_op?: unknown }): Promise<void> {
  const clickOp = args.settings || args.click_op;
  if (clickOp && !(await clickOpsOn())) throw new Error(CLICK_OPS_OFF_REFUSAL);
}

/**
 * A device code's own fields, refused unless they go together (AFK-10223):
 * `device_code_provider` and `run` with sign_in device_code alone, the
 * provider one afk keeps and has switched on here.
 */
function assertDeviceCode(raw: NonNullable<z.infer<typeof CLICK_OP>>): void {
  if (raw.sign_in !== "device_code") {
    if (raw.device_code_provider) throw new Error("device_code_provider goes only with sign_in device_code");
    if (raw.run) throw new Error("run goes only with sign_in device_code");
    if (raw.aws) throw new Error("aws goes only with sign_in device_code");
    return;
  }
  if (!raw.device_code_provider) throw new Error("a click op with sign_in device_code names its device_code_provider");
  if (!raw.run) throw new Error("a click op with sign_in device_code names the run's script: run's repo, commit and path");
  const refused = providerRefusal({ provider: raw.device_code_provider, aws: awsOf(raw.aws) }, raw.hosts);
  if (refused) throw new Error(refused);
}

/** An AWS run's sign-in as file_ask takes it, as the click op keeps it (AFK-10227). */
function awsOf(raw: NonNullable<z.infer<typeof CLICK_OP>>["aws"]): ClickOpAws | undefined {
  if (!raw) return undefined;
  return { startUrl: awsStartUrl(raw.start_url) ?? raw.start_url.trim(), region: raw.region.trim().toLowerCase(), accountId: raw.account_id.trim(), role: raw.role.trim() };
}

/** Why a device-code click op's provider, its AWS sign-in, or a host it names beside them, is refused here; null where none is. */
function providerRefusal(signIn: { provider: string; aws?: ClickOpAws }, hosts: readonly string[]): string | null {
  const provider = providerFor(signIn, deviceProvidersHere(boardOrigin()));
  if ("refused" in provider) return provider.refused;
  const outside = ownHostRefusal(provider, hosts);
  return outside ? `a device-code click op names only hosts its provider has: ${outside}` : null;
}

/**
 * A click op signed in on the driver's screen, refused unless its platform is
 * one afk's browser drives here (AFK-11783): one whose signed-in account afk
 * reads, or one its product or client declared (AFK-11816), else Approve's
 * plan refuses it and the person's sign-in is wasted.
 */
function assertBrowserPlatform(raw: NonNullable<z.infer<typeof CLICK_OP>>, world: PlanWorld): void {
  if (raw.sign_in !== "screen") return;
  const platforms = platformsHere(world.origin, world.env, world.declared ?? []);
  if (!platformNamed(raw.platform, platforms)) {
    throw new Error(`afk's browser does click ops only on a platform whose signed-in account it reads (${platforms.map((p) => p.name).join(", ")}), not on ${raw.platform.trim()}: file this act as steps, or by device code where its command line does it`);
  }
}

/**
 * A click op in afk's browser whose platform reaches its product (AFK-11816,
 * criterion 9): one of afk's own, or one the product or its client
 * declared, while declared platforms are on; hosts its driver's plan takes;
 * and on a declared platform `keeps` only where its declaration names the
 * shape of its keys (decision 21, AFK-11820), which afk's redaction applies
 * before the driver reads a page. So the ops manager hears it here, not the
 * approver at Approve.
 */
function assertPlatform(raw: NonNullable<z.infer<typeof CLICK_OP>>, world: PlanWorld): void {
  if (raw.sign_in !== "screen") return;
  const platform = platformOf({ platform: raw.platform.trim() }, world);
  if (platform?.declared) {
    if (!world.declaredOn) throw new Error(DECLARED_OFF_REFUSAL);
    if (raw.keeps?.length && !platform.keyShapes?.length) throw new Error(declaredKeepsRefusal(platform));
  }
  const plan = driverPlan({ platform: raw.platform.trim(), hosts: raw.hosts, signIn: { kind: "screen" } }, null, world);
  if ("refused" in plan) throw new Error(plan.refused);
}

/** A click op as handed in, as its column keeps it, unapproved; or the refusal. */
async function readClickOp(raw: z.infer<typeof CLICK_OP>, productId: string): Promise<StoredClickOp | null> {
  if (!raw) return null;
  // Checked here as well as by the schema, as the working is: the hosts are what the pane names before Approve.
  const bad = raw.hosts.find((h) => !CLICK_OP_HOST.test(h));
  if (bad !== undefined || raw.hosts.length === 0) throw new Error(`a click op's hosts are host names alone, with no scheme, port or path, not "${bad ?? ""}"`);
  assertSignInTaken(raw);
  assertDeviceCode(raw);
  const world = await planWorldFor(productId);
  assertBrowserPlatform(raw, world);
  assertPlatform(raw, world);
  const text = (v: string) => v.trim();
  return {
    effect: text(raw.effect),
    reach: text(raw.reach),
    undo: text(raw.undo),
    platform: text(raw.platform),
    account: text(raw.account),
    hosts: [...new Set(raw.hosts.map((h) => h.toLowerCase()))],
    signIn: raw.sign_in === "device_code" ? { kind: "device_code", provider: text(raw.device_code_provider!), ...(raw.aws ? { aws: awsOf(raw.aws)! } : {}) } : { kind: raw.sign_in },
    keeps: raw.keeps ?? [],
    uses: raw.uses ?? [],
    ...(raw.run ? { run: { repo: text(raw.run.repo), commit: raw.run.commit, path: text(raw.run.path) } } : {}),
    approvers: raw.approvers ?? "production",
    settings: null,
    approved: null,
  };
}

/**
 * A write on afk's own Settings (AFK-10224, part 9 of the click ops plan),
 * optional on `file_ask` and `show_ask_working` in place of \`click_op\`:
 * the click op carries the one call, and afk's code words its effect, reach,
 * undo and its one step from it, so the ask takes no steps of its own.
 */
const SETTINGS = z
  .object({
    write: z
      .enum(SETTINGS_WRITES)
      .describe(
        "key_reach: the todos whose Dos alone a key on this product's card reaches (key, todos; empty todos for every session of its jobs); key_jobs: the jobs a key reaches (key, jobs, scope); key_removal: a key off the card (key, scope); client_cell: the cell that runs the sessions of this product's client (cell, null for none); account_models: a model account's model map (account, models); cell_resume: a paused cell takes sessions again (cell); session_end: a session ends (session); job_dial: one job's model or effort on Settings › Models (dial, job, level, value); product_pace: a product's pace on its Plan (pace, product). Never the kill switch, record retention or the SIEM sink: those stay a person's presses on Settings",
      ),
    key: z.string().min(1).optional().describe("The key's variable, as its Credentials card lists it"),
    scope: z.enum(CREDENTIAL_SCOPES).optional().describe("Whose Credentials card the key is on: this product's (the default) or the client's"),
    todos: z.array(z.string().min(1)).max(20).optional().describe("Todo refs on this product, for key_reach"),
    jobs: z.array(z.enum(CREDENTIAL_JOBS)).min(1).optional().describe("The jobs, for key_jobs"),
    cell: z.string().min(1).nullable().optional().describe("A cell's name, for client_cell (null for no cell) and cell_resume"),
    account: z.string().min(1).optional().describe("A model account's name, for account_models"),
    models: z.record(z.string(), z.string()).optional().describe("The model map account_models sets: first-party model id to the provider's own"),
    session: z.string().min(1).optional().describe("A session's id or ref, for session_end"),
    dial: z.enum(["model", "effort"]).optional().describe("Which of the job's dials job_dial sets"),
    job: z.enum(SESSION_JOBS).optional().describe("The job whose row on Settings › Models job_dial sets"),
    level: z.enum(["all", "client", "product"]).optional().describe("Where job_dial sets it: All clients, this product's client, or this product (the default)"),
    value: z.string().min(1).nullable().optional().describe("For job_dial: a model id or an effort level that Settings › Models offers the job at that level, or null to clear the dial so the level inherits again"),
    pace: z.number().min(0).nullable().optional().describe("For product_pace: the pace a person decided, in dollars a day (0 holds every new Do), or null to run the product unpaced"),
    product: z.string().min(1).optional().describe("For product_pace: the product it paces, by name or id; this product by default, or another product of the same client unless the client keeps its products apart, and from afk's own product any product"),
  })
  .optional()
  .describe("A write on afk's own Settings, in place of click_op: a click op whose Approve makes the change from the approver's own browser, with no steps, no Do it myself and no driver; afk words its effect and its one step from the write");

/** A Settings write handed in, refused beside what only an ask as steps or a browser's click op takes. */
async function settingsArgs(args: { settings?: z.infer<typeof SETTINGS>; click_op?: unknown; steps?: unknown; credential?: unknown; at_assembly?: unknown; key_vault?: unknown }, productId: string, sessionId: string) {
  if (args.click_op) throw new Error("give settings or click_op, never both: a click op on afk's own Settings carries its write alone");
  if (args.steps) throw new Error("a click op on afk's own Settings takes no steps: afk words its one step from the write");
  if (args.credential || args.at_assembly || args.key_vault) throw new Error("a click op on afk's own Settings takes no check: it closes once the store holds what its write writes");
  return settingsClickOp(args.settings!, productId, sessionId);
}

/** A Settings write as its click op holds it, the effect and its one step worded by afk's code from it. */
async function settingsClickOp(raw: NonNullable<z.infer<typeof SETTINGS>>, productId: string, sessionId: string): Promise<{ clickOp: StoredClickOp; step: string }> {
  const settings = await readSettingsWrite(raw, productId);
  if (settings.write === "product_pace") await notePaceAcross(settings, productId, sessionId);
  const words = await settingsWords(settings, productId);
  return {
    clickOp: {
      effect: words.effect,
      reach: words.changes,
      undo: words.undo,
      platform: SETTINGS_PLATFORM,
      account: "the approver",
      hosts: [],
      signIn: { kind: "none" },
      keeps: [],
      uses: [],
      approvers: "production",
      settings,
      approved: null,
    },
    step: words.step,
  };
}

/** A click op as handed in, read and its run's script checked (AFK-10223); or the refusal. */
async function checkedClickOp(raw: z.infer<typeof CLICK_OP>, productId: string): Promise<StoredClickOp | null> {
  const clickOp = await readClickOp(raw, productId);
  await assertRunScript(clickOp, productId);
  return clickOp;
}

/** A device-code click op's script, refused unless it is a file of one of this product's repos at a commit on that repo's main (AFK-10223). */
async function assertRunScript(clickOp: StoredClickOp | null, productId: string): Promise<void> {
  if (!clickOp?.run) return;
  const product = await getProduct(productId);
  if (!product) throw new Error("no such product");
  const read = await scriptAt(product.slug, product.repos.map((r) => r.name), clickOp.run);
  if ("refused" in read) throw new Error(`the click op's run: ${read.refused}`);
}

/** The due date as handed in, as the store keeps it, or undefined where none was given. */
function readDue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`"${value}" is not a date`);
  return new Date(t).toISOString();
}

/**
 * The steps as handed in, checked against the ask's check, or the refusal.
 * A paste slot naming todos names this product's own (AFK-2102), so a paste
 * never fails narrowing the key to a todo that isn't there.
 */
async function steps(raw: Parameters<typeof readAskSteps>[0], check: AskCheck | null, productId: string): Promise<AskStep[]> {
  const read = readAskSteps(raw, check);
  if ("error" in read) throw new Error(read.error);
  for (const step of read.steps) {
    if (!step.paste || step.paste.plain) continue;
    for (const named of step.paste.todos ?? []) {
      const todo = await getTodo(named);
      if (!todo || todo.productId !== productId) throw new Error(`the paste slot lists ${named}, which is no todo on this product`);
    }
  }
  return read.steps;
}

/**
 * A credential check with no paste slot for its variable passes on any row
 * of it, so on a card that already holds one it would pass the moment the
 * ask is filed, and the sweep close it with nothing done (AFK-4005). A
 * slot names the jobs the key is for, and the check then waits for a row
 * reaching them.
 */
async function assertCheckWaits(check: AskCheck | null, askSteps: AskStep[], productId: string): Promise<void> {
  if (check?.kind !== "credential") return;
  if (askSteps.some((s) => s.paste && !s.paste.plain && s.paste.name === check.name)) return;
  const product = await getProduct(productId);
  if (!product) return;
  const card = check.scope === "product" ? await listCredentials(productId) : await listClientCredentials(product.clientId);
  // A retired row (AFK-11139) reaches nobody, so it meets no check (AFK-11740): a slotless one on its variable waits.
  if (!card.some((c) => c.envVar === check.name && !c.retiredAt)) return;
  const where = check.scope === "product" ? "this product's Credentials card" : "the client's Credentials card";
  throw new Error(
    `${check.name} is already on ${where}, so a credential check on it with no paste slot would pass the moment the ask is filed. ` +
      `Give the step that ends in the key a paste slot naming the jobs it is for, and the check waits for a row reaching them; or file the ask with no check, and close it once you see it done`,
  );
}

/** The working as handed in, or the gate's refusal — checked here as well as by the schema, since the gate is the point. */
function readWorking(args: { wall?: unknown; platform?: unknown; why?: unknown; tried?: unknown }, tool: "file_ask" | "show_ask_working" = "file_ask"): AskWorking {
  if (!isAskWall(args.wall)) {
    throw new Error(`${tool} needs the wall that makes this act the user's — one of ${ASK_WALLS.join(", ")}. With none, it is not an ask: source it (the sourcing order), or file_trust for the policy that licenses it`);
  }
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const working = { wall: args.wall, platform: text(args.platform), why: text(args.why), tried: text(args.tried) };
  for (const field of ["platform", "why", "tried"] as const) {
    if (!working[field]) throw new Error(`${tool} needs ${field} — the gate refuses an ask without it`);
  }
  // No machine access is judged per act, against the page read for it (AFK-7278).
  if (working.wall === "not_invited" && !linksAPage(working.tried)) {
    throw new Error(
      `${tool} with wall not_invited needs tried to link, as an http(s) URL, the platform's API reference page you read for this act: the wall stands only where that page shows no way to do the act, or one that only a credential an administrator makes can call`,
    );
  }
  return working;
}

/** How far back file_ask looks for a No machine access ask on the same platform (AFK-7278). */
export const SAME_PLATFORM_DAYS = 30;

/** How many of them it lists, newest first: AWS had 29 in the 30 days to 13 Nov 2026, and the rest are counted (`samePlatformMore`). */
const SAME_PLATFORM_LISTED = 10;

/**
 * The No machine access asks of the last 30 days on the platform a new one
 * names (AFK-7278), on this product and its client's other products, open,
 * closed or handed back, newest first: so the ops manager sees that it
 * asked for an act there last week before it asks the user for another.
 */
async function samePlatformAsks(productId: string, platform: string, now: Date = new Date()): Promise<Todo[]> {
  const product = await getProduct(productId);
  if (!product) return [];
  const products = await listProductsForClient(product.clientId);
  const since = new Date(now.getTime() - SAME_PLATFORM_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const asks = await asksFiledSince([productId, ...products.map((p) => p.id)], "not_invited", since);
  return asks.filter((a) => a.askWorking !== null && samePlatform(a.askWorking.platform, platform));
}

/** A No machine access ask on the same platform as file_ask lists it (AFK-7278): what it asked, where, and what came of it. */
async function samePlatformView(ask: Todo, productId: string) {
  const product = ask.productId === productId ? null : await getProduct(ask.productId);
  return {
    ref: ask.ref,
    title: ask.title,
    ...(product ? { product: product.name } : {}),
    platform: ask.askWorking?.platform ?? null,
    filedAt: ask.createdAt,
    state: ask.handedBackAt ? "handed back as work" : ask.state === "open" ? "open" : ask.outcome === "done" ? "closed, done" : "closed, won't do",
    why: ask.askWorking?.why ?? null,
    tried: ask.askWorking?.tried ?? null,
  };
}

/** What file_ask says when it hands a call back for a second ask on one platform (AFK-7278). */
export const SAME_PLATFORM_NOTE =
  "`samePlatform` lists the No machine access asks of the last 30 days on this platform, on this product and this client's other products, whatever act each was for: each is one the user was already asked to do there by hand. Read the platform's API reference for this act. Where it shows the act callable with a credential an administrator makes, ask instead for one administrator key for the platform, pasted for your own job alone, as your brief says, and never a second dashboard act. Where this call already asks for that key, or the page shows no way to do the act at all, call file_ask again with the same title and `for`, and it is filed.";

/**
 * What file_ask says once it files an administrator key's ask (AFK-7579): a
 * key pasted for the ops manager's job alone, after `samePlatform`. The brief
 * says the same, but the eval case showed the turn ending on the filing.
 */
export const ADMIN_KEY_NOTE = {
  next: "This ask is for an administrator key, for your own job alone. Three calls are owed in this turn, each in `owed`, before you answer the work that needed it: answering first leaves the key unlicensed and its custody unset.",
  owed: [
    "set_expiry: the key's Expiry register entry.",
    "file_trust: the amendment to your accepted Ops policy, which search_docs finds among your own documents, naming what the key may make or do and where what it makes is kept, whatever the policy says now, since the amendment is how it comes to name the key.",
    "ask_questions, kind security: the Security lead's Secrets custody term for the key, beside the amendment.",
  ],
};

/** Whether an ask's paste slots are all for a key the ops manager's job alone reaches. */
export function forOpsManagerAlone(steps: { paste?: { plain?: boolean; jobs?: string[] } | null }[]): boolean {
  const slots = steps.flatMap((s) => (s.paste ? [s.paste] : []));
  return slots.length > 0 && slots.every((p) => !p.plain && p.jobs?.length === 1 && p.jobs[0] === "ops_manager");
}

/**
 * The file_ask calls handed back once (AFK-3311), by session: the title and
 * the work's ids as they came, so the same call again files and a changed
 * one is checked afresh, and forgotten once used, as ask_questions'
 * `storeChecked` is. In memory, so a restart costs one more hand-back.
 */
const askHandedBack = new Map<string, Set<string>>();

/**
 * The open asks the work in `for` already needs, wherever they are filed
 * (AFK-3311): two ops manager sessions live at once filed the same five
 * asks for one todo, and a sibling's ask the work waits on through
 * wait_on_ask is never among this product's holds.
 */
async function asksHolding(workIds: string[]): Promise<Todo[]> {
  const edges = await needsForTodos(workIds);
  const refs = new Set<string>();
  for (const id of workIds) {
    for (const need of edges.get(id)?.needs ?? []) if (need.hold === "ask" && need.state === "open") refs.add(need.ref);
  }
  const asks = await Promise.all([...refs].map((ref) => getTodo(ref)));
  return asks.filter((t): t is Todo => t !== null && t.hold === "ask" && t.state === "open");
}

function pastesOf(todo: Todo): AskPaste[] {
  return askStepsOf(todo).flatMap((s) => (s.paste ? [s.paste] : []));
}

/**
 * Whether two slots land on one value (AFK-3311): a key slot of one name
 * and scope sharing a job is the same card row (`rowForSlot`, AFK-4005), so
 * saving the second would replace the first's key or be refused; two plain
 * slots of one name record one value twice. A same-name key for other jobs
 * is another row, never a collision.
 */
function sameSlot(a: AskPaste, b: AskPaste): boolean {
  if (a.name !== b.name) return false;
  if (a.plain || b.plain) return a.plain === true && b.plain === true;
  return a.scope === b.scope && a.jobs.some((job) => b.jobs.includes(job));
}

/**
 * The open ask a new ask's slots would collide with, whatever work it holds
 * (AFK-3311): this product's for a product slot or a plain one, the
 * client's products' for a client slot, and the asks the work already needs.
 */
async function slotCollision(productId: string, slots: AskPaste[], holding: Todo[]): Promise<{ ask: Todo; slot: AskPaste } | null> {
  if (slots.length === 0) return null;
  const product = await getProduct(productId);
  const clientWide = product && slots.some((s) => !s.plain && s.scope === "client");
  const productIds = clientWide ? (await listProductsForClient(product.clientId)).map((p) => p.id) : [productId];
  const open = [...holding, ...(await listOpenHoldsIn(productIds))].filter((t) => t.hold === "ask");
  for (const ask of open) {
    const own = ask.productId === productId;
    for (const theirs of pastesOf(ask)) {
      const slot = slots.find((s) => sameSlot(s, theirs) && (own || (!s.plain && s.scope === "client")));
      if (slot) return { ask, slot };
    }
  }
  return null;
}

/** An open ask as file_ask hands it back (AFK-3311): what tells two acts apart, since two sessions title one act differently. */
async function heldBackView(ask: Todo, workIds: string[], productId: string, sessionId: string) {
  const edges = await needsForTodos([ask.id]);
  const product = ask.productId === productId ? null : await getProduct(ask.productId);
  return {
    ref: ask.ref,
    title: ask.title,
    ...(product ? { product: product.name } : {}),
    platform: ask.askWorking?.platform ?? null,
    check: ask.holdCheck ? sayAskCheck(ask.holdCheck) : null,
    pastes: pastesOf(ask).map((p) => (p.plain ? { name: p.name, plain: true } : { name: p.name, scope: p.scope, jobs: p.jobs })),
    filedBy: ask.creatorSessionId,
    ...(ask.creatorSessionId === sessionId ? { yours: true } : {}),
    ...(isSentBack(ask) ? { sentBack: await sentBackView(ask) } : {}),
    holds: (edges.get(ask.id)?.neededBy ?? [])
      .filter((w) => w.state === "open" && (w.productId === productId || workIds.includes(w.id)))
      .map((w) => w.ref),
  };
}

/** What file_ask says when it hands a call back unfiled (AFK-3311). */
const ASK_HELD_BACK_NOTE =
  "Nothing was filed: the work in `for` already needs these open asks, and one may be this act, filed by another session of yours or by you before a compaction (`yours`). Compare the platform, the paste slots and the check, not the title alone. Where one is this act, use it and answer whoever asked with its ref; where it was sent back (`sentBack`), raise it again with show_ask_working, never as a new ask; to add work to one, show_ask_working on this product's or wait_on_ask on a sibling's. Where this is a different act, call file_ask again with the same title and `for`, and it is filed.";

/** Whether a rewrite left an ask's working as it was. */
function sameWorking(a: AskWorking | null, b: AskWorking): boolean {
  return a !== null && a.wall === b.wall && a.platform === b.platform && a.why === b.why && a.tried === b.tried;
}

/** Whether a click op handed in states what the ask already holds, its approval and hash aside (AFK-10219). */
function sameClickOp(held: ClickOp | null, next: StoredClickOp): boolean {
  if (held === null) return false;
  const stated = (c: Omit<StoredClickOp, "approved">) =>
    JSON.stringify([c.effect, c.reach, c.undo, c.platform, c.account, c.hosts, c.signIn, c.keeps, c.uses, c.approvers, c.settings ?? null]);
  return stated(held) === stated(next);
}

/** What a sent-back ask asks of the ops manager (AFK-864), on show_ask_working and read_asks. */
const SENT_BACK_RULE =
  "read_asks marks `sentBack` on an ask the user tried and could not do: `step` gives the step it went wrong at, `reason` what happened, and `output` what the command printed where they pasted it, and the ask is out of their Inbox until you raise it again. Work out what the steps assumed that isn't there; fix it where it is yours (a credential, an environment); where it is part of the waiting work, such as a Do's build or setup, message the Do on that work and wait for a reply. Then raise the ask again here with rewritten steps or working — never unchanged, which this refuses. Where it is moot, close it, re-aim the work, or hand it back.";

/** A click op as read_asks and file_ask show it (AFK-10219): what it states, and whether and by whom it was approved. */
function clickOpView(clickOp: NonNullable<Todo["clickOp"]>) {
  const { hash: _hash, approved, ...rest } = clickOp;
  void _hash;
  return { ...rest, approved: approved ? `${approved.by.name} at ${approved.at}` : null };
}

async function holdView(todo: Todo, workRefs: string[]) {
  return {
    ref: todo.ref,
    hold: todo.hold,
    title: todo.title,
    ...(todo.hold === "ask"
      ? {
          steps: askStepsOf(todo),
          ...(todo.askSteps === null ? { stepsOwed: "filed before steps: the single action reads as one step — rewrite it as steps with show_ask_working" } : {}),
          ...(todo.askDue ? { due: todo.askDue } : {}),
          wall: todo.askWorking ? sayAskWorking(todo.askWorking) : null,
          ...(isSentBack(todo) ? { sentBack: await sentBackView(todo) } : {}),
          ...(todo.clickOp ? { clickOp: clickOpView(todo.clickOp) } : {}),
        }
      : {}),
    ...(todo.holdCheck ? { check: sayAskCheck(todo.holdCheck) } : {}),
    ...(todo.hold === "trust" ? await trustView(todo) : {}),
    holds: workRefs,
  };
}

/**
 * A trust todo's pending amendment as read_asks shows it, or null where none
 * waits (AFK-526).
 */
async function trustView(todo: Todo) {
  const a = await pendingAmendmentFor(todo.id);
  return {
    // A rewrite reads as its whole text and the version it replaces (AFK-6983), never as an empty old_string.
    amendment: !a ? null : a.rewrites != null ? { rewrite: a.newString, rewrites: a.rewrites } : { oldString: a.oldString, newString: a.newString, replaceAll: a.replaceAll },
  };
}

/**
 * `read_alerts` (AFK-350). The poll's words name the groups they are for
 * (`alertWords`, AFK-4671), but this tool is where their state and details
 * live, and where a word counts as heard. A grant of its own, served
 * just ahead of `opsManagerTools` and on the same gate, because the eval
 * suite's mocked catalogue takes the ops manager's grant without it.
 */
export function readAlertsTools(productId: string, sessionId: string): HarnessTool[] {
  return [
    defTool(
      "read_alerts",
      "Read this product's current alert state: every group your poll is watching, its source, whether it is currently bad, how long it has been so, whether that counts as persistent yet (two consecutive polls or ten minutes — see your Ops policy's runbook for what you may do about a persistent one), and the last reading's own details (a Grafana rule's summary and runbook annotation, a check's name), and what you were last woken about it: `lastWokenState` and `lastWokenAt`, both null for a group that has never woken you. A group tells you once it has stayed bad, and again as soon as it reads ok after you were told it was bad — a recovery is told too, so an all-ok answer can be what you were told. The poll tells a live ops-manager session, or wakes one where none is live, naming the groups in its words. The groups a word was for are the ones whose `lastWokenAt` is that word's time; the latest `lastWokenAt` on the board is the latest word. A word counts as heard once the session it told or started calls this tool: one whose session ended first is said again for the same groups, so a group can read ok beside `lastWokenState` bad where the word that told of it going bad was lost. A source's own reachability is one more group, keyed \"__collector__\" — bad there means the poll cannot see that source at all, not that anything behind it is down. `sources` lists every source the poll reads, by id, with its kind, label, the place it watches, filter and whether it is on: set_alert_source and remove_alert_source change yours. A source of kind place_down is afk's own probe of the places your policy serves and probes: a place reads bad once its probe has failed 3 minutes in a row.",
      {},
      async () => {
        const now = new Date();
        const sources = (await listAlertSources(productId)).map((s) => ({ id: s.id, kind: s.kind, label: s.label, place: s.place, filter: s.filter, enabled: s.enabled }));
        const rows = (await listAlertGroupStates(productId)).map((row) => ({
          source: row.sourceId,
          groupKey: row.groupKey,
          label: row.label,
          state: row.state,
          persistent: isPersistentBad(row, now),
          since: row.state === "bad" ? row.firstBadAt : row.lastReadAt,
          lastReadAt: row.lastReadAt,
          lastWokenState: row.lastWokenState,
          lastWokenAt: row.lastWokenAt,
          details: row.details,
        }));
        // The wake this session was started for has reached it (AFK-4468), so the poll never sends it again.
        await markAlertsRead(productId, sessionId);
        return JSON.stringify({ sources, groups: rows });
      },
    ),
  ];
}

/**
 * An instant in UTC, its seconds optional: what `z.string().datetime()` took
 * until zod 4.6 began requiring the seconds (AFK-2408). Pinned so a call given
 * to the minute, valid against the tool's input as sessions loaded it, still
 * parses; the date part refuses an impossible day as before.
 */
const instant = z
  .string()
  .regex(
    /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z))$/,
    "an ISO 8601 instant in UTC, e.g. 2026-10-24T18:00:00Z",
  )
  .meta({ format: "date-time" });

/**
 * Route timings' read (AFK-1745), for the manager its check wakes: the ops
 * manager, and the tech lead once it is on. Served on the same gate as
 * `read_alerts`, beside it.
 */
export function readRouteTools(): HarnessTool[] {
  return [
    defTool(
      "read_route_readings",
      "Read the board's route timings: each route's requests, p50 and p95 in ms, 5xx count, the mean and most statements of every noted request (every timed one, and every answer held open by design that ended, such as a runner's hello, event post or MCP call, an event stream never), the mean and most processes each forked (git or not) with those forked behind it by a kept read's flight, counted apart, and the mean and most bytes of the requests readRoute rendered, and for the timed requests slower than their target, `slow`: how many, and their mean ms by what they waited on (wait, a statement in flight behind a full pool; turn, behind another transaction; statements; other, none of those) and by stage, where proxy (the sign-in gate), render (to the answer's first byte) and answer (from there to its last) sum to the request's time, keys (the wait on the issuer's keys) sits inside proxy, kept (the wait on kept readings) and the store's split sit inside the stages, mostly render, and held (the server's thread held while it ran, by anything, its own work included) overlaps them all, so a row of one slow look reads that look, and the server's log has a `slow look` line for each with its request id; a request serving a stored file's bytes (an asset, a still's image, a clip, an attachment, a design's still or PDF) is timed only until its headers go, so the file's transfer after them, a slow link's included, counts against no target, and a thread held during it shows only in `stalls`; over a window, every install together and install by install, each server's first ten minutes after it starts (the warm-up) included and judged like any other, and handed back on its own as `warmUp` too; Next's link prefetches, which nobody waits on, come back apart as `prefetches` and count against no target; so do software's requests, from a script or a session's browser (curl, Python, Node's fetch, a headless Chromium, a session's marked browser, afk's probes), which come back apart as `automated`, beside `prefetches`, warm-up and prefetches included, though on a route held open by design (the MCP, runners' and agents' calls, git) they stay in, for Q5; a person's tab fetching again an answer it already draws, at a nudge, a poll or a kept answer's remount, comes back apart as `refetches`, its warm-up included, and no Q1 or Q2 target reads it, though Q5 counts its 5xx, so each route's p95 is the one Q1 or Q2 judges: a view's first look and a fetch a press awaits stay in it, and so do the refetches of the reads that mark none, the refs' icons (`RefKindsProvider`) and the Apps and integrations card; the register's targets they are measured against (Q1 a GET's p95, Q2 any other method's, in ms; Q5 a day's 5xx share); `standing`, what the check flags now — each route over target or slower than under the last install, with the reading, since when, who it woke, and `hold`, the todo decide_route_flag recorded as holding its fix, or null; and `stalls`, the server's thread held past half a second, install by install and process by process, warm-up and all: how many, the longest and the time held in ms, hour by hour. The window defaults to the start of the last install before the running one, so the two can be compared.",
      {
        route: z.string().min(1).optional().describe("One route as the app names it, e.g. /api/products/[id]/todos"),
        method: z.string().min(1).optional().describe("One method, e.g. GET"),
        from: instant.optional().describe("The window's start, an instant"),
        to: instant.optional().describe("The window's end, an instant; now by default"),
      },
      async (args) => {
        const { readRouteReadings } = await import("../route-readings-read");
        const { routeInstalls } = await import("../store/bound/route-readings");
        const { runningVersion } = await import("../route-timings");
        let from = args.from ?? null;
        if (!from) {
          const installs = await routeInstalls();
          const at = installs.findIndex((i) => i.version === runningVersion());
          from = installs[at > 0 ? at - 1 : Math.max(0, at)]?.first ?? null;
        }
        // Each standing row with the todo that holds its fix, where one does (AFK-7384).
        const { routeHolds } = await import("../store/bound/route-readings");
        const { holdKey } = await import("../route-holds");
        const holds = new Map((await routeHolds()).map((h) => [holdKey(h), h]));
        const read = await readRouteReadings({ ...args, from });
        const standing = read.standing.map((f) => {
          const h = holds.get(holdKey(f));
          return { ...f, hold: h ? { todo: h.todo, open: h.open, closedAt: h.closedAt, reading: h.reading, figures: h.figures, decidedBy: h.decidedBy, decidedAt: h.decidedAt, landed: h.landed, liftedAt: h.liftedAt } : null };
        });
        return JSON.stringify({ ...read, standing });
      },
    ),
  ];
}

/** How many of an install's groups `read_browser_errors` hands back, most thrown first. */
export const BROWSER_TOP_GROUPS = 20;

/**
 * Q5's browser read (AFK-2873), for afk's own ops manager, whom the browser
 * reading tells, and its tech lead. Served on product afk alone
 * (`Seat.platform`): a sample can carry what a page was showing, from any
 * client's people on a hub, and redaction takes out secrets, never content.
 */
export function readBrowserErrorTools(): HarnessTool[] {
  return [
    defTool(
      "read_browser_errors",
      "Read what broke in browsers on afk's board under one install: `counts`, its throws by kind (page and app: afk's page or app error page showed in place of a page; window: an uncaught error; rejection: an unhandled promise rejection; overflow: past the install's 500 groups), route and whether the browser was a person's or software's, with how many faults (groups) each holds; `groups`, its most thrown faults, up to 20, each with its count, how many of those came on a page hidden since it loaded and how many on a page whose server had moved to another install, first and last seen, and one redacted sample (name, message, stack, Next's digest, the server's build the page last saw, and the viewport); and `reading`, Q5's browser reading of that install: people's page and app breaks, people's page views in its window, the target and whether it stands past it. The install defaults to the running one; `standing` lists every install past the target now. Samples can show what a page was rendering, so quote them nowhere outside afk.",
      {
        install: z.string().regex(/^[0-9a-f]{7,40}$|^unknown$/).optional().describe("An install as afk names it (its commit, as the board's version shows it); the running one by default"),
      },
      async (args) => {
        const { browserErrorCounts, browserErrorGroups } = await import("../store/bound/browser-errors");
const { openBrowserFlags } = await import("../store/bound/browser-flags");
        const { runningVersion } = await import("../route-timings");
        const install = args.install ?? runningVersion();
        const [counts, groups, standing] = await Promise.all([browserErrorCounts(install), browserErrorGroups({ build: install }), openBrowserFlags()]);
        const mine = standing.find((f) => f.version === install) ?? null;
        return JSON.stringify({
          install,
          counts,
          groups: groups.slice(0, BROWSER_TOP_GROUPS),
          moreGroups: Math.max(0, groups.length - BROWSER_TOP_GROUPS),
          reading: mine,
          standing: standing.map(({ version, breaks, views, target, since, wokenRole, wokenAt }) => ({ version, breaks, views, target, since, toldRole: wokenRole, toldAt: wokenAt })),
        });
      },
    ),
  ];
}

/**
 * The landing-speed read (AFK-2478), for whom the reading tells and the pass
 * that judges what change costs: a product's tech lead, its ops manager and
 * its codebase pass. Its own product only, through `line-speed`, so no
 * session is given the lander's tables (`history-grants.sql`).
 */
export function readLandingSpeedTools(productId: string): HarnessTool[] {
  return [
    defTool(
      "read_landing_speed",
      "Read your own product's landing speed, as the landing-speed reading works it out, over each window: per repo, the landings that landed, land to landed (from `land` to the push to main) and the lander's queue, each as the median and the 9-in-10 figure in ms, and `changed`: the files those landings changed, as their confirming `land` calls listed them, split into test files (a file listed in the latest test report of one of the repo's checks) and every other file, each summed and per landing, with `testShare`, test files over every file changed, where a rise means tests tied to the code's internals (null where no check report was read, so no list of test files exists); per repo and check, the runs, those that passed, those lost to the line (ended in error, interrupted or timed out, failed on a test timeout or a killed worker, or ended killed at the check's own memory limit, first time or second), `interrupted`: of those lost, the runs afk lost itself (by restarting under them, as a cell's agent restarted, as an eviction, a preemption, a lost node or a removed pod ended them, or in the lander's own secrets scan), which are afk's and never judged against the product, so a `lost` flag's share is (lost − interrupted) of (runs − interrupted), `killed`: of those lost, the product's own runs killed at the check's own memory limit, the `memory:` its .afk/checks.yaml declares, which a `lost` tell counts and names, with `killedLimit`, the limit the newest kill named (null where none did), the median passing run in ms, both over its landing runs as they ran, the test files the latest passing whole run counted, `tests`: the median count of tests the passing whole runs ran as their reports record, the median of those same runs in ms and `msPerTest`, one over the other, which is wall time and falls whenever the check gains workers or shards, so a fall in it alone is capacity, never a pyramid, and `summed`, the cost a test: the median over passing whole runs whose report timed their files, a landing's shards summed as one run, of the files' times summed over the run's tests, in ms, with how many runs and `timed`, `whole` or `span` as `fileTimes` says, read from the newest timed run's kind alone, which capacity doesn't move, so a suite whose summed figure holds or falls as it grows across windows is a pyramid (null where no run timed its files; `tests` null where no report counted them), `kinds`: its runs by kind, `selected` (a landing's runs that printed `[afk] selected: N of M test files`, so ran only what their change reaches) and `whole` (every other landing run), and its runs with no landing, `release` (a release gate's whole runs) and `listed` (runs handed a changed-paths list), each with its runs, those that passed and the median passing run in ms (null where it had none), `fileTimes`: how its files are timed, `whole` (the file's whole run, its beforeAll and afterAll included, from a report that marks it so, as afk's scripts/vitest-json-report.mts writes vitest's) or `span` (the report's own span, which in vitest's own json report runs from a file's first test to its last, so a file's hooks are left out), the kind of the window's newest timed run, whose runs alone the window's file figures read (null where no run was timed), `goneFiles`: how many files the window timed that its newest passing run, every shard of it, didn't, as a file split or deleted, left out of every file list (null where no run was timed), `untimed`: how much of the tests' time no file accounts for, the median over passing whole runs that printed vitest's time breakdown and had their files timed of the breakdown's `tests` less the files' times summed, in ms and as a share of `tests`, with how many runs (a landing's shards summed as one run; near 0 where files are timed whole; null where no run printed one, as on any other runner), `slowestTenth`: the share of the summed median time of all files that the slowest tenth take, with how many files and how many make the tenth (null where no file was timed), `slowestFiles`: the ten slowest test files by median time over the window's passing whole runs (a landing's that never printed the selected line, and a release gate's; every file figure reads these alone), each with that median in ms and how many runs timed it, read from the test report the check declares (null where those runs timed no file: the check declares no `report:` in .afk/checks.yaml, or the lander couldn't read it; a vitest or Jest file's time leaves out its import), and `risingFiles`: the files with 10 timed runs in both this window and the next one listed whose median rose by more than a fifth, from a second up, the largest rise in ms first, each with `thanMs`, its median in the next window (null where either window timed none, or none follows; empty where the two windows' `fileTimes` differ), `loading`: the share of its workers' time spent loading modules, the median over its passing runs that printed the time breakdown vitest prints (`import` over every part, a landing's shards summed as one run), with how many runs (null where none printed one, as on any other runner), `cells`: the cells its runs ran in, each by `cell`, its name, with how many runs, the most first (`cell` null for runs in no cell, as a Mac's, or recorded before runs kept their cell; a landing's shards one run), `steps`: over its passing runs, each pod a run, `pod`, the median ms from the pod's creation to the start of the first container (scheduling and image pulls), and `containers`, each container's median ms by `name`, the pod's usual order first (`tree`, `keep-fetch`, `setup`, and `check`, the command), each with how many runs carried it (null where no passing run recorded the pod's steps, as outside a cell or from an older cell agent), and `pressure`: over the same runs, those under the cluster's default runtime alone, where the kernel's pressure is the node's and the cgroup sees what throttles it, `nodeCpu` and `cgroupCpu`, the median share of the command's time some task stalled for CPU on the node and in the check's own cgroup, `throttled`, the median of the cgroup's throttled time as a share of the command's time, summed over every CPU so it can pass 1, and `besideChecks` and `besideSessions`, the median count of the client's other check pods and session pods on its node at the command's start, each with how many runs carried it (each null where none did; a starved node shows in `nodeCpu`, a pod held at its own limits in `throttled`), and, for a check named in `files`, in the first window alone, `allFiles`: every file it timed with its median in ms, slowest first, up to 3,000, with how many were left out (null where it timed none), what a codebase pass weighs suite reach by; per repo, `files`: the landings that ended in a conflict and the files most often in them, each with how many of those landings conflicted on it, and the overlap pairs (two of the product's branches in flight whose changes to a file in common meet, by a trial merge or within 3 lines, counted once however many landings recorded them; branches sharing files only far apart aren't counted) and the files they most often shared, each with how many pairs shared it and how many of those shared nothing else, ten files to a list with a count of those left out; and `places`: the minutes per landing in each place the product's checks ran (`mac` for the Mac service, `colima` for Colima's docker on a Mac's afk before AFK-2282, `cell` for the cell serving the product's client on a hub), every run that ran counted whatever its outcome, over the product's landings whose checks ran in the window, the most first, each place's checks ranked by their minutes per landing with their share of the place and `beforeCommand`: the median time in ms before the check's command started there, from the creation of its pod to the command (its scheduling, image pulls, tree and setup), over the runs that recorded one, with how many (null where none did, as outside a cell or from an older cell agent: unknown, never zero), and `dominant`, the check taking more than half of the place over 10 landings or more (null where none does); runs recorded before places were, and the lander's own findings, count in no place. A window that ended before landings were recorded reads `recorded: false`. Beside them, the product's open landing-speed flags, each with a measure (`landing`, `check`, `lost`, `memory`, or `place` on afk's own, whose `now` is afk's checks risen a fifth against the 7 days before and `than` those judged), a basis (the 7 days before or four weeks earlier, against which a landing or a check's time is judged only where this week's median is a minute or more and more than a fifth above, and a check, or a repo's landings and queue, only where both windows' runs ran in the same cells, so a move between cells raises no flag against the weeks before it; a target set in the Quality register, which judges any median; or, on `memory`, `limit`: a check's highest memory peak over its passing runs in the last 7 days, or setup's under check `setup`, leaves less than a fifth of itself as room under the limit its newest read run ran under, a pod member's being the pod's), the last 7 days' figure (`now`) beside the figure it is compared with (`than`), in ms, as a share of runs, or on `memory` in GiB (the peak and the limit), since when, and who was told and when (`toldAt`, the latest message: afk tells again once a day while a flag's last 24 hours are still past), and, on a check's time, the tech lead's `decision` from decide_landing_flag where one is recorded: each file's action with its todo or reason, `backBy`, the day the tech lead said the figure would be back within, `backByPassed`, and when it decided; and `placeSlowed`, whether the lander's place slowed in the last 7 days, so the fix is afk's rather than this product's: every product judged for check time against the 7 days before, two or more, slowed with more than half of its judged checks more than a fifth above, so one check's own rise is that check's flag alone, and a place slowdown that raises half or fewer of a product's checks is told only by each check's own flag. It never lists another product or includes a check's output. The windows default to the reading's own: the trailing 7 days, 8 to 14 days ago, and 22 to 28 days ago.",
      {
        windows: z
          .array(
            z.object({
              from: instant.describe("The window's start, an instant"),
              to: instant.describe("The window's end, an instant"),
            }),
          )
          .min(1)
          .max(12)
          .optional()
          .describe("Up to 12 windows, each [from, to); a landing or check run counts in the window it ended in"),
        files: z
          .array(z.string().min(1).max(200))
          .max(20)
          .optional()
          .describe("Checks, by name, whose every timed file to list as `allFiles` in the first window (AFK-3337)"),
      },
      async (args) => {
        const { readLandingSpeed, windowsAt } = await import("../landing-speed");
        const { openLandingFlagsOf } = await import("../store/bound/landing-flags");
const { landingRepoWindows, landingFileWindows, checkRunWindows, apartRunWindows, testFileWindows, changedFileWindows, placeWindows } = await import("../store/bound/line-speed");
        for (const w of args.windows ?? []) if (Date.parse(w.from) >= Date.parse(w.to)) throw new Error(`window ${w.from} to ${w.to} ends before it starts`);
        const windows = args.windows ?? windowsAt(new Date());
        return JSON.stringify(await readLandingSpeed({ landingRepoWindows, landingFileWindows, checkRunWindows, apartRunWindows, testFileWindows, changedFileWindows, placeWindows, openLandingFlagsOf }, productId, windows, new Date(), args.files ?? []));
      },
    ),
  ];
}

export function readA11yTools(): HarnessTool[] {
  return [
    defTool(
      "read_accessibility_check",
      "Read what the accessibility check made of afk's pages after an install (Q8 of the Quality register; on a hub, read in a seeded copy of the installed commit): the install, when the check read it, the outcome (`read`, `reading` while places are `left` for later legs, or why it couldn't), and each rule a page broke at a width (axe-core's WCAG 2.2 AA rules, `target-44` for a control under 44pt below lg, `overflow-320` at 1024, 768 and 320 for a page wider than the window, a control's words past its sides, a control cut off by a box that hides overflow, or a page's column scrolling sideways) with how many elements and a few of them, and `unsettled`, the pages and widths it read before each request had answered once, and those it read settled but ran out of time scrolling through, each with the `rules` that left partial, target-size and color-contrast, and those it couldn't read at all, each with why it `failed`, a place read unsettled or not read naming as `waiting` the requests its page still waited on then, longest first, each its `url` and the `ms` it had waited, and `undrawn`, the places it couldn't draw, each with `why`: a page of one thing afk has none of, or a list whose link drew another page instead (the check records nothing found there); beside it the install before, which of the running one's are new since, each judged at its place by the newest earlier read that drew and read it, and `judgedBy`, each place and width a read further back than the install before judged, with its version and the rules it judged there (where no read did, a rule is new unless one left the place unsettled or cut short). Takes the install to read; by default the running one's newest.",
      {
        version: z.string().min(1).optional().describe("An install's version, e.g. tier-0765ebb9; the newest check by default"),
      },
      async (args) => {
        const { a11yCheckOf, latestA11yChecks } = await import("../store/bound/a11y-checks");
        const { judged } = await import("../a11y-check");
        const latest = await latestA11yChecks(20);
        const check = args.version ? await a11yCheckOf(args.version) : (latest[0] ?? null);
        if (!check) return JSON.stringify({ check: null, why: args.version ? `no check of ${args.version}` : "no install has been checked yet" });
        const { before, newSince, judgedBy } = judged(check, latest);
        // A read still in its legs calls nothing new until it is whole (AFK-2750).
        if (check.outcome === "reading") return JSON.stringify({ check, before, newSince: [], why: `still reading: ${check.left.length} place(s) left for the next leg` });
        return JSON.stringify({ check, before, newSince, judgedBy });
      },
    ),
  ];
}

const SCHEDULE_HINT = `Your wakes read the \`\`\`${OPS_SCHEDULE_FENCE} block in your Ops policy, and only while the policy is accepted.`;

/** A hold as read_proposals and the hold tool say it: the event as the line words it, and when it lifts by itself. */
function holdSaid(hold: ReleaseHold) {
  return { until: holdUntilWords(hold.until), why: hold.why, setAt: hold.setAt, setBy: hold.setBy, latest: holdLatest(hold), ...(hold.targets ? { targets: hold.targets } : {}) };
}

/** The names of the product's delivery targets, which its target holds are keyed by (AFK-9048). */
async function targetNames(productId: string): Promise<string[]> {
  const { listDeliveryTargets } = await import("../store/bound/deliveries");
  return (await listDeliveryTargets(productId)).map((t) => t.name);
}

/** The holds standing on each of `targets`, as read_proposals and the hold tools say them (AFK-9442, one a target since AFK-9048). */
async function targetHoldsSaid(productId: string, targets: readonly string[]) {
  const { readTargetHolds } = await import("../release-hold");
  return [...(await readTargetHolds(productId, targets)).values()].filter((r) => !r.lifted).map((r) => holdSaid(r.hold));
}

/** The product's hold on new releases while it stands, as read_proposals says it; null where none does. */
async function releaseHoldSaid(productId: string) {
  const { readReleaseHold } = await import("../release-hold");
  const reading = await readReleaseHold(productId);
  return reading && !reading.lifted ? holdSaid(reading.hold) : null;
}

/** file_ask's `key_vault`, refused since AFK-4533. */
const KEY_VAULT = z
  .object({ vault: z.string().min(1), secret: z.string().min(1) })
  .optional()
  .describe("Refused: afk reads no Key Vault (AFK-4533). Give a credential check, or at_assembly, instead");

/** file_ask's `team` (AFK-14303): the team whose process the act is for. */
const ASK_TEAM = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("The team whose process the act is for, by name, where it submits a form or ticket that team requires: the team's Inbox item then lists the ask beside its requests");

/** What file_ask says of the asks of the last 30 days on its platform (AFK-7278): the newest listed, the rest counted. */
async function samePlatformPart(onPlatform: Todo[], productId: string): Promise<Record<string, unknown>> {
  if (onPlatform.length === 0) return {};
  return {
    samePlatform: await Promise.all(onPlatform.slice(0, SAME_PLATFORM_LISTED).map((a) => samePlatformView(a, productId))),
    ...(onPlatform.length > SAME_PLATFORM_LISTED ? { samePlatformMore: onPlatform.length - SAME_PLATFORM_LISTED } : {}),
  };
}

/**
 * file_ask's first call handed back unfiled (AFK-3311, AFK-7278): where the
 * work already needs an open ask, or the platform had a No machine access
 * ask in the last 30 days, the same session's first call with this title
 * and work files nothing and says why; the same call again files. Null
 * where it files.
 */
async function handedBackOnce(f: {
  productId: string;
  sessionId: string;
  title: string;
  forIds: string[];
  holding: Todo[];
  onPlatform: Todo[];
  samePlatformSeen: Record<string, unknown>;
}): Promise<string | null> {
  if (f.holding.length === 0 && f.onPlatform.length === 0) return null;
  const key = [f.title.trim(), ...[...f.forIds].sort()].join("\u0000");
  const seen = askHandedBack.get(f.sessionId) ?? new Set<string>();
  if (seen.delete(key)) return null;
  seen.add(key);
  askHandedBack.set(f.sessionId, seen);
  return JSON.stringify({
    notFiledYet: f.title,
    ...(f.holding.length > 0 ? { openAsks: await Promise.all(f.holding.map((a) => heldBackView(a, f.forIds, f.productId, f.sessionId))) } : {}),
    ...f.samePlatformSeen,
    note: [f.holding.length > 0 ? ASK_HELD_BACK_NOTE : "Nothing was filed.", ...(f.onPlatform.length > 0 ? [SAME_PLATFORM_NOTE] : [])].join(" "),
  });
}

export function opsManagerTools(
  productId: string,
  sessionId: string,
  world: OpsWorld = platformOpsWorld,
  /** The Click ops switch as the spawn read it (AFK-10228): file_ask's words offer a click op only where it is on. */
  clickOps: ClickOpsFacts = NO_CLICK_OPS,
): HarnessTool[] {
  const now = () => world.now?.() ?? new Date();
  const requireProduct = async () => {
    const p = await getProduct(productId);
    if (!p) throw new Error(`no product ${productId}`);
    return p;
  };
  const ownWork = async (refs: string[]) =>
    await Promise.all(refs.map(async (ref) => {
      const todo = await getTodo(ref);
      if (!todo || todo.productId !== productId) throw new Error(`no todo ${ref} on this product`);
      return todo.id;
    }));
  const filedBy = { creator: "agent" as const, sessionId };
  // A click op types only what a row reaching its todos holds (AFK-11002), so nobody approves a fill that can't run.
  const assertUsesReach = async (clickOp: StoredClickOp | null, todoIds: string[]) => {
    for (const name of clickOp?.uses ?? []) {
      if (!(await credentialForClickOp(productId, name, todoIds))) throw new Error(`${noRowFor(name)} Add it on this product's or the client's Credentials card, or take it off the click op's uses`);
    }
  };
  // On an ask filed already, the ask itself and the open work it holds count, with the work being added.
  const assertAskUsesReach = async (askId: string, clickOp: StoredClickOp | null, added: string[]) => {
    if (!clickOp?.uses.length) return;
    await assertUsesReach(clickOp, [...(await clickOpTodoIds({ id: askId })), ...added]);
  };
  // A loop refusal names only the todos on its path the ops manager reaches (AFK-2320).
  const sees = async () => callerSees(await callerFor(sessionId, productId));
  // The open work an ask holds, by ref: one on a product this ops manager can't read is said, never named (AFK-4540).
  // Its own product's work it always reads, so the reach is read only where some is elsewhere.
  const heldRefs = async (neededBy: readonly ListedTodo[]) => {
    const open = neededBy.filter((w) => w.state === "open");
    return (open.every((w) => w.productId === productId) ? open : needEndsFor(open, await sees())).map((w) => w.ref);
  };
  return [
    // The ops manager's verdict on an operational change afk would make (AFK-9443).
    ...deliveryVerdictTools(productId, sessionId, "ops_manager"),
    defTool(
      "file_ask",
      `File an ask: the narrow act a wall leaves the user, as steps they follow, which some of this product's work needs before a Do can start it. ${sourcingOrder(clickOps)} ${askWallsRule(clickOps)} The ask goes on this product's list as a hold, each work todo in \`for\` comes to need it in the same write, and the ready sweep blocks that work until the ask closes done; no Do is ever started on the ask itself. It reaches the user's Inbox, and never a deck. An ask never reaches a team: afk's judge reads its steps first and refuses one that messages, emails or chats with a team or raises something with them, since what work needs from a team is a request, which file_request files; one that submits a form a team's process requires is filed, and \`team\` names that team. Refused without its working — \`wall\`, \`platform\`, \`why\` and \`tried\` — and, with wall not_invited, without a link in \`tried\` to the platform's API reference page read for this act. Where this product or another product of the same client had a not_invited ask on the same platform in the last 30 days, the first call files nothing and hands them back as \`samePlatform\`; the same call again files, and lists them too. Where a sibling product of this client already has an ask for the act, make that work wait on the open ask with wait_on_ask instead. Where the work in \`for\` already needs an open ask, wherever it is filed, the first call files nothing and hands back those asks — platform, paste slots, check, who filed each and whether it was sent back — since another session of yours may have filed this act already: use that ask, or call again with the same title and \`for\` to file a different act. A paste slot that lands where an open ask's already does — a key of the same name and card for a job in common — is a duplicate, and refused, whatever work that ask holds. ${ASK_STEPS_RULE} For example, a Stripe key: "Open [API keys in test mode](https://dashboard.stripe.com/test/apikeys) on Acme Limited's Stripe account.", "Press **Create restricted key** and name it \`afk shop test\`.", "Set **Write** on Checkout Sessions. Leave everything else at None.", and "Press **Create key**, copy it, and paste it here." with a paste slot for STRIPE_TEST_KEY, under a credential check for it.`,
      {
        title: z.string().min(1).max(200).describe('The act, as the board\'s line for it, e.g. "Make a Stripe restricted key for test mode"'),
        steps: STEPS.optional().describe("The steps, 1 to 8; left out only with settings, whose one step afk words"),
        ...WORKING,
        due: DUE,
        body: z.string().max(4000).optional().describe("Only why the work needs it — never the steps again, nor your own follow-ups"),
        for: HOLD_FOR,
        team: ASK_TEAM,
        click_op: CLICK_OP,
        settings: SETTINGS,
        key_vault: KEY_VAULT,
        credential: CREDENTIAL_CHECK,
        at_assembly: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("What you check, about once a day, to see it is done, where nothing the platform runs can"),
      },
      async (args) => {
        await requireProduct();
        const working = readWorking(args);
        await refuseClickOpWhileOff(args);
        const onSettings = args.settings ? await settingsArgs(args, productId, sessionId) : null;
        const clickOp = onSettings?.clickOp ?? (await checkedClickOp(args.click_op, productId));
        const read = readAskCheck({ key_vault: args.key_vault, credential: args.credential, at_assembly: args.at_assembly });
        if ("error" in read) throw new Error(read.error);
        if (!onSettings && !args.steps) throw new Error("file_ask needs steps, 1 to 8: only a click op on afk's own Settings (settings) goes without");
        const stepsIn = onSettings ? [{ text: onSettings.step }] : args.steps!;
        const askSteps = await steps(stepsIn, read.check, productId);
        await assertCheckWaits(read.check, askSteps, productId);
        const team = await askTeamOf(productId, args.team);
        const forIds = await ownWork(args.for);
        await assertUsesReach(clickOp, forIds);
        const holding = await asksHolding(forIds);
        const collision = await slotCollision(productId, askSteps.flatMap((s) => (s.paste ? [s.paste] : [])), holding);
        if (collision) {
          const { ask, slot } = collision;
          const where = slot.plain ? "a plain slot" : `a slot on ${slot.scope === "client" ? "the client's" : "this product's"} Credentials card for ${slot.jobs.join(", ")}`;
          throw new Error(
            `${ask.ref} ("${ask.title}") is open and already pastes ${slot.name} into ${where}: a second ask would replace its value or be refused when saved, so it is a duplicate. ` +
              `Make the work wait on ${ask.ref} (wait_on_ask, or show_ask_working's \`for\` on this product), rewrite it with show_ask_working, or close it as won't do first where it is moot`,
          );
        }
        const onPlatform = working.wall === "not_invited" ? await samePlatformAsks(productId, working.platform) : [];
        const samePlatformSeen = await samePlatformPart(onPlatform, productId);
        const handedBack = await handedBackOnce({ productId, sessionId, title: args.title, forIds, holding, onPlatform, samePlatformSeen });
        if (handedBack) return handedBack;
        // An ask never reaches a team (AFK-14303): the judge reads its steps before anything is written.
        await judgeAskOrRefuse({ sessionId, productId, title: args.title, body: args.body, steps: askSteps, team, filing: "filed", settings: onSettings !== null });
        const { hold, work } = await fileHold({
          productId,
          hold: "ask",
          title: args.title,
          body: args.body ?? "",
          action: null,
          check: read.check,
          working,
          steps: askSteps,
          due: readDue(args.due) ?? null,
          clickOp,
          filedBy,
          forTodos: forIds,
          ...askTeamParts(team),
        });
        return JSON.stringify({
          ...(await holdView(hold, work.map((t) => t.ref))),
          ...askTeamSaid(team),
          ...samePlatformSeen,
          ...(onPlatform.length > 0 && forOpsManagerAlone(askSteps) ? ADMIN_KEY_NOTE : {}),
          ...voiceOf([{ text: args.title }, { text: args.body }, ...(clickOp ? [{ text: clickOp.effect }] : []), ...stepsIn.map((s) => ({ text: s.text }))], "ask"),
        });
      },
    ),
    defTool(
      "show_ask_working",
      `Set the working on an open ask of this product — which of the four walls stopped the act, on which platform, why, and what you found by routes 1–3 of the sourcing order — where the ask predates file_ask requiring it, or the facts have moved. ${askWallsRule(clickOps)} \`steps\` replaces the steps, or the one action of an ask filed before steps (read_asks marks each such ask \`stepsOwed\`), once afk's judge has read them as it reads file_ask's; a paste slot needs the ask's check to be that credential, which \`credential\` sets, and steps with fields clear the ask's check, since such an ask closes on Done alone. Restate the working beside them, which read_asks shows. ${ASK_STEPS_RULE} \`for\` adds work that needs this ask, as file_ask's would; wait_on_ask does the same for an ask on a sibling product. Where there is no wall, hand the ask back with hand_back_ask instead. ${SENT_BACK_RULE} ask is the ask's ref.`,
      {
        ask: z.string().min(1).describe("The ask's ref"),
        ...WORKING,
        steps: STEPS.optional(),
        due: DUE,
        credential: CREDENTIAL_CHECK,
        for: HOLD_FOR.optional(),
        click_op: CLICK_OP,
        settings: SETTINGS,
      },
      async (args) => {
        const ask = await getTodo(args.ask);
        if (!ask || ask.productId !== productId) throw new Error(`no todo ${args.ask} on this product`);
        if (ask.hold !== "ask" || ask.state !== "open") throw new Error(`${ask.ref} is not an open ask`);
        const working = readWorking(args, "show_ask_working");
        await refuseClickOpWhileOff(args);
        const onSettings = args.settings ? await settingsArgs(args, productId, sessionId) : null;
        const clickOp = onSettings?.clickOp ?? (await checkedClickOp(args.click_op, productId));
        let check = ask.holdCheck;
        if (args.credential) {
          const read = readAskCheck({ credential: args.credential });
          if ("error" in read) throw new Error(read.error);
          check = read.check;
        } else if (args.steps?.some((s) => s.fields?.length)) {
          // An ask whose steps take answers closes on Done alone, so it takes no check (decision 10, AFK-10867).
          check = null;
        }
        const rewritten = onSettings ? await steps([{ text: onSettings.step }], check, productId) : args.steps ? await steps(args.steps, check, productId) : null;
        if (rewritten || check !== ask.holdCheck) await assertCheckWaits(check, rewritten ?? askStepsOf(ask), productId);
        const due = readDue(args.due);
        // A sent-back ask is raised again only by a rewrite (AFK-864): the
        // same steps and working would put the same failure back in front
        // of the user.
        const sentBack = isSentBack(ask);
        if (sentBack && !rewritten && (!clickOp || sameClickOp(ask.clickOp, clickOp)) && check === ask.holdCheck && sameWorking(ask.askWorking, working)) {
          throw new Error(`the user sent ${ask.ref} back — rewrite the steps or the working before raising it again, never unchanged`);
        }
        const added = args.for ? await ownWork(args.for) : [];
        await assertAskUsesReach(ask.id, clickOp, added);
        // New steps go to the judge before anything is written (AFK-14303), so a rewrite never reaches a team either.
        await judgeAskRewrite({ sessionId, productId, ask, steps: rewritten, settings: onSettings !== null });
        await setAskWorking(ask.id, working);
        if (check !== ask.holdCheck) await setAskCheck(ask.id, check);
        if (rewritten) await setAskSteps(ask.id, rewritten, due);
        else if (due !== undefined) await setAskSteps(ask.id, askStepsOf(ask), due);
        // A click op is written whole, so an approval given to what it was goes with it (AFK-10219).
        if (clickOp && !sameClickOp(ask.clickOp, clickOp)) await setClickOp(ask.id, clickOp);
        if (sentBack) await raiseAsk(ask.id);
        for (const id of added) await addNeedOnOpenAsk(bySession(sessionId), id, ask.id, await sees());
        const edges = await needsForTodos([ask.id]);
        const held = await heldRefs(edges.get(ask.id)?.neededBy ?? []);
        // Steps the ask didn't already have (AFK-6489).
        const had = (ask.askSteps ?? []).map((s) => s.text).join("\n");
        return withVoice(JSON.stringify(await holdView((await getTodo(ask.id))!, held)), (args.steps ?? []).map((s) => ({ text: s.text, before: had })), "ask");
      },
    ),
    defTool(
      "wait_on_ask",
      "Make this product's work wait on an open ask already filed — on this product, or on another product of the same client that already has an ask for the same act, so the user sees it once. Each todo in `for` comes to need the ask, and the ready sweep blocks it until the ask closes done. The ask stays on the product it was filed on: the ops manager there sets the working and check and closes it, and it shows once in the user's Inbox. ask is the ask's ref.",
      {
        ask: z.string().min(1).describe("The open ask's ref, on this product or a sibling of the same client"),
        for: HOLD_FOR,
      },
      async (args) => {
        const product = await requireProduct();
        const ask = await getTodo(args.ask);
        const owner = ask ? await getProduct(ask.productId) : null;
        if (!ask || !owner || owner.clientId !== product.clientId) {
          throw new Error(`no todo ${args.ask} on this client's products`);
        }
        if (ask.hold !== "ask" || ask.state !== "open") throw new Error(`${ask.ref} is not an open ask`);
        // Each edge is written only while the ask is still open (AFK-654):
        // one closed or handed back since the check above holds nothing.
        for (const id of await ownWork(args.for)) await addNeedOnOpenAsk(bySession(sessionId), id, ask.id, await sees());
        const edges = await needsForTodos([ask.id]);
        const held = await heldRefs(edges.get(ask.id)?.neededBy ?? []);
        return JSON.stringify({ ...await holdView(ask, held), product: owner.name });
      },
    ),
    defTool(
      "hand_back_ask",
      "Hand an open ask of this product back as work, where your own re-check finds no wall — a key you can mint, a machine identity a token you hold can make, an act the Ops policy can license. It does what the user's \"Send as work…\" on an ask does: the hold comes off, the todo stays where it is so the work still needs it, it joins the order on that product where the work is in the order or on Activity, and a dated line on the body records that you handed it back and why. Then clear the way as you would for any work: mint the key, or file the amendment. It can never be an ask again. ask is the ask's ref; reason is what you found.",
      {
        ask: z.string().min(1).describe("The ask's ref"),
        reason: z.string().min(1).max(1000).describe("Why an agent can do it: the route that works"),
      },
      async (args) => {
        // No person waits on this, so it waits for the place too.
        const { todo, rest } = await handBack(args.ask, "ops_manager", args.reason, { productId });
        const { readied, refused } = await rest();
        return JSON.stringify({ ref: todo.ref, handedBack: true, readied, ...(refused ? { notPlaced: refused } : {}) });
      },
    ),
    defTool(
      "file_trust",
      `File a trust todo: the one Ops policy amendment some of this product's work needs before a Do can start it — an act, a read or a secret write the accepted policy does not give. It goes on this product's list as a hold, each work todo in \`for\` comes to need it in the same write, and the ready sweep blocks that work until it closes done; no Do is ever started on it. It closes once the amendment is accepted — close it then, and never park it behind the work it unblocks. ${AMENDMENT_ROUTE} In the body, say what the amendment lets sessions do, scoped exactly, and why the work needs it.`,
      {
        title: z.string().min(1).max(200).describe(trustTitleDescription("ops_manager", "Ops policy")),
        body: z.string().min(1).max(8000).describe("What the amendment lets sessions do, and why the work needs it"),
        for: HOLD_FOR.optional().describe(`${HOLD_FOR.description}. Required unless narrowing is true, since a narrowing written as a notice holds nothing`),
        ...AMENDMENT,
        old_string: AMENDMENT.old_string.optional(),
        new_string: AMENDMENT.new_string.optional(),
        ...FILE_TRUST_TEXT,
        ...SET_NAMES,
      },
      fileTrustRun({ productId, sessionId, requireProduct, ownWork }),
    ),
    defTool(
      "draft_amendment",
      `Redraft the Ops policy amendment on a trust todo of this product — after the user declined it or asked for a change, or the policy moved under it so Accept wrote nothing. It replaces the earlier amendment. ${AMENDMENT_ROUTE} Say in the trust todo's body (edit_todo) what changed and why. trust is the trust todo's ref. With only with, decision or tool, and no text, it names the set, the decision or the tool again and leaves the waiting amendment's text as it is: how the first of a set names the others once they are filed.`,
      {
        trust: z.string().min(1).describe("The trust todo's ref"),
        ...AMENDMENT,
        old_string: AMENDMENT.old_string.optional(),
        new_string: AMENDMENT.new_string.optional(),
        content: FIRST_DRAFT_CONTENT,
        rewrite: rewriteSchema("Ops policy"),
        ...SET_NAMES,
      },
      // Only the set or the decision named again, its text as it is (AFK-13045), is taken first.
      renamingFirst(productId, async (args) => {
        const trust = await getTodo(args.trust);
        if (!trust || trust.productId !== productId) throw new Error(`no todo ${args.trust} on this product`);
        if (args.rewrite !== undefined) {
          const text = rewriteOnly(args);
          const set = await namedSet({ productId, trust, names: args, document: "ops_manager", shape: "rewrite" });
          await requireRewordOn({ productId, sessionId, title: trust.title, document: "ops_manager", change: { rewrite: text }, unchanged: PENDING_STAYS });
          const drafted = await draftRewriteOnTrust(productId, trust, sessionId, text, "ops_manager", set);
          return JSON.stringify({ trust: trust.ref, amendment: drafted.id, rewrites: drafted.rewrites, ...voiceOf([{ text: args.rewrite }], "amendment") });
        }
        const set = await namedSet({ productId, trust, names: args, document: "ops_manager", shape: redraftShape(args) });
        const drafted = args.content !== undefined
          ? await redraftFirstOnTrust(productId, trust, sessionId, firstDraftOnly(args), "ops_manager", set)
          : await redraftEdit(productId, sessionId, trust, { edit: amendmentEdit(editOnly(args)), set });
        return JSON.stringify({ trust: trust.ref, amendment: drafted.id, ...voiceOf([{ text: args.content ?? args.new_string, before: args.content === undefined ? args.old_string : undefined }], "amendment") });
      }),
    ),
    defTool(
      "read_asks",
      `Read this product's open holds: every ask and trust todo not yet closed, each with an ask's steps (and \`stepsOwed\` on one filed before steps, to rewrite with show_ask_working), \`sentBack\` on one the user sent back (the time, the step, their reason and any output of the command they pasted), the due date, the check, a trust todo's pending amendment (null where there is none — redraft one with draft_amendment), and the work it blocks. Close an ask checked by the ops manager with close_todo (outcome done) once you see it done, saying in the body what you saw; close_todo on an ask with a fixed check runs that check first and closes it only once it passes. ${SENT_BACK_RULE}`,
      {},
      async () => {
        const holds = await listOpenHolds(productId);
        const edges = await needsForTodos(holds.map((t) => t.id));
        return JSON.stringify({
          holds: await Promise.all(holds.map(async (t) =>
            await holdView(t, await heldRefs(edges.get(t.id)?.neededBy ?? [])),
          )),
        });
      },
    ),
    defTool(
      "read_readiness",
      "Read this product's todos waiting on your readiness check (AFK-527): each one placed in the product's order, or asked for by the product manager before placing it, and not yet checked — ref, title, acceptance criteria (from the todo or its epic, the Setup line among them), body, and the asks and trust todos it already needs. The ready sweep starts none of them until you record_readiness it. The check runs only where a product manager is on beside you: elsewhere this lists nothing and gives the reason, since placed work there starts unchecked. Read your Ops policy (read_doc) beside it: what the policy already gives is not a need. A todo you deferred (defer_readiness) is left out while the need you deferred it until is open, and listed under deferred with that need.",
      {},
      async () => JSON.stringify(await readinessView(productId)),
    ),
    defTool(
      "record_readiness",
      "Record that you have checked these todos for readiness (AFK-527): you read each one's Setup line and criteria against the accepted Ops policy, and filed with file_ask or file_trust everything it needs from outside a session — or found it needs nothing. Call it after the filing, never before, since the ready sweep may start the todo the moment it is stamped and its open needs are met. Each todo's body gets a dated line naming the holds it needs, and afk updates any deck still being assembled, so the information slide stops listing the todo as still being checked. note is one optional line on what you found, for that line. A criteria rewrite clears the stamp, and read_readiness lists the todo again. Refused where no product manager is on, since nothing checks readiness there.",
      {
        checks: z
          .array(
            z.object({
              todo: z.string().min(1).describe("The work todo's ref"),
              note: z.string().max(500).optional().describe("One line on what you found, where the holds alone don't show it"),
            }),
          )
          .min(1)
          .max(20),
      },
      async ({ checks }) => JSON.stringify({ checked: await recordReadiness(productId, checks) }),
    ),
    defTool(
      "defer_readiness",
      "Defer a todo's readiness check until one of its needs closes (AFK-1677) — for a todo whose needs you can't file yet because they depend on what that need delivers, such as a trust about a credential whose host it hasn't chosen. Until that need closes, read_readiness leaves the todo out (listing it under deferred) and you are not asked about it again; it stays unchecked, so the ready sweep never starts it. Once the need closes, done or won't do, or stops being a need, or the todo's criteria are rewritten, it is listed again and you are asked at the next tick: check it then, or re-aim it. Never defer what you can file now: a need that runs in parallel with the work's other needs is filed, not deferred. until must be one of the todo's open needs (read_todo lists them). The body gets a dated line with the need it is deferred until. record_readiness ends a deferral.",
      {
        todo: z.string().min(1).describe("The work todo's ref"),
        until: z.string().min(1).describe("The ref of one of its open needs: the todo is checked again once this closes"),
        note: z.string().max(500).optional().describe("One line on why the other needs depend on this one"),
      },
      async ({ todo, until, note }) => JSON.stringify({ deferred: await deferReadinessCheck(productId, { todo, until, note }) }),
    ),
    defTool(
      "read_release_train",
      `Read this product's release train: the candidate for prod (what stg_health reports), when its soak started and when it is soaked, whether a promotion window is open, what prod_health reports and whether prod already carries the candidate, whether a train wake already went out for it, and in \`why\` the first thing blocking it or why it is due. Where a chain step lists the journey gates, \`journeys\` shows which gate blocks it there. It also lists your recent ops wakes. ${SCHEDULE_HINT}`,
      {},
      async () => {
        const policy = await readOpsPolicy(productId, world);
        const train = await readReleaseTrain(await requireProduct(), now(), world);
        return JSON.stringify({ ...train, scheduleErrors: policy.errors, recentWakes: await recentOpsWakes(productId, 10) });
      },
    ),
    defTool(
      "read_expiries",
      `Read your expiry register: every entry filed against this product, each with an id, an expires_at (null where the date is still unknown, marked dateOwed), the lead time in force (lead_days where set, else your policy's expiry_lead), when the expiry sweep wakes you for it (wakeFrom), whether it has lapsed and whether it is due. pairedWith lists any entry on another of the client's products that lapses the same day, likely the same thing filed twice. An entry is woken once per expiry date, so writing a renewed date with set_expiry re-arms it; a date-owed entry never wakes you. An entry whose thing is gone (revoked, replaced, retired) is removed with remove_expiry. ${SCHEDULE_HINT}`,
      {},
      async () => {
        const policy = await readOpsPolicy(productId, world);
        // An unmanaged product's Working agreement has no expiry_lead: its register reads a fixed one (AFK-2659).
        const schedule = (await requireProduct()).managed === false ? UNMANAGED_EXPIRY_SCHEDULE : policy.schedule;
        const entries = await readExpiries(productId, schedule, now(), world);
        return JSON.stringify({ policy: policy.status, expiryLeadDays: schedule?.expiryLeadDays ?? null, entries });
      },
    ),
    defTool(
      "set_expiry",
      "File or update an entry in your expiry register, against this product. An entry is keyed by service and what lapses, so writing the same pair again updates it, and a field you leave out stays as it was. It is for what lapses on a date: certificates, keys, tokens, domains, TLS, program renewals, SDK deadlines and sent invitations' lapses. Leave expires_at null where the date is still owed. A quota, cap or rate limit is not an entry: it is a fact for this product's documents. Writing a new expires_at re-arms the expiry wake.",
      {
        service: z.string().min(1).max(80).describe('Who sets the date, e.g. "apple", "letsencrypt", "github"'),
        what_lapses: z
          .string()
          .min(1)
          .max(200)
          .describe('What lapses, e.g. "distribution certificate (ACME-111)"'),
        expires_at: z
          .string()
          .nullable()
          .optional()
          .describe("When it lapses, as an ISO date or date-time. Null marks the date unknown"),
        lead_days: z
          .number()
          .int()
          .min(0)
          .max(3650)
          .nullable()
          .optional()
          .describe("Days ahead of expires_at to wake you, overriding your policy's expiry_lead. Null falls back to the policy"),
      },
      async (args) => {
        let expiresAt = args.expires_at;
        if (expiresAt) {
          const t = Date.parse(expiresAt);
          if (Number.isNaN(t)) throw new Error(`"${expiresAt}" is not a date`);
          expiresAt = new Date(t).toISOString();
        }
        const row = await upsertExpiry({
          service: args.service,
          whatLapses: args.what_lapses,
          productId,
          expiresAt,
          leadDays: args.lead_days,
        });
        return JSON.stringify(row);
      },
    ),
    defTool(
      "remove_expiry",
      "Remove an entry from your expiry register for good, by its id from read_expiries, saying why, once the thing it tracks is gone: a certificate revoked, a key replaced by another entry's, an invitation withdrawn, or a quota whose fact you moved into this product's documents. It leaves read_expiries and never wakes you again, and the other ids stay the same. What comes back is the entry as it stood, with your why, so your record has both. An entry that is only renewed is not removed: write its new expires_at with set_expiry. Refused on another product's entry.",
      {
        id: z.number().int().positive().describe("The entry's id, from read_expiries"),
        why: z
          .string()
          .min(1)
          .max(500)
          .describe("Why it goes, for the record: what replaced or retired it, and the todo or ask that did"),
      },
      async ({ id, why }) => {
        const row = await getExpiry(id);
        if (!row || row.productId !== productId) throw new Error(`no entry ${id} in this product's expiry register`);
        await deleteExpiry(id);
        // The whole row and the why go back, so the session's record shows
        // what the register held and why it went (the deletion leaves none).
        return JSON.stringify({ removed: row, why });
      },
    ),
    defTool(
      "record_rehearsal",
      `Record a restore rehearsal you ran: passed only where a backup was restored into a disposable namespace and its data read back. Your rehearsal cadence counts from the last one that passed. Until one passes, the schedule stays due and wakes you daily. ${SCHEDULE_HINT}`,
      {
        outcome: z.enum(["passed", "failed"]),
        note: z.string().max(2000).describe("What was restored, from which backup, into where, and what was checked, or why it failed"),
      },
      async (args) => {
        const rehearsal = await recordRehearsal(productId, args.outcome, args.note, sessionId);
        const state = await readRehearsal(productId, await readOpsPolicy(productId, world), now(), world);
        return JSON.stringify({ rehearsal, nextOwedAt: state.owedAt });
      },
    ),
    defTool(
      "read_proposals",
      "Read what is still to be delivered for waiting work (AFK-1925). `proposals`: each target a landing changed, the commit it changed it at, when, whether its wake went out, `held` (each hold on the target that blocks the proposal for you, with `why`, `by`, `until` and `says`: a delivery or a tool's call running there, an evaluation whose card is with the user, an evaluation at its commit or later by you or a session still on it, a landing on its repo in flight, the Do that landed it, still on its todo, within 30 minutes, or the accepted Ops policy's `deliver:` line where it names other jobs and not you and no open todo waits on that commit (`why` `policy`, AFK-4854), which wakes you for it no more; empty where none), `carriedBy` (the delivery that already includes it, or null), and the open todos that commit would lift. `evaluated`: your evaluations not yet confirmed, each with the change set, `unmet` (what in the evidence blocks it now, or null where it is ready) and who is waiting on it; an empty change set is confirmed only where someone is waiting on that version. `release`, on a hub: the newest built release, whether it is prepared, and who is waiting on it that the release already prepared doesn't lift, each with the `target` its wait names: the release target's own, or another pinned at its afk commit (a cell fence, the cluster-base bundle, a Terraform root), which needs that release's Install now and then a delivery of its own target (AFK-6069); `hold`, your hold on new releases while it stands (\`until\`, \`why\`, \`setAt\`, \`setBy\` and \`latest\`, when it lifts by itself), or null; `preparedRelease` names that one (build, delivery, afk sha, its afk-deploy \`deployCommit\`, the delivery's state, whether it still \`stands\` for the waits it meets, and \`unmet\`). Where a chain has a staging step (AFK-5516): a proposal on its staging target reads \`staging: true\` and \`free\` (whether staging can take a new candidate, and why), and \`promotions\` lists each step after staging that the version the step before runs hasn't reached: \`due\` once its gates are met, \`stalled\` once they have held a day, each with \`unmet\`, and \`held\` while a hub release prepared for Install now, or being prepared, holds it for the press (every cell fence, the cluster-base bundle at the prepared commit, and the release target itself at any other commit, since evaluating it there would supersede the prepared release, AFK-8034), each with \`heldBy\` naming that release: you are woken for it once the press has gone, not before (AFK-5746). Read only: it delivers nothing and requests no review.",
      {},
      async () => {
        const product = await requireProduct();
        const [{ listDeliveryProposals, listDeliveries, getDeliveryTarget, listOpenTodosForProduct, trainBuilds }, { evidenceNow, evidenceItemsNow }, pd, { releaseTarget }] = await Promise.all([
          (async () => ({ ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/ops")), ...(await import("../store/bound/products")), ...(await import("../store/bound/release-builds")) }))(),
          import("../delivery/deliver"),
          import("../proposed-deliveries"),
          import("../release-target"),
        ]);
        const [todos, policy] = await Promise.all([listOpenTodosForProduct(productId), readOpsPolicy(productId, world)]);
        const say = (ws: { ref: string; title: string; how: string }[]) => ws.map((w) => ({ ref: w.ref, title: w.title, how: w.how }));
        const proposals = [];
        const [{ listDeliveryChains }, { listDeliveryTargets }, cand, { roundsRefused }] = await Promise.all([import("../store/bound/chains"), import("../store/bound/deliveries"), import("../delivery/candidates"), import("../delivery/staging-rounds")]);
        const [chains, targets] = await Promise.all([listDeliveryChains(productId), listDeliveryTargets(productId)]);
        for (const p of await listDeliveryProposals(productId)) {
          const target = await getDeliveryTarget(productId, p.target);
          const step = cand.stagingStepFor(chains, targets, p.target);
          const free = step ? await cand.stagingHold(product, step, roundsRefused) : null;
          proposals.push({
            ...p,
            held: await pd.proposalHolds(product, p, todos, policy),
            carriedBy: (await pd.carriedBy(product, p))?.id ?? null,
            waiting: target ? say(await pd.waitersMetBy(product, target, p.commit, todos)) : [],
            ...(free ? { staging: true, free: { free: free.free, why: free.why } } : {}),
          });
        }
        const promotions = await cand.promotions(product, (x, step) => evidenceItemsNow(x, step, world));
        const evaluated = [];
        for (const d of (await listDeliveries(productId, { limit: 100 })).filter((x) => x.state === "evaluated" && x.job === "ops_manager")) {
          const target = await getDeliveryTarget(productId, d.target);
          evaluated.push({
            deliveryId: d.id,
            target: d.target,
            version: d.version,
            changeSet: d.changeText,
            empty: d.changes.length === 0,
            unmet: await evidenceNow(product, d, world).catch((e: Error) => `couldn't read the evidence: ${e.message}`),
            waiting: target ? say(await pd.waitersMetBy(product, target, d.version, todos)) : [],
          });
        }
        const train = releaseTarget();
        let release = null;
        if (train && train.product === product.slug) {
          const builds = await trainBuilds(productId);
          const built = builds.find((b) => b.state === "built");
          if (built) {
            // Counted as the prepare wake counts (AFK-4489): a wait the prepared release meets isn't the newer build's to lift.
            const p = await pd.preparedRelease(product, builds, (x, d) => evidenceItemsNow(x, d, world));
            const preparedRelease = p && {
              buildId: p.build.id,
              deliveryId: p.delivery.id,
              sha: p.build.sha,
              deployCommit: p.build.deployCommit,
              state: p.delivery.state,
              stands: p.stands,
              unmet: p.delivery.state === "evaluated" ? await evidenceNow(product, p.delivery, world).catch((e: Error) => `couldn't read the evidence: ${e.message}`) : null,
            };
            release = { buildId: built.id, sha: built.sha, prepared: !!built.deliveryId, waiting: (await pd.remainingWaiters(product, { target: train.target, built, prepared: p }, todos)).map((w) => ({ ref: w.ref, title: w.title, how: w.how, target: w.wait.target })), preparedRelease };
          }
          release = { ...release, hold: await releaseHoldSaid(productId) };
        }
        return JSON.stringify({ proposals, evaluated, release, promotions, targetHolds: await targetHoldsSaid(productId, await targetNames(productId)) });
      },
    ),
    defTool(
      "hold_releases",
      `On a hub: hold new releases back until an event afk reads, so you are woken for no new release to prepare or stage while it stands (AFK-5884). Use it where you decide to leave builds alone until something happens, rather than writing that hold down: a todo landing on main or closing, whichever comes first (\`until: "lands"\`), a todo closing either way (\`"closes"\`), the next delivery to a target ending delivered (\`"delivered"\`; a failed, refused, declined or interrupted one leaves it standing), or a time (\`"time"\`). Every hold lifts ${RELEASE_HOLD_LONGEST_MS / 86_400_000} days after it was set at most. One hold stands at a time: setting one replaces the last, and lift_release_hold lifts it by hand. An open incident that waits on a commit a build carries goes past it. read_proposals shows it under \`release.hold\`, and the first prepare or staging wake after it lifts says so. With \`targets\`, on any product, it is a target hold instead (AFK-9442), beside the hold on new releases and never replacing it: while it stands afk evaluates and confirms none of those targets, and their promotions read held, so no Promote wake comes for them either; each target keeps one hold, with its own \`until\` and \`why\` (AFK-9048), so setting one on a target replaces that target's alone and leaves the others standing; read_proposals shows them under \`targetHolds\`, and lift_release_hold with \`targets\` lifts them. Use it where a step must wait on something no gate reads, such as afk-pg's claim growing before the next \`hub\` delivery, or a step you leave until a todo closes or another target is delivered, rather than writing that down: a mate's delivery meanwhile wakes you for none of them, and when the hold lifts, by its event or by hand, the Promote for that step wakes you once more.`,
      {
        until: z.enum(["lands", "closes", "delivered", "time"]).describe("What lifts it"),
        ref: z.string().min(1).optional().describe("The todo, for lands or closes: one of this product's, still open"),
        target: z.string().min(1).optional().describe("The delivery target, for delivered"),
        at: z.string().min(1).optional().describe("When it lifts, for time, as an ISO date-time within 7 days"),
        why: z.string().min(1).max(RELEASE_HOLD_WHY_MAX).describe(`One sentence on why, at most ${RELEASE_HOLD_WHY_MAX} characters. People read it on Releases, Deployments and the version pop-out, so name no tool.`),
        targets: z.array(z.string().min(1)).min(1).max(20).optional().describe("A target hold's delivery targets (AFK-9442): afk evaluates and confirms none of them while it stands. Absent: the hold on new releases"),
      },
      async (args) => {
        const product = await requireProduct();
        const [{ releaseTarget }, { judgeReleaseHold, putReleaseHold, readReleaseHold, putTargetHold }, { getDeliveryTarget }] = await Promise.all([import("../release-target"), import("../release-hold"), import("../store/bound/deliveries")]);
        const train = releaseTarget();
        if (!args.targets && (!train || train.product !== product.slug)) throw new Error("only the product a hub releases holds new releases: elsewhere no release train wakes you");
        for (const t of args.targets ?? []) if (!(await getDeliveryTarget(productId, t))) throw new Error(`this product has no delivery target ${t}`);
        const why = args.why.trim().replace(/\s+/g, " ");
        if (/[\r\n]/.test(args.why.trim())) throw new Error("why is one sentence, on one line");
        const setAt = new Date();
        let until: ReleaseHoldUntil;
        if (args.until === "lands" || args.until === "closes") {
          if (!args.ref) throw new Error(`until ${args.until} names the todo in ref`);
          const todo = await getTodo(args.ref);
          if (!todo || todo.productId !== productId) throw new Error(`${args.ref} isn't one of this product's todos`);
          if (todo.state !== "open") throw new Error(`${todo.ref} is closed already, so the hold would lift at once`);
          until = { kind: args.until, ref: todo.ref };
        } else if (args.until === "delivered") {
          if (!args.target) throw new Error("until delivered names the delivery target in target");
          if (!(await getDeliveryTarget(productId, args.target))) throw new Error(`this product has no delivery target ${args.target}`);
          until = { kind: "delivered", target: args.target };
        } else {
          const at = args.at ? Date.parse(args.at) : NaN;
          if (Number.isNaN(at)) throw new Error("until time names when it lifts in at, as an ISO date-time");
          if (at <= setAt.getTime()) throw new Error("that time has passed");
          if (at > setAt.getTime() + RELEASE_HOLD_LONGEST_MS) throw new Error("a hold lifts within 7 days of being set: name a time before then");
          until = { kind: "time", at: new Date(at).toISOString() };
        }
        const hold: ReleaseHold = { until, why: /[.!?]$/.test(why) ? why : `${why}.`, setAt: setAt.toISOString(), setBy: sessionId, ...(args.targets ? { targets: [...new Set(args.targets)] } : {}) };
        // Judged before it is written, so a hold that would lift at once is never set, and nothing is undone after.
        const judged = await judgeReleaseHold(productId, hold, setAt.getTime());
        if (judged.lifted) throw new Error(`the hold would lift as soon as it was set (${judged.lifted.as}), so nothing is held: read_proposals says what stands`);
        if (hold.targets) {
          const replaced = await targetHoldsSaid(productId, hold.targets);
          await putTargetHold(productId, hold);
          return JSON.stringify({ hold: holdSaid(hold), replaced });
        }
        const replaced = await readReleaseHold(productId);
        await putReleaseHold(productId, hold);
        return JSON.stringify({ hold: holdSaid(hold), replaced: replaced && !replaced.lifted ? holdSaid(replaced.hold) : null });
      },
    ),
    defTool(
      "lift_release_hold",
      "On a hub: lift your hold on new releases by hand, where what it waited for no longer matters. The next release due a prepare or staging wake then wakes you as any unwoken one does. With `targets`, lift target holds instead (AFK-9442): the ones on the targets it names, or `true` for every one standing, leaving the hold on new releases. afk acts on those targets again at its next tick, and each step a hold lifted is woken once more for its Promote, where one is due (AFK-9048). What comes back is the hold as it stood, or null where none stood; with `targets`, each hold it lifted.",
      { targets: z.union([z.boolean(), z.array(z.string().min(1)).min(1).max(20)]).optional().describe("The targets whose holds to lift, or true for every target hold, leaving the hold on new releases") },
      async ({ targets }) => {
        const { dropReleaseHold, readReleaseHold, liftTargetHolds } = await import("../release-hold");
        if (targets) return JSON.stringify({ lifted: (await liftTargetHolds(productId, targets === true ? await targetNames(productId) : targets)).map(holdSaid) });
        const was = await readReleaseHold(productId);
        await dropReleaseHold(productId);
        return JSON.stringify({ lifted: was ? holdSaid(was.hold) : null });
      },
    ),
    defTool(
      "prepare_release",
      "On a hub: prepare a built release of afk for Install now, as yours (AFK-1925, ADR 0085). It writes the installation's repo to name the release, lands that through the lander and evaluates the hub delivery from it, superseding whatever was prepared before, in the background: read_proposals and the Install now panel show where it is. Use it for a release that read_proposals shows todos waiting on, or, where the release target's chain has a staging step, for the candidate a staging wake names (AFK-5516): then deliver the staging target at the prepared \`deployCommit\` read_proposals shows, and confirm nothing on the hub, which its Promote wake moves once its gates pass. Otherwise you confirm nothing: Install now is the user's press, and it confirms exactly what you evaluated. Refused while your hold on new releases keeps the build back, as it keeps back the wakes, unless an incident takes the build past it (AFK-8275): lift_release_hold first where the prepare is meant.",
      { build_id: z.string().min(1).describe("The release build, as read_proposals names it") },
      async ({ build_id }) => {
        const [{ onHub }, { prepareRelease }] = await Promise.all([import("../hub"), import("../release-train")]);
        if (!onHub()) throw new Error("only a hub prepares a release: elsewhere there is no release train");
        await prepareRelease(build_id, { sessionId, job: "ops_manager" });
        return JSON.stringify({ preparing: build_id, next: prepareNext(await stagingBeforeRelease(productId)) });
      },
    ),
    // Delivery secrets and signing identities, made and copied server-side (AFK-645).
    ...signingIdentityTools(productId, sessionId),
    // A key's reach between todos, for the Do that asked (AFK-7275).
    ...credentialReachTools(productId, sessionId),
  ];
}

/** What `prepare_release` tells its caller to do next (AFK-8682): the staging delivery, where the release target's chain has a staging step. */
export function prepareNext(step: { staging: string; release: string } | null): string {
  if (!step) return "Install now is the user's press. Nothing more is yours on this release unless preparing fails.";
  return `Read read_proposals until \`preparedRelease\` shows this build's \`deployCommit\`, then deliver ${step.staging} at that commit as your Ops policy's \`deliver:\` line says. Confirm nothing on ${step.release}: its Promote wake moves it once ${step.staging} has run the commit and its gates pass.`;
}

/** The staging target the hub's release target's chain puts before it, with the release target, or null where it has none. */
async function stagingBeforeRelease(productId: string): Promise<{ staging: string; release: string } | null> {
  const [{ releaseTarget }, { listDeliveryChains }, { listDeliveryTargets }, { stagingBefore }] = await Promise.all([import("../release-target"), import("../store/bound/chains"), import("../store/bound/deliveries"), import("../delivery/candidates")]);
  const train = releaseTarget();
  if (!train) return null;
  const step = stagingBefore(await listDeliveryChains(productId), await listDeliveryTargets(productId), train.target);
  return step ? { staging: step.staging.name, release: train.target } : null;
}
