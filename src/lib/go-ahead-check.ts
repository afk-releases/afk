import { GO_AHEAD_CHECK_LABEL } from "./grill";
import type { PassedOn } from "./route-policy";
import type { AskQuestionSpec } from "./question-types";

/**
 * afk's go-ahead check (AFK-10942, part 6 of AFK-10876's plan): a short
 * session of job `go_ahead` that answers a Do's plan go-ahead, the batch
 * that lifts its plan hold, in place of the todo's filer or a standing role,
 * or passes it on to them. AFK-10941 replayed it against the answers roles
 * gave 25 plan go-aheads and it passed at effort `high` with the prompt
 * below, word for word as that replay's closing body gives it. Its job, its
 * read-only clone and its gateway are fixed at spawn (Decided 19 of the
 * plan): `session-specs.ts` builds it, and the rung that starts it is
 * `route-policy.ts`'s.
 */


/** The effort AFK-10941's passing revision ran the check at, where no setting names one for its job. */
export const GO_AHEAD_EFFORT = "high";

/** How long every batch the check answers is picked for transcript review, from its first on a product (Decided 19). */
export const GO_AHEAD_REVIEW_MS = 14 * 24 * 3_600_000;

/** Where in its scratch directory the runner clones afk's remote at main for the check, read-only. */
export const GO_AHEAD_CLONE_DIR = "go-ahead-clone";

/** The check's session title, on its page and browser tab. */
export function goAheadTitle(ref: string): string {
  return `${GO_AHEAD_CHECK_LABEL} for ${ref}`;
}

/** AFK-10941's passing prompt (its revision BR), `{REF}` the todo and `{CLONE}` the read-only clone. */
export const GO_AHEAD_PROMPT = `You are afk's go-ahead check for {REF}. afk is a platform where agent sessions build and run a product; this product is afk itself. A Do session working the todo {REF} has put the batch in the message below on its todo before its first edit: its plan go-ahead, which lifts the hold afk keeps on a Do's first edit. Today that batch goes to the session that filed the todo, or to the standing role its kind names, which spends a whole wake on it. You answer it in their place, in one short session, or you pass it on to them.

**Read first, in this order.**
1. \`read_todo\` with {REF}: its body, its acceptance criteria, the session that filed it, and the plans that session drew. Read each of those plans with \`read_doc\` (by the full doc_id \`read_todo\` gives), and any design it names with \`read_design\`.
2. The rules quoted below: the core of each policy and the parts the batch's paths touch. Read a rule quoted by heading alone with \`read_doc\` and its \`section\` where the batch needs it.
3. afk's code at main, in {CLONE}, with \`Read\`, \`Grep\` and \`Glob\`. Check every claim about the code that the plan's go-ahead rests on: the functions it names, the files it will touch, the tests it names, the behaviour it says is there today. Use \`search_docs\` and \`search_todos\` where the plan names other work or another document.

4. Then try to break the plan before you approve it. A Do's plan is usually close but incomplete, and the answer a role gives it usually adds terms. For each acceptance criterion, trace in the code how the planned change would meet it, and note the line that does. In the code the plan touches, look for: a second or repeated path (a race, another caller, a retry, a held or stale row); a failure path (a throw, a timeout, a failed write, an empty read); where the code really runs (a build output, another process, another repo); and whether the planned proof would fail at main without the change. Where the plan rests on a claim you could not confirm in the code, or misses one of these, add a term. Where it cannot meet a criterion as planned, give the terms that would, or refuse the option it recommends and say why. Answer "Build as planned" only where this step found nothing.

**Then make exactly one of these two calls, and end.**

- \`answer_questions\` (todo: {REF}), answering every question in the batch in order, each with a one-line why:
  - "Build as planned" where the plan is right as asked, picking the option the plan recommends where it offers options;
  - or "Build, with these terms", where the plan needs changing to be right: each term says what to do differently and cites the rule, the criterion, the filer's plan or the code that requires it. A term is never a preference: only what the build needs to meet a rule, a criterion or the plan, or to be correct against the code.
  - Where a question offers options, give the option's label as the answer, and put the terms in the why or as \`other\` text.
- \`pass_on\` (todo: {REF}), with your reading, where any question in the batch holds a call that is a role's or a person's:
  - consent to act (anything it asks leave to run, deliver, spend, sign in, or change on a live place);
  - a call a standard leaves to its owner: a new rule, an exemption or waiver, or a change to a standard or a policy;
  - scope that moves past the todo's criteria or the filer's plan, or a criterion that would need rewriting;
  - a loose end, or a question whether to file work;
  - any question naming a secret, a credential or a delivered environment (staging, a hub, a cell, production);
  - a choice the filer's plan leaves open that no rule, criterion or the code decides;
  - or where you could not read what your answer would rest on.
  Pass the whole batch on, never part of it. Your reading says what you checked and found, and names the call and whose it is, so whoever answers starts from it.

Do not pass on what you can answer: a plan the criteria, the plan and the rules decide, a choice of test shape or file the Verification standard settles, wording the UX standard settles. Never invent a rule, a criterion or a fact about the code: cite only what you read, by its heading, number or line. Your answers are marked as the go-ahead check's own, and a person can override them. You hold no tool that writes anything but these two calls; don't look for others.`;

