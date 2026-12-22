import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { ROLE_JOBS } from "@/lib/domain/jobs";
import * as wakes from "@/lib/wakes";
import { seatBriefings, type SeatBriefing } from "@/lib/seat-briefings";
import { everySurface, ROLE_SURFACE } from "@/lib/tools/whole-catalogue";
import type { HarnessTool } from "@/lib/harness-tool";

/**
 * Everything the platform says to an agent, as one corpus with the seat that
 * hears each text (AFK-2019), for the prose guards in `agent-prose.test.ts`.
 *
 * A seat's own words are its composed briefing (`seat-briefings.ts`), the
 * skills its profile offers and the wakes it is sent (`WAKE_HEARERS`): those
 * are held to the tools that seat is served. The rest is heard by no one
 * seat — the description of every tool served anywhere, nested argument
 * descriptions included, and the literals of the files the builders write
 * from, every branch of them where the composed briefings take one — and is
 * held to what the platform serves at all.
 *
 * Test-side, as the hearers map is: `wakes.ts` keeps only words.
 */

export const ROOT = resolve(__dirname, "../..");
export const SKILLS_DIR = join(ROOT, "plugin/afk/skills");

export interface Text {
  /** The seat that hears it, as the catalogue names its surface; null where no one seat does. */
  seat: string | null;
  kind: "briefing" | "skill" | "wake" | "description" | "source" | "handler";
  path: string;
  text: string;
}

/** Every markdown file in one skill's directory, its companions beside SKILL.md included. */
export function skillFiles(skill: string): { path: string; text: string }[] {
  const dir = join(SKILLS_DIR, skill);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({ path: join(dir, f), text: readFileSync(join(dir, f), "utf8") }));
}

/** Every markdown file the platform ships to an agent, path-relative. */
export function skillDocs(): { path: string; text: string }[] {
  return readdirSync(SKILLS_DIR).flatMap(skillFiles);
}

const parsed = new Map<string, ts.SourceFile>();

/** A source file read and parsed once a run, by absolute path: `wakeDeclarations` reads one file's declarations one at a time. */
function parsedSource(path: string): ts.SourceFile {
  let source = parsed.get(path);
  if (!source) parsed.set(path, (source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true)));
  return source;
}

/**
 * The words of a source file's string and template literals, comments and
 * module specifiers and literal types left out, each with its line — what a builder can emit,
 * read without calling it. A template's substitutions read as "…", so a
 * backticked name split around one is not taken for a tool. `within` keeps
 * only the literals inside the named top-level declarations, and `without`
 * drops those inside the ones it names.
 */
export function literalProse(
  file: string,
  within?: readonly string[],
  without: readonly string[] = [],
): { path: string; text: string }[] {
  const path = join(ROOT, file);
  const source = parsedSource(path);
  const out: { path: string; text: string }[] = [];
  const at = (node: ts.Node) => join(path, `line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    // A literal type ("mid_turn" in a union) is a key the code reads, never words it emits (AFK-1795).
    if (ts.isLiteralTypeNode(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push({ path: at(node), text: node.text });
      return;
    }
    if (ts.isTemplateExpression(node)) {
      out.push({ path: at(node), text: [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…") });
      // A literal inside a substitution is a text of its own.
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of source.statements) {
    const names = declared(statement);
    if (within && !names.some((n) => n && within.includes(n))) continue;
    if (names.some((n) => n && without.includes(n))) continue;
    visit(statement);
  }
  return out;
}

function declared(statement: ts.Statement): (string | undefined)[] {
  return ts.isFunctionDeclaration(statement)
    ? [statement.name?.text]
    : ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map((d) => (ts.isIdentifier(d.name) ? d.name.text : undefined))
      : [];
}

/** Every top-level declaration a source file makes, by name. */
export function declarations(file: string): string[] {
  const source = parsedSource(join(ROOT, file));
  return source.statements.flatMap(declared).filter((n): n is string => !!n);
}

/** The texts the guardrail file keeps where the hold reads them (AFK-1635), by the declarations that write them. */
export const GUARDRAIL_TEXTS: Record<string, readonly string[]> = {
  "src/lib/guardrails/hold.ts": ["VERDICT_RULES", "judgeTask", "settledMessage", "declinedNext"],
  "src/lib/guardrails/scheduled-pass.ts": ["SCHEDULED_PASS_TASK"],
  // A delivery's verdict, worked as a held guarded file's is (AFK-9443).
  "src/lib/delivery/verdict-holds.ts": ["VERDICT_RULES", "judgeTask", "settledMessage", "declinedWords"],
};

/** The files whose declarations are wakes: `wakes.ts`, a Do's opening line apart from it, and the guardrail texts read where they stay. */
export const WAKE_FILES: Record<string, readonly string[] | null> = {
  "src/lib/wakes.ts": null,
  // `wakes.ts` re-exports it, and a re-export declares nothing the corpus reads (AFK-8853).
  "src/lib/do-first-prompt.ts": ["doFirstPrompt"],
  ...GUARDRAIL_TEXTS,
};

/** The retired tasks, finding wakes' words and roll-up rules `wakes.ts` keeps word for word only to recognise past sessions by, which no agent is sent again (AFK-1795, AFK-11294, AFK-12617). */
export const NEVER_SENT = ["RETIRED_WAKE_TASKS", "RETIRED_ROLL_UP_RULES", "RETIRED_FINDING_TASKS"];

const ROLES = ROLE_JOBS.map((job) => ROLE_SURFACE[job]);
/** The seats that file todos and answer for them: an exploration, a pass, a role (`answersAsFiler`). */
const ORIGINS = ["explore", "explore-off", "architecture-pass", "ux-pass", ...ROLES];
const LANDS = ["do", ...ORIGINS];

/**
 * Which seats hear each wake (AFK-2019): every top-level declaration in the
 * wake files whose words name a tool, by the seats its callers send it to.
 * A declaration naming a tool with no entry fails `agent-prose.test.ts`, so
 * a new wake says who hears it; one naming none needs none. Where one
 * declaration's branches speak to different seats, its entry says so.
 */
export const WAKE_HEARERS: Record<string, { seats: readonly string[]; why?: string }> = {
  // An epic's creator: an exploration, a pass, or a role's own session or stand-in (AFK-2929).
  foundWorkOfferMessage: { seats: ORIGINS },
  // A Do's lost ask_questions, told what its holder answered while it was away (`keepAway`, AFK-14810).
  keptAnswerWords: { seats: ["do"] },
  // Every finding wake's words end with it (AFK-4688): the ops manager's, the tech lead's, the UX manager's, the Security lead's and the work review's.
  ROLL_UP_RULE: { seats: ["ops", "tech", "ux", "security", "pm"] },
  ALERT_WAKE_TASK: { seats: ["ops"] },
  VULN_WAKE_TASK: { seats: ["security"] },
  ROUTE_WAKE_TASK: { seats: ["ops", "tech"] },
  STALL_WAKE_TASK: { seats: ["ops", "tech"] },
  // afk's ops manager, Q7's owner, or the tech lead where the holder is that ops manager (AFK-8391).
  HELD_WAKE_TASK: { seats: ["ops", "tech"] },
  heldWakeWords: { seats: ["ops", "tech"] },
  // The same hearers, for a scheduled pass's own spell (AFK-9568).
  HELD_PASS_TASK: { seats: ["ops", "tech"] },
  // A role's own stored holds, told to whichever role stored them (AFK-11121).
  holdDueTask: { seats: ROLES },
  holdLapsedTask: { seats: ROLES },
  withQuestionHolds: { seats: ROLES },
  // Q5's owner alone, the ops manager (AFK-2873).
  BROWSER_WAKE_TASK: { seats: ["ops"] },
  browserWords: { seats: ["ops"] },
  A11Y_WAKE_TASK: { seats: ["ux", "tech"] },
  a11yWords: { seats: ["ux", "tech"] },
  TARGETS_BREACH_WAKE_TASK: { seats: ["ops"] },
  ROLLBACK_WAKE_TASK: { seats: ["ops"] },
  PUBLISH_WAKE_TASK: { seats: ["security"] },
  TRANSCRIPT_REVIEW_WAKE_TASK: { seats: ["security"] },
  TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK: { seats: ["security"] },
  OPS_REFERENCE_WAKE_TASK: { seats: ["security"] },
  RELEASE_TRAIN_WAKE_TASK: { seats: ["ops"] },
  PROPOSE_DELIVERY_WAKE_TASK: { seats: ["ops"] },
  CONFIRM_DELIVERY_WAKE_TASK: { seats: ["ops"] },
  PREPARE_RELEASE_WAKE_TASK: { seats: ["ops"] },
  stageCandidateTask: { seats: ["ops"] },
  prepareStagingTask: { seats: ["ops"] },
  stagePreparedTask: { seats: ["ops"] },
  promoteTask: { seats: ["ops"] },
  heldPromotionTask: { seats: ["ops"] },
  stuckPromotionTask: { seats: ["ops"] },
  soakBuildUnrunOpsTask: { seats: ["ops"] },
  soakSetupUnrunOpsTask: { seats: ["ops"] },
  soakBuildAloneOpsTask: { seats: ["ops"] },
  stalledCandidateTask: { seats: ["ops"] },
  restageStoppedTask: { seats: ["ops"] },
  spentHeldTask: { seats: ["ops"] },
  stagingFreedTask: { seats: ["ops"] },
  installFailedTask: { seats: ["ops"] },
  EXPIRY_WAKE_TASK: { seats: ["ops"] },
  EXPIRY_REVIEW_WAKE_TASK: { seats: ["ops"] },
  RESTORE_REHEARSAL_WAKE_TASK: { seats: ["ops"] },
  SERVES_WAKE_TASK: { seats: ["ops"] },
  STEPS_OWED_RULE: { seats: ["ops"] },
  ASK_CHECK_WAKE_TASK: { seats: ["ops"] },
  ASK_STEPS_WAKE_TASK: { seats: ["ops"] },
  NOT_INVITED_RECHECK_WAKE_TASK: { seats: ["ops"] },
  READINESS_CHECK_WAKE_TASK: { seats: ["ops"] },
  READINESS_CHECK_CLICK_OPS_TASK: { seats: ["ops-click-ops"] },
  readinessCheckTask: { seats: ["ops", "ops-click-ops"] },
  readinessAsk: { seats: ["ops", "ops-click-ops"] },
  amendmentsAnsweredTask: { seats: ["ops"] },
  opsAnsweredLine: { seats: ["ops"] },
  opsRefusedLine: { seats: ["ops"] },
  // The kick-off's preparation and sitting are the product manager's (AFK-378, AFK-479, AFK-1955).
  PROPOSAL_CANVAS_RULE: { seats: ["pm"] },
  PROPOSAL_ROADMAP_EDIT_RULE: { seats: ["pm"] },
  proposalAnswerMessage: { seats: ["pm"] },
  proposalMessageMessage: { seats: ["pm"] },
  proposalDuty: { seats: ["pm"] },
  // What to place next (AFK-1952): the run-out sweep's wake and a Redirect.
  PLACE_NEXT_PREPARE_RULE: { seats: ["pm"] },
  placeNextTask: { seats: ["pm"] },
  placeNextRedirectMessage: { seats: ["pm"] },
  FINISH_ASSEMBLY_RULE: { seats: ["pm"] },
  READINESS_CHECK_RULE: { seats: ["pm"] },
  explorationsHandedOnTask: { seats: ["pm"] },
  assemblyCompactCommand: { seats: ["pm"] },
  REST_COMPACT_COMMAND: { seats: ["do"] },
  KICK_OFF_DECK_RULE: { seats: ["pm"] },
  KICK_OFF_PREPARED_RULE: { seats: ["pm"] },
  KICK_OFF_TASK: { seats: ["pm"] },
  HOLD_KICK_OFF_TASK: { seats: ["pm"] },
  SITTING_TASK: { seats: ["pm"] },
  SITTING_TASK_FIRST: { seats: ["pm"] },
  WITHDRAWN_PREMISE_RULE: { seats: ["pm"] },
  ROADMAP_FOLD_RULE: { seats: ["pm"] },
  MILESTONES_CLOSE_RULE: { seats: ["pm"] },
  SITTING_RULES: { seats: ["pm"] },
  SLIDE_JOURNEYS_RULE: { seats: ["pm"] },
  slideJourneysDuty: { seats: ["pm"] },
  sittingPreface: { seats: ["pm"] },
  readinessCheckedMessage: { seats: ["pm"] },
  byEyeSweepTask: { seats: ["ux"] },
  // The tech lead's sweep in a wake of its own (AFK-10940).
  landingsSweepTask: { seats: ["tech"] },
  byEyeSetUpTask: { seats: ["ux"] },
  byEyeAcceptedTask: { seats: ["ux"] },
  byEyeRedirectedTask: { seats: ["ux"] },
  // A person's Redirect of a changed journey (AFK-1862): the product manager where on, else an exploration's first message.
  journeyRedirectedTask: { seats: ["pm"] },
  // Started only where the product manager is off (AFK-10210 seats the two kinds of exploration apart).
  journeyRedirectPrompt: { seats: ["explore-off"] },
  stillRedirectedTask: { seats: ["pm"] },
  stillRedirectPrompt: { seats: ["explore-off"] },
  // A Redirect of a todo's recording or still before it lands, and its Accepts settling, reach that todo's Do (AFK-5505).
  journeyRedirectedForDo: { seats: ["do"] },
  letThroughSentBackForDo: { seats: ["do"] },
  stillRedirectedForDo: { seats: ["do"] },
  acceptsSaid: { seats: ["do"] },
  // The Do on the work that needs a linked todo, else the session that filed it (AFK-2656).
  upstreamAskedMessage: { seats: LANDS },
  // The Do on each work a request's no leaves blocked (AFK-14295).
  requestNotWantedMessage: { seats: ["do"] },
  // A proposed team settled (AFK-14771): whichever session proposed it, where it is still at work.
  teamProposalSettledMessage: { seats: ["do", "explore", ...ROLES] },
  restRevivalMessage: { seats: ["do"] },
  // Each wait met, as a Do's revival says it; a turn for room names the copy tools (AFK-5080).
  WAIT_MET_LINES: { seats: ["do"] },
  // The acts on a need closed as won't do, said in a Do's revivals and its park's refusal (AFK-4540).
  replanActs: { seats: ["do"] },
  heldWordsMessage: { seats: ["do"] },
  todoEditedMessage: { seats: ["do"] },
  // Any revived session the pick moved to another engine (AFK-11535).
  startedAfreshMessage: { seats: LANDS },
  todoEditedByMessage: { seats: ["do"] },
  verifySaid: { seats: ["do"] },
  sittingAnswersMessage: { seats: ["do"] },
  heldAnswersMessage: { seats: ["do"] },
  cellPausedMessage: { seats: ["do"] },
  // Only a Do runs Compose services in its pod (AFK-9965).
  sidecarOomMessage: { seats: ["do"] },
  verifyTask: { seats: ["verify"] },
  verifyArgumentLines: { seats: ["verify"] },
  rangeVerifyTask: { seats: ["range-verify"] },
  planVerifyTask: { seats: ["plan-verify"] },
  PLAN_VERIFY_HISTORY: { seats: ["plan-verify"] },
  planVerifySaid: { seats: ["explore", "explore-off"] },
  // The filer of a todo whose Do parked a day, whichever seat filed it.
  staleParkMessage: { seats: LANDS },
  macsGivenBackNote: { seats: LANDS, why: "any seat leasing a printer or a till, which a Verify never does" },
  askSentBackTask: { seats: ["ops"] },
  askHandedBackTask: { seats: ["ops"] },
  DELIVERY_LEAD_DRAFT_TASK: { seats: ["delivery"] },
  FIRST_STANDARD_CLAUSE: { seats: ["tech"] },
  FIRST_STANDARD_PASS_TASK: { seats: ["tech"] },
  starterSectionPart: { seats: ["tech"] },
  starterWaveTask: { seats: ["tech"] },
  codeHealthSteps: { seats: ["tech"] },
  DELIVERY_LEAD_DAILY_TASK: { seats: ["delivery"] },
  DELIVERY_LEAD_LIKELIHOOD_TASK: { seats: ["delivery"] },
  DELIVERY_LEAD_ASKED_FOR_TASK: { seats: ["delivery"] },
  deliveryLeadEventTask: { seats: ["delivery"] },
  ARCHITECT_KICKOFF: { seats: ["architect"] },
  ARCHITECT_KICKOFF_TASK: { seats: ["architect"] },
  ARCHITECT_KICKOFF_UNMANAGED_TASK: { seats: ["architect"] },
  // An unmanaged product's ops manager drafts its Working agreement when the product is added (AFK-2654).
  workingAgreementDraftTask: { seats: ["ops"] },
  architectDriftTask: { seats: ["architect"] },
  architectRedrawTask: { seats: ["architect"] },
  ARCHITECT_FORM_EDIT_TASK: { seats: ["architect"] },
  architectReleaseTask: { seats: ["architect"] },
  // Any role on the other side of a relationship is consulted (AFK-2429); the asking architect hears the answers.
  consultedRoleMessage: { seats: ["pm", "ux", "tech", "ops", "security", "delivery", "architect"] },
  consultationAnsweredTask: { seats: ["architect"] },
  architectLaneTask: { seats: ["architect"] },
  SPLIT_HOW: { seats: ["architect"] },
  architectMergeTask: { seats: ["architect"] },
  architectProposalAnswerMessage: { seats: ["architect"] },
  architectProposalMessageMessage: { seats: ["architect"] },
  driftTask: { seats: ["ops"] },
  uncheckedMergeTask: { seats: ["ops"] },
  queueMethodTask: { seats: ["ops"] },
  checkoutTask: { seats: ["ops"] },
  // The tech lead hears a failed scheduled check, the ops manager where it is off (AFK-9583).
  scheduledCheckFailedTask: { seats: ["tech", "ops"] },
  scheduledCheckNewlyFailingTask: { seats: ["tech", "ops"] },
  boardOutgrownTask: { seats: ["tech", "ops"] },
  replaySlowTask: { seats: ["tech"] },
  releaseRunsLostTask: { seats: ["tech"] },
  landingFlagLine: { seats: ["tech", "ops"] },
  toldAgainWords: { seats: ["tech", "ops"] },
  landingSpeedTask: { seats: ["tech", "ops"] },
  placeFlagPart: { seats: ["tech", "ops"] },
  landingCauseParts: { seats: ["tech", "ops"] },
  // Only the tech lead decides, and only it holds decide_landing_flag (AFK-3329).
  decidedWords: { seats: ["tech"] },
  landingDecisionPart: { seats: ["tech"] },
  LEVER_WORDS: { seats: ["tech"] },
  checkStartsPart: { seats: ["tech", "ops"] },
  // A check timed whole is pointed at read_landing_speed's steps and pressure (AFK-11427).
  checkFilesPart: { seats: ["tech", "ops"] },
  egressJudgeTask: { seats: ["security"] },
  securityAmendmentsAnsweredTask: { seats: ["security"] },
  standardAnsweredLine: { seats: ["security"] },
  standardUnwrittenLine: { seats: ["security"] },
  // AFK-13648: a notice a person undid, told to whichever role keeps the document it narrowed.
  undoneLine: { seats: ["ops", "security"] },
  // AFK-4481: said inside both amendment answers, to whichever role signs the document.
  noteRuleOnAnswer: { seats: ["ops", "security", "tech"] },
  noteRuleOnAccept: { seats: ["ops", "security", "tech"] },
  // The Delivery lead asks whoever filed the todo: an origin, or a Do that found it.
  filerAskMessage: { seats: LANDS },
  storedRewriteMessage: { seats: LANDS, why: "its wait_for line is said to a Do only (`isDo`)" },
  VERDICT_RULES: { seats: ["security"] },
  judgeTask: { seats: ["security"] },
  settledMessage: { seats: ["do"] },
  declinedNext: { seats: ["do"] },
  // A role woken on the pass schedule runs its pass (AFK-1906).
  SCHEDULED_PASS_TASK: { seats: ["tech", "ux"], why: "the tech lead records a codebase pass and the UX manager a UX pass" },
};

/** Each wake declaration's texts: an exported value as the agent receives it, and every literal inside it. */
export function wakeDeclarations(): { name: string; file: string; texts: { path: string; text: string }[] }[] {
  const out: { name: string; file: string; texts: { path: string; text: string }[] }[] = [];
  for (const [file, only] of Object.entries(WAKE_FILES)) {
    for (const name of only ?? declarations(file)) {
      if (NEVER_SENT.includes(name)) continue;
      const texts = literalProse(file, [name]);
      const value = file === "src/lib/wakes.ts" ? (wakes as Record<string, unknown>)[name] : undefined;
      const whole =
        typeof value === "string"
          ? [value]
          : value && typeof value === "object"
            ? (Object.values(value).filter((v) => typeof v === "string") as string[])
            : [];
      for (const text of whole) texts.push({ path: join(ROOT, file, name), text });
      if (texts.length) out.push({ name, file, texts });
    }
  }
  return out;
}

/** Every description on a tool's input, however deep, as `z.toJSONSchema` hands it to the agent. */
export function argumentDescriptions(tool: HarnessTool): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "description" && typeof value === "string") out.push(value);
      else walk(value);
    }
  };
  walk(z.toJSONSchema(z.object(tool.schema as z.ZodRawShape), { unrepresentable: "any" }));
  return out;
}

/** Every tool description the platform serves, its arguments' to any depth included, once each. */
export async function toolProse(): Promise<{ path: string; text: string }[]> {
  const byText = new Map<string, HarnessTool>();
  for (const { tool } of await everySurface()) byText.set(`${tool.name}: ${tool.description}`, tool);
  return [...byText.values()].map((tool) => ({
    path: join(ROOT, "src/lib/tools", `${tool.name} (served description)`),
    text: [tool.description, ...argumentDescriptions(tool)].filter(Boolean).join("\n\n"),
  }));
}

/** The files the builders write from, whose literals are read whole: every branch, not only the one a fixture takes. */
export const SOURCE_FILES = [
  "src/lib/preambles.ts", "src/lib/walls.ts", "src/lib/context.ts", "src/lib/webfetch-refusal.ts", "src/lib/kube-refusal.ts",
  // What a tool hands back from outside `src/lib/tools/` (AFK-2577): a command card's outcome and its moves, and `close_todo`'s refusals.
  "src/lib/command-outcome.ts", "src/lib/close-live-check.ts",
  // What the line's logic hands back for ask_questions and request_command, and the edit tools' refusals, moved out of `src/lib/tools/` (AFK-8887).
  "src/lib/ask-results.ts", "src/lib/command-card.ts", "src/lib/apply-edit.ts",
  // The attachment worker's own answers and the zip's refusals, the fallback for an error the worker didn't word among them (AFK-10338, AFK-10339).
  "src/lib/wiki-attachments/worker.mts", "src/lib/wiki-attachments/zip.ts",
  // A tidy's refusals, a hop past tidy_requests' handler (AFK-14298).
  "src/lib/requests/tidy-plan.ts", "src/lib/requests/tidy-source.ts",
];

/** Words a builder's file holds beside code an agent never reads, by the declarations that hold them: a Kiro session's steering notes and the refusal Kiro's memory tool meets (AFK-6741, AFK-8675), the note on `afk-tool` (AFK-7507), and the line on a backslash typed before a quote (AFK-8105). */
export const SOURCE_DECLARATIONS: [string, string[]][] = [
  ["src/lib/kiro-tools.ts", ["KIRO_TOOL_NOTE", "kiroLeftOut", "kiroMemoryNote", "kiroMemoryRefusal", "repoInstructionsNote", "kiroBrowserNote"]],
  // What a Kiro session's browser call is answered with where the browser its runner hosts isn't up (AFK-10252).
  ["src/lib/browser-host.ts", ["browserNotRunning", "browserEnded", "browserNoAnswer"]],
  ["src/lib/afk-tool-note.ts", ["AFK_TOOL_NOTE"]],
  // The ops manager's paragraph on the `hub` deliveries past its mark (AFK-13266).
  ["src/lib/ops-hub-briefing.ts", ["opsHubClause", "LATER_TELL"]],
  // What a stored card's call hands back, and what a role reads of afk's call on its accepted Delivery item (AFK-891, AFK-12333).
  ["src/lib/stored-card.ts", ["formatCardStored", "formatCardWaiting", "STORED_AFTER", "WAITING_AFTER", "AFK_AFTER", "formatCardAnswer", "formatAfkCallAnswer"]],
  ["src/lib/afk-call-answers.ts", ["madeTelling", "putEnded"]],
  // The refusal a change Verify's pass meets where a minor note names a rule that sends a change back however small (AFK-10568).
  ["src/lib/minor-notes.ts", ["clauseNotesRefusal"]],
  // Why a Kiro session's permission answer refuses a tool it is spawned without (AFK-10256).
  ["src/lib/guardrails/approval.ts", ["acpDisallowedWhy"]],
  // The heading a Claude Code session's system prompt gives each repo's own instructions (AFK-9193).
  ["src/lib/repo-instructions.ts", ["withRepoInstructions"]],
  ["src/lib/environments/own.ts", ["ownEnvironment"]],
  // What pinned_copy answers of an installation's move or a delivery into a full copy, and its refusals (AFK-10068, AFK-13430).
  ["src/lib/environments/copy-moves.ts", ["reportOf", "NEXT", "CUT_OFF_RUNNING", "CUT_OFF", "startMove", "planRun", "RUNNERS", "refuseAsked", "refuseDelivery", "runAsked"]],
  ["src/lib/tools/voice.ts", ["BACKSLASHED", "MEANT", "backslashFix", "backslashRedo", "BACKSLASH_REWRITES", "UNSTORED", "CHECKED_AGAIN"]],
  // The shape gate's notice in wait_for's answer to a Verify ask (AFK-7110).
  ["src/lib/shape-notice.ts", ["shapeNoticeWords", "relationshipWords"]],
  // The refusals a Do's first edit (AFK-9117) and first push (AFK-9598) meet before any question is on its todo.
  ["src/lib/plan-hold.ts", ["PLAN_HOLD_REFUSAL", "PLAN_HOLD_PUSH_REFUSAL"]],
  // The sentence a title-writing tool leads its answer with where a row cuts the title (AFK-9452).
  ["src/lib/title-cut.ts", ["retitleOnPlan", "retitleOnExplorations"]],
  // The refusal wait_for's verify gives on document lines that run ahead of the hub (AFK-10308).
  ["src/lib/doc-hub-ahead.ts", ["docHubAheadRefusal"]],
  // The refusal every reader of a repo's main gives where its HEAD on afk's remote names no branch (AFK-2617).
  ["src/lib/main-ref.ts", ["MAIN_UNREAD"]],
  // An install wait's refusal and its why (AFK-11130): wait_for's and update_todo's answer, the park sweep's revival, which `wakes.ts` only interpolates, and the Delivery lead's stuck item.
  ["src/lib/install-commit.ts", ["installWaitWords"]],
  // An occurrence wait's refusals, which wait_for, add_todo and update_todo answer and the park sweep revives with, and the words those tools list the five occurrences in (AFK-11802).
  ["src/lib/occurrence-wait.ts", ["targetProblem", "sourceProblem", "routeProblem", "OCCURRENCE_WAIT_HINT", "OCCURRENCE_WAIT_CLAUSE"]],
  // The words a Kiro session reads in place of a PDF kiro-cli drops, and afk-tool's line for a file it wrote (AFK-10001).
  ["src/lib/kiro-answers.ts", ["droppedBlobWords"]],
  ["runner/afk-tool.mjs", ["printed", "NO_BROWSER"]],
  // The prompt that wakes a Kiro session once a background job it started has exited (AFK-10255).
  ["src/lib/kiro-jobs.ts", ["endedPrompt"]],
  // What every session of a client reads: its code through the gateway (AFK-9815), its wikis through afk's tools (AFK-9816, AFK-10094).
  ["src/lib/code-read-words.ts", ["codeReadLines"]],
  ["src/lib/connections/wiki-sources.ts", ["wikiSourcesLine"]],
  // What read_wiki_attachment answers from outside `src/lib/tools/` (AFK-10338, AFK-10339): the worker's refusals and fallback, its caps and slots, the page cap's line, and the download's and the ids' refusals.
  ["src/lib/wiki-attachments/limits.ts", ["sizeWords", "pageCapWords"]],
  ["src/lib/wiki-attachments/read.ts", ["parseCapWords", "SLOTS_BUSY", "readAttachmentText", "inSlot"]],
  ["src/lib/wiki-attachments/text.ts", ["typeWords", "xmlOf", "modelOf", "drawioText", "docxText", "xlsxText"]],
  ["src/lib/wiki-attachments/pdf.ts", ["pdfText"]],
  ["src/lib/connections/atlassian.ts", ["atlDownload"]],
  ["src/lib/connections/confluence.ts", ["checkFilters", "wikiRead"]],
  // What read_code_health answers from a second hop outside `src/lib/tools/`, or through its injected reader, which `handlerProse` doesn't follow (AFK-10460): the finding's lines, and the reading's failures.
  ["src/lib/code-health/findings.ts", ["functionLine", "fileLine", "duplicateLine", "unreadLine", "NOTHING_FOUND", "figureWords", "named"]],
  ["src/lib/code-health/reading.ts", ["READING_EXITS", "readingStopped", "readCodeHealth"]],
  ["src/lib/code-health/repo.ts", ["codeHealthOf"]],
  // What a Verify's brief carries of the code-health reading, built outside `wakes.ts`, which only interpolates it (AFK-10365): a recorded run's words, and the notice an ask opens a round with; and the refusal an ask meets before its round (AFK-10366).
  ["src/lib/code-health/record.ts", ["endedWords", "recordedWords", "readingOutcome", "unexplainedRefusal"]],
  ["src/lib/verify-findings.ts", ["healthWords", "askedHealth", "askedEvalCases"]],
  ["src/lib/verify.ts", ["healthBefore", "casesBefore", "casesAnswer"]],
  // The eval-cases gate's refusal before a round, and the brief's words of its record (AFK-12226).
  ["src/lib/eval-cases.ts", ["evalCasesRefusal", "evalCasesWords", "NO_CASE_CHANGED"]],
  ["src/lib/eval-cases-run.ts", ["unreadWords"]],
  // What await_sign_in answers a click op driver whose browser isn't up yet, from a hop outside `src/lib/tools/` (AFK-12824).
  ["src/lib/click-op-words.ts", ["noBrowserYet"]],
];

export const TOOLS_DIR = "src/lib/tools";

/**
 * The words tool handlers hand back (AFK-2577): a refusal, a `next` hint,
 * the line a call answers with, which an agent reads straight after a call
 * as it reads a description before it. Each `defTool` call's handler under
 * `src/lib/tools/` is read as `literalProse` reads a builder, every branch,
 * and with it each function and top-level constant of the same file the
 * handler names, followed through the names those use, so a refusal written
 * by a helper beside the handler, or held in a constant, is read too. A name
 * imported from another module is followed into that module the same way,
 * and its words are read where it writes them: any module under
 * `src/lib/tools/` (AFK-8186), and one hop outside it, into the module under
 * `src/` a tools module imports from and the names that module declares, but
 * no further (AFK-10460). It follows a named, default or namespace import, a
 * re-export, `export *`, and a module imported where it runs, as
 * `(await import("…")).name`, `const { name } = await import("…")` or
 * `const m = await import("…")` then `m.name`; a log line's words are left
 * out. A method called on an object or a parameter is not followed, nor a
 * second hop outside `src/lib/tools/`: `SOURCE_FILES` and
 * `SOURCE_DECLARATIONS` read those. A handler passed by name is read where
 * it is declared. `text` stands in for the file's own, for a test's fixture,
 * and `others` for the modules it imports, by path. `parsed` keeps each
 * module read from disk, so a run that passes every call one map, as
 * `corpus` does, parses a module once, whichever handler reaches it first.
 */
export function handlerProse(
  file: string,
  text = readFileSync(join(ROOT, file), "utf8"),
  others: Record<string, string> = {},
  parsed: ParsedModules = new Map(),
): { path: string; text: string }[] {
  const own = new Map<string, ToolModule>();
  const module = (rel: string): ToolModule | undefined => {
    if (rel === file || rel in others) {
      if (!own.has(rel)) own.set(rel, toolModule(rel, rel === file ? text : others[rel], others));
      return own.get(rel);
    }
    if (!parsed.has(rel)) parsed.set(rel, existsSync(join(ROOT, rel)) ? toolModule(rel, readFileSync(join(ROOT, rel), "utf8")) : undefined);
    return parsed.get(rel);
  };
  const out: { path: string; text: string }[] = [];
  const read = new Set<ts.Node>();
  const followed = new Set<string>();
  const follow = (m: ToolModule, name: string): void => {
    const key = `${m.file}\n${name}`;
    if (followed.has(key)) return;
    followed.add(key);
    const local = m.declared.get(name);
    if (local) return visit(m, local);
    const from = m.imported.get(name);
    if (from) {
      // A module outside `src/lib/tools/` is read one hop deep: what it imports in turn is read only where the lists name it, though a name it re-exports is its own.
      if (!inTools(m.file) && !m.reexported.has(name)) return;
      const there = module(from.file);
      if (there) follow(there, from.name);
      return;
    }
    for (const star of m.stars) {
      const there = module(star);
      if (there) follow(there, name);
    }
  };
  const visit = (m: ToolModule, node: ts.Node): void => {
    if (read.has(node)) return;
    read.add(node);
    // A type is never words an answer gives, and a name in one is a type's, not a value's.
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node)) return follow(m, node.text);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push({ path: m.at(node), text: node.text });
      return;
    }
    if (ts.isTemplateExpression(node)) {
      out.push({ path: m.at(node), text: [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…") });
      for (const span of node.templateSpans) visit(m, span.expression);
      return;
    }
    // A log line goes to the hub's log, never into an answer.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && LOGGERS.has(node.expression.expression.text)) return;
    // `ns.name`, where `ns` is a namespace import or a module awaited whole, and `(await import("…")).name`.
    if (ts.isPropertyAccessExpression(node)) {
      const whole = !inTools(m.file) ? undefined : ts.isIdentifier(node.expression) ? m.namespaces.get(node.expression.text) : importedWhole(m.file, node.expression, others);
      const there = whole && module(whole);
      if (there) return follow(there, node.name.text);
    }
    ts.forEachChild(node, (child) => visit(m, child));
  };
  const handlers = module(file)!;
  for (const handler of handlers.handlers) visit(handlers, handler);
  return out;
}

const LOGGERS = new Set(["log", "console"]);
const inTools = (file: string) => (file + "/").startsWith(TOOLS_DIR + "/");

/** The modules read from disk in a run, by path: undefined where none is there. */
type ParsedModules = Map<string, ToolModule | undefined>;

interface ToolModule {
  file: string;
  /** Each function the file declares, at any depth, and each top-level constant, by name, `default` for its default export: what a name in a handler is followed to. */
  declared: Map<string, ts.Node>;
  /** Each name imported from another module under `src/`, by the file and the name it is exported under. */
  imported: Map<string, { file: string; name: string }>;
  /** Each namespace import, and each module awaited whole into a name, by that name. */
  namespaces: Map<string, string>;
  /** Each name it re-exports from another module, which is followed out of any module, as its own declaration is. */
  reexported: Set<string>;
  /** The modules it re-exports whole (`export *`), followed out of any module too. */
  stars: string[];
  /** Each `defTool` call's handler. */
  handlers: ts.Node[];
  at: (node: ts.Node) => string;
}

function toolModule(file: string, text: string, others: Record<string, string> = {}): ToolModule {
  const path = join(ROOT, file);
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const declared = new Map<string, ts.Node>();
  const imported = new Map<string, { file: string; name: string }>();
  const namespaces = new Map<string, string>();
  const reexported = new Set<string>();
  const stars: string[] = [];
  const handlers: ts.Node[] = [];
  const isFunction = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n);
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && !statement.importClause?.isTypeOnly) {
      const from = srcModule(file, statement.moduleSpecifier.text, others);
      const clause = statement.importClause;
      if (from && clause) {
        if (clause.name) imported.set(clause.name.text, { file: from, name: "default" });
        const named = clause.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) if (!el.isTypeOnly) imported.set(el.name.text, { file: from, name: (el.propertyName ?? el.name).text });
        } else if (named && ts.isNamespaceImport(named)) namespaces.set(named.name.text, from);
      }
    }
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const from = srcModule(file, statement.moduleSpecifier.text, others);
      if (from && !statement.exportClause) stars.push(from);
      else if (from && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const el of statement.exportClause.elements) {
          imported.set(el.name.text, { file: from, name: (el.propertyName ?? el.name).text });
          reexported.add(el.name.text);
        }
      }
    }
    // A top-level constant's initializer is read as a function's body is: its words are what the handler naming it hands back.
    if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) declared.set(d.name.text, d.initializer);
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) declared.set("default", statement.expression);
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) declared.set("default", statement);
  }
  const walk = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) declared.set(node.name.text, node);
    else if (ts.isVariableDeclaration(node) && node.initializer) {
      const whole = importedWhole(file, node.initializer, others);
      if (whole && ts.isIdentifier(node.name)) namespaces.set(node.name.text, whole);
      else if (whole && ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const exported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : undefined;
          if (exported && ts.isIdentifier(el.name)) imported.set(el.name.text, { file: whole, name: exported });
        }
      } else if (ts.isIdentifier(node.name) && isFunction(node.initializer)) declared.set(node.name.text, node.initializer);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "defTool" && node.arguments[3]) handlers.push(node.arguments[3]);
    ts.forEachChild(node, walk);
  };
  walk(source);
  return { file, declared, imported, namespaces, reexported, stars, handlers, at: (node) => join(path, `line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`) };
}

/** The module `await import("…")` names, its parentheses aside, where it is one under `src/`. */
function importedWhole(from: string, node: ts.Expression, others: Record<string, string>): string | undefined {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  if (!ts.isAwaitExpression(node)) return undefined;
  const call = node.expression;
  if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword || !call.arguments[0] || !ts.isStringLiteral(call.arguments[0])) return undefined;
  return srcModule(from, call.arguments[0].text, others);
}

/** The path-relative file a specifier in `from` names, where it is a module under `src/`, a fixture's in `others` included; undefined for a package's. */
function srcModule(from: string, specifier: string, others: Record<string, string>): string | undefined {
  const rel = specifier.startsWith("@/")
    ? join("src", specifier.slice(2))
    : specifier.startsWith(".")
      ? join(dirname(from), specifier)
      : undefined;
  if (!rel || !rel.startsWith("src/")) return undefined;
  const stem = rel.replace(/\.(m?js|tsx?|mts)$/, "");
  const candidates = [rel, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, join(stem, "index.ts")];
  return candidates.find((c) => c in others && /\.(tsx?|mts)$/.test(c)) ?? candidates.find((c) => /\.(tsx?|mts)$/.test(c) && existsSync(join(ROOT, c))) ?? `${stem}.ts`;
}

/** Every file under `src/lib/tools/` that serves a tool, path-relative, its tests left out. */
export function toolFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [join(dir, e.name)] : [],
    );
  return walk(TOOLS_DIR).filter((f) => readFileSync(join(ROOT, f), "utf8").includes("defTool("));
}

/** The corpus: every seat's own words, then what no one seat hears. */
export async function corpus(seats?: SeatBriefing[]): Promise<Text[]> {
  seats ??= await seatBriefings();
  const out: Text[] = [];
  const declared = wakeDeclarations();
  for (const s of seats) {
    for (const b of s.briefings) out.push({ seat: s.seat, kind: "briefing", path: join(ROOT, "briefing", s.seat, b.name), text: b.text });
    for (const skill of s.skills) {
      for (const f of skillFiles(skill.replace(/^afk:/, ""))) out.push({ seat: s.seat, kind: "skill", ...f });
    }
    for (const d of declared) {
      if (!WAKE_HEARERS[d.name]?.seats.includes(s.seat)) continue;
      for (const t of d.texts) out.push({ seat: s.seat, kind: "wake", ...t });
    }
  }
  for (const t of await toolProse()) out.push({ seat: null, kind: "description", ...t });
  for (const file of SOURCE_FILES) for (const t of literalProse(file)) out.push({ seat: null, kind: "source", ...t });
  for (const [file, within] of SOURCE_DECLARATIONS) for (const t of literalProse(file, within)) out.push({ seat: null, kind: "source", ...t });
  const parsed: ParsedModules = new Map();
  for (const file of toolFiles()) for (const t of handlerProse(file, undefined, undefined, parsed)) out.push({ seat: null, kind: "handler", ...t });
  // A wake no seat hears yet is still read for its words.
  for (const d of declared) {
    if (WAKE_HEARERS[d.name]) continue;
    for (const t of d.texts) out.push({ seat: null, kind: "wake", ...t });
  }
  for (const t of skillDocs()) if (!seats.some((s) => s.skills.some((k) => t.path.startsWith(join(SKILLS_DIR, k.replace(/^afk:/, "")) + "/")))) out.push({ seat: null, kind: "skill", ...t });
  return out;
}

/** The corpus with each text once, for the guards that ask what is said rather than who hears it. */
export function once(texts: Text[]): Text[] {
  const seen = new Set<string>();
  return texts.filter((t) => {
    const key = `${t.path}\n${t.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const BACKTICKED = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)*)`/g;
const BARE = /(?<![\w./`-])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?![\w/`-])/g;

/** A name a text spells as a tool: backticked, or bare snake_case as AFK-1795's guard reads a wake. */
export function namesIn(text: string): { backticked: string[]; bare: string[] } {
  return {
    backticked: [...text.matchAll(BACKTICKED)].map((m) => m[1]),
    bare: [...text.matchAll(BARE)].map((m) => m[1]),
  };
}

/** Each name `namesIn` reads, with where it stands in the text. */
function namesAt(text: string): { name: string; at: number }[] {
  return [...text.matchAll(BACKTICKED), ...text.matchAll(BARE)].map((m) => ({ name: m[1], at: m.index! }));
}

/**
 * The tools each seat's own words name that the seat is not served (AFK-2019),
 * as `seat — path → tool`, bar what `allowed` lists. `served` is every name
 * the platform serves anywhere, which is what makes a word a tool.
 */
export function unservedNames(
  texts: Text[],
  seats: SeatBriefing[],
  served: ReadonlySet<string>,
  /** A mention of another seat's tool, by the seat, the name, the text and where in it the name stands. */
  allowed: (seat: string, tool: string, text: string, at: number) => boolean = () => false,
): string[] {
  const bySeat = new Map(seats.map((s) => [s.seat, new Set(s.tools.map((t) => t.name))]));
  const out = new Set<string>();
  for (const t of texts) {
    if (!t.seat) continue;
    for (const { name, at } of namesAt(t.text)) {
      if (!served.has(name) || bySeat.get(t.seat)!.has(name) || allowed(t.seat, name, t.text, at)) continue;
      out.add(`${t.seat} — ${t.path.slice(ROOT.length + 1)} → ${name}`);
    }
  }
  return [...out];
}