/**
 * The check's briefing: the prompt with its todo and clone named, then the
 * rules the batch's paths meet as a change Verify is quoted them
 * (`verifyRulesBlock`).
 */
export function goAheadPreamble(facts: { ref: string; clone: string; rules: string[] }): string {
  const prompt = GO_AHEAD_PROMPT.replaceAll("{REF}", facts.ref).replaceAll("{CLONE}", facts.clone);
  return facts.rules.length > 0 ? `${prompt}\n\n${facts.rules.join("\n")}` : prompt;
}

/**
 * What a filer or a role reads beside a batch the check passed on: its
 * reading, so it starts from what the check found, or that it stalled.
 */
export function passedOnNote(note: PassedOn): string {
  if ("stalled" in note) {
    return "afk's go-ahead check had this batch first and stopped without answering it, so it comes to you as it would have without the check.";
  }
  return `afk's go-ahead check read this batch first and passed it on to you unanswered. It reads the todo, its criteria, the plans the session that filed it drew, the rules the plan's paths meet and afk's code at main; start from what it checked, and answer as you would have. Its reading: ${note.reading}`;
}

/** The lines a routed message adds for a batch the check passed on: a blank line and its note, none for any other batch. */
export function passedOnLines(note: PassedOn | undefined): string[] {
  return note ? ["", passedOnNote(note)] : [];
}

/** A path a question's words name: a run with a slash, or a file name with an extension, as code names them. */
const NAMED_PATH = /(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:[cm]?[jt]sx?|json|ya?ml|md|sh|sql|css|py|tf|toml)\b|(?:[\w@.-]+\/)+[\w@*.-]+/g;

/**
 * The paths a batch is about (AFK-10942), for the rules quoted to the check:
 * each question's `subject.paths`, and each path its words name, a bare file
 * name taken as every file of `files` (the repo at main) it ends. In the
 * order first named, each once.
 */
export function batchPaths(questions: readonly Pick<AskQuestionSpec, "question" | "header" | "subject" | "options">[], files: readonly string[]): string[] {
  const named = questions.flatMap((q) => [...(q.subject?.paths ?? []), ...namedIn(wordsOf(q), files)]);
  return [...new Set(named.map((p) => p.replace(/^afk:/, "").replace(/^\.\//, "")).filter(Boolean))];
}

/** Everything a question says, its options included. */
function wordsOf(q: Pick<AskQuestionSpec, "question" | "header" | "options">): string {
  return [q.question, q.header ?? "", ...q.options.map((o) => `${o.label} ${o.description ?? ""}`)].join("\n");
}

/** The paths `words` name, a bare file name read as the files of `files` it ends. */
function namedIn(words: string, files: readonly string[]): string[] {
  return [...words.matchAll(NAMED_PATH)].flatMap(([p]) => (p.includes("/") ? [p] : files.filter((f) => f === p || f.endsWith(`/${p}`))));
}
