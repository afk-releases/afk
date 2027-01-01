import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import ts from "typescript";
import { productTools } from "@/lib/harness-mcp";
import type { HarnessTool } from "@/lib/harness-tool";
import { everySurface } from "@/lib/tools/whole-catalogue";
import { clientDocsTools, docsTools } from "@/lib/tools/surfaces";
import {
  architecturePreamble,
  DOC_FOLDER_RULE,
  DOC_MARKDOWN_RULE,
  DOC_REACH_RULE,
  SPEAKER_RULE,
  CHAIN_RULE,
  THING_RULE,
  INBOX_LABEL_RULE,
  DOC_WRITING_RULE,
  EXPLORATION_NAME_RULE,
  explorePreamble,
  FILER_ANSWER_RULE,
  ORIGIN_ANSWER_RULE,
  EPIC_OFFER_RULE,
  HANDED_ON_ELSEWHERE_RULE,
  LOOSE_ENDS_RULE,
  ON_ACTIVITY_RULE,
  PLAN_RULE,
  todoBody,
  PLATFORM_MODEL,
  PRODUCT_ALTITUDE,
  PRODUCT_DOCS_RULE,
  clientDocsPreamble,
  productPreamble,
  rolePreamble,
  SCRATCH_FILES,
  todoPreamble,
} from "@/lib/preambles";
import { COMMAND_RULES, HAND_RULE } from "@/lib/walls";
import { possessiveChains } from "@/lib/possessive-chains";
import { SAY_IN_WORDS } from "@/lib/tools/voice";
import { seatBriefings, type SeatBriefing } from "@/lib/seat-briefings";
import {
  corpus,
  GUARDRAIL_TEXTS,
  handlerProse,
  literalProse,
  namesIn,
  once,
  ROOT,
  SKILLS_DIR,
  skillDocs,
  SOURCE_DECLARATIONS,
  toolProse,
  unservedNames,
  WAKE_HEARERS,
  wakeDeclarations,
  type Text,
} from "@/lib/agent-prose.corpus";

/**
 * The corpus guard: everything the platform says to an agent, held to the
 * rules a machine can check.
 *
 * `preambles.test.ts` guards the *structure* of one file — which paragraph
 * appears at which altitude, which branch is reachable. This one guards the
 * *corpus*: `preambles.ts`, every skill markdown under `plugin/afk`, and the
 * description of every tool the platform serves, together, because they are
 * one body of prose split across three packaging formats and the failure
 * modes are shared.
 *
 * The third was added by AFK-91, which found `ADD_TODO_DESC` stating the flat
 * opposite of the preamble beside it after four consecutive passes at the
 * same rule had rewritten the preambles and the skills around it. A tool
 * description is the most expensive prose here — always loaded, unscopable to
 * a mode, and it outranks a preamble by construction — and it was the only
 * part of the corpus nothing read. It was written for TODO-102,
 * whose review found each of these live at least once — a pointer spelled
 * three ways, two byte-identical paragraphs in two builders, a design gate
 * stated three times.
 *
 * Nothing here snapshots wording: a deliberate rewrite should pass. Every
 * assertion is a fact about the corpus that a human would otherwise have to
 * re-derive by reading all of it.
 */


/*
 * What each seat hears, composed once for the file (AFK-2019): its briefing,
 * its skills and its wakes, beside what no one seat hears — every served
 * description and the builders' literals. Every guard below reads it.
 */
let seats: SeatBriefing[];
let texts: Text[];
/** Every tool name the platform serves on any seat: what makes a word a tool. */
let served: Set<string>;

beforeAll(async () => {
  seats = await seatBriefings();
  texts = await corpus(seats);
  served = new Set([...(await everySurface()).map(({ tool }) => tool.name), ...seats.flatMap((s) => s.tools.map((t) => t.name))]);
}, 120_000);

function rel(path: string): string {
  return path.slice(ROOT.length + 1);
}

describe("the corpus is whole", () => {
  /* Every guard below iterates the corpus, so one that quietly stopped
     carrying a format, or a seat, would leave them all passing on nothing.
     The tool descriptions reach it through factory calls rather than a
     directory listing, so a renamed export or a surface that starts needing
     a real database empties them without failing anything else. */
  it("carries every seat, and every format", () => {
    expect(seats.map((s) => s.seat)).toEqual(
      expect.arrayContaining(["docs", "client", "explore", "explore-off", "architecture-pass", "ux-pass", "do", "verify", "plan-verify", "range-verify", "pm", "ux", "tech", "ops", "security", "delivery", "architect", "conversation", "tidying", "filing"]),
    );
    for (const s of seats) {
      expect([s.seat, texts.some((t) => t.seat === s.seat && t.kind === "briefing")]).toEqual([s.seat, true]);
      expect([s.seat, s.tools.length > 0]).toEqual([s.seat, true]);
    }
    for (const kind of ["skill", "wake", "description", "source", "handler"] as const) {
      expect([kind, texts.filter((t) => t.kind === kind).length > 5]).toEqual([kind, true]);
    }
    // The guardrail files' texts, by the declarations named, so a rename
    // there does not quietly take them out (AFK-1635).
    for (const [file, names] of Object.entries(GUARDRAIL_TEXTS)) {
      for (const name of names) expect([file, name, literalProse(file, [name]).length > 0]).toEqual([file, name, true]);
    }
    // A builder's words, which no export carries, are read too.
    expect(texts.some(({ text }) => text.includes("call catch_up_main"))).toBe(true);
    // What a tool hands back from outside src/lib/tools/: `close_todo`'s refusal, and a command card's moves (AFK-2577).
    expect(texts.some(({ text }) => text.includes("Call close_todo again with one of:"))).toBe(true);
    expect(texts.some(({ text }) => text === "Answered from a route")).toBe(true);
  });

  it("reads each seat's briefing as it is composed, ROLE_COPY and the context included", () => {
    const briefing = (seat: string) => texts.filter((t) => t.seat === seat && t.kind === "briefing").map((t) => t.text).join("\n");
    // ROLE_COPY's own words, which only a composed role briefing carries (AFK-1988's pass).
    expect(briefing("ops")).toContain("You own this product's expiry register");
    // AFK-13266: the paragraph on the `hub` deliveries past its mark reaches the guard in every form a session hears.
    expect(briefing("ops")).toContain("which no session of your role has read:");
    expect(briefing("ops")).toContain("- and 3 more before them, which read_sweep lists");
    expect(briefing("ops")).toContain("so this wake needs no read_sweep call for one");
    expect(briefing("ops")).toContain("your role kept no sweep mark on this product");
    expect(briefing("ops")).toContain("afk couldn't read which `hub` deliveries are past your role's sweep mark");
    // The lessons document, named as read before trust, asks and leaks (AFK-1968).
    expect(briefing("ops")).toContain("titled Ops lessons");
    expect(briefing("ops")).toContain("Read it before you write any file_trust, any file_ask, or any todo about a leaked secret.");
    // A command another session hands over off-turn, and what keeps one for the user (AFK-7220).
    expect(briefing("ops")).toContain("A command another session hands over in a turn the user did not start reaches you before the user's Inbox (AFK-7220)");
    expect(briefing("ops")).toContain(COMMAND_RULES);
    // The never-forward rule, at every wake rather than only on a routed command (AFK-7638).
    expect(briefing("ops")).toContain("because no route of yours reaches it or because the policy says nothing of it");
    expect(briefing("security")).toContain("triage_vulnerability records your verdict");
    // context.ts, as assembleProductContext writes it for the fixture product.
    expect(briefing("explore")).toContain("Repos: none yet");
    // walls.ts, through the Do's briefing.
    expect(briefing("do")).toContain(HAND_RULE.split("\n")[0]);
  });

  it("reads the words read_wiki_attachment answers with from outside src/lib/tools/ (AFK-10339)", () => {
    const said = texts.map(({ text }) => text);
    for (const words of [
      "… has … pages: afk read the first ….",
      "afk couldn't read …: it is locked with a password.",
      "afk stopped reading … after … s.",
      "afk is reading two other attachments; try again in a minute.",
      "afk couldn't read …: it is encrypted.",
      "afk couldn't read …: …",
      "… is not a Confluence attachment's id.",
      "… redirected … more than … times, so afk stopped following it.",
    ]) expect(said.some((text) => text.includes(words)), words).toBe(true);
  });

  /* What a handler takes from a module outside src/lib/tools/, which the
     guard follows into one hop deep (AFK-10460), and the code-health words
     the lists name beyond that hop. Each sentence below tells an agent what
     to do, so it is pinned here as it reaches the agent (rule 1.2.14). */
  it("reads the words a handler takes from outside src/lib/tools/ (AFK-10460)", () => {
    const handed = texts.filter((t) => t.kind === "handler").map(({ text }) => text);
    for (const words of [
      // read_wiki_page's refusals, in confluence-url.ts, which neither list names.
      "… is not the address of a Confluence page: read_wiki_page takes ….",
      "… is a short link whose code … doesn't decode to a page's id, so afk didn't follow it.",
      // update_repo's pull-request refusals, in pull-requests/setting.ts, its re-export from record.ts, and store/products.ts.
      "… isn't on afk's lander, so nothing would open its pull requests: put it on the lander first",
      "… holds its push for a person, so afk writes nothing on its git of record: switch auto_push on first",
      "… lands through pull requests on GitHub. Clear that first: a repo lands through pull requests or pushes a branch of its own, never both.",
      "… lands through pull requests on GitHub, and afk merges each into main there, so its push can't be held: land it straight onto main again (pull_requests off) first.",
      // wait_for's answer on a landing already ended, in landing-wait.ts.
      "Your proof was made on your branch before landing, so carry on to close",
      "so nothing new landed. Carry on as landed",
      "Rebase onto main, resolve the files named below, push to the same branch and call land again: the new ask keeps this one's place in the queue",
      "There is nothing for you to fix: call land again with the same branch as it is",
      "which say what is yours to fix: fix it, push and call land again",
      "Make wait_for({ guardrail: true }) your last call; revived with the verdict, call land again with the same branch on an approve",
      "was interrupted when afk restarted, and nothing landed. Call land again with the same branch",
    ]) expect(handed.some((text) => text.includes(words)), words).toBe(true);
    // The follow reads confluence-url.ts by itself: no list names it.
    expect(SOURCE_DECLARATIONS.some(([file]) => file.endsWith("confluence-url.ts"))).toBe(false);
    // read_code_health's words: answer.ts through the follow, and the rest through the lists.
    expect(texts.some((t) => t.kind === "handler" && t.path.includes("code-health/answer.ts"))).toBe(true);
    for (const file of ["findings.ts", "reading.ts", "repo.ts"]) expect([file, texts.some((t) => t.kind === "source" && t.path.includes(`code-health/${file}`))]).toEqual([file, true]);
  });

  /* pinned_copy's refusals of a move's step or a delivery into a full copy,
     which copy-moves.ts throws from refuseAsked, refuseDelivery and runAsked
     (AFK-13430). The list reads them by name, whatever the follow from
     land.ts reaches, so each is pinned here as a source text. */
  it("reads copy-moves.ts's refusals of a move or a delivery by name (AFK-13430)", () => {
    const said = texts.filter((t) => t.kind === "source" && t.path.includes("src/lib/environments/copy-moves.ts")).map(({ text }) => text);
    for (const words of [
      // refuseAsked
      "only an import takes a spoil",
      "a kind copy's sample joins its own cell: afk runs no rejoin on one",
      // refuseDelivery
      "only a delivery takes a commit",
      "a delivery names the commit it delivers",
      // runAsked
      "a call runs a move's step or a delivery, not both",
    ]) expect(said.some((text) => text.includes(words)), words).toBe(true);
  });

  /* An install wait's words (AFK-11130): a Do hears them as wait_for's or
     update_todo's refusal or as its revival, and the Delivery lead in a stuck
     item. Each tells the agent what to wait on instead, so each is pinned as
     the corpus reads it (rule 1.2.14). */
  it("reads an install wait's refusal and why, with what to wait on instead", () => {
    const said = texts.filter((t) => t.path.includes("src/lib/install-commit.ts")).map(({ text }) => text);
    for (const words of [
      "so no install of afk will ever carry it. An install wait names a commit on afk's main: ….",
      "wait on install … instead",
      "a wait on afk-deploy is wait_for's `delivery`, naming the target and the commit, instead",
      "wait on install of the commit `land` returned instead",
      "name the commit of afk's main an install must carry instead",
    ]) expect(said.some((text) => text.includes(words)), words).toBe(true);
  });

  it("reads each tool description as the agent receives it, nested arguments included", async () => {
    const add = (await toolProse())
      .filter(({ path }) => path.endsWith("add_todo (served description)"))
      .map(({ text }) => text);
    /* Both assembled wordings, not the bare const — which is the whole reason
       this is built from the factories rather than grepped out of the source.
       And the argument descriptions come with them: `product_id`'s is prose
       an agent reads too, and so is `wait.recheck_on`'s, a level down. */
    expect(add.some((text) => text.includes("Lands on this session's own product"))).toBe(true);
    expect(add.some((text) => text.includes("Takes the id of the product"))).toBe(true);
    expect(add.some((text) => text.includes("omit for this session's own"))).toBe(true);
    expect(add.some((text) => text.includes("the day by which someone should look at this wait again"))).toBe(true);
  });
});

/** `session-manager.ts` and the modules its launch specs and role copy (AFK-5218), its live sessions, viewers and presence (AFK-5219), and its role wakes (AFK-5220), its questions, cards, routes and reach (AFK-5221), its answers delivered and cards stored (AFK-5222), its rests, turn ends and revives (AFK-5223), its messages, tells, peer relay and filer reach (AFK-5225), and its core, ending and event writes (AFK-5226) moved to. */
const SESSION_MANAGER_FILES = [
  "src/lib/session-manager.ts", "src/lib/session-specs.ts", "src/lib/session-hooks.ts", "src/lib/role-copy.ts", "src/lib/session-spec.ts", "src/lib/session-rows.ts",
  "src/lib/live-sessions.ts", "src/lib/live-status.ts", "src/lib/live-presence.ts", "src/lib/session-viewers.ts",
  "src/lib/role-wakes.ts", "src/lib/role-sessions.ts",
  "src/lib/session-asking.ts", "src/lib/session-cards.ts", "src/lib/question-routes.ts", "src/lib/reach-run.ts",
  "src/lib/owed-answers.ts", "src/lib/held-answers.ts", "src/lib/answer-delivery.ts", "src/lib/session-stored-cards.ts",
  "src/lib/session-turn-ends.ts", "src/lib/session-revives.ts",
  "src/lib/do-claims.ts", "src/lib/session-accounts.ts", "src/lib/session-launcher.ts", "src/lib/session-starts.ts", "src/lib/session-runner.ts",
  "src/lib/session-messages.ts", "src/lib/session-tells.ts", "src/lib/peer-messages.ts", "src/lib/filer-reach.ts",
  "src/lib/live-session.ts", "src/lib/session-ending.ts", "src/lib/session-events.ts",
];

/**
 * Rest lines declared outside those files, which the role-wakes log and the
 * Inbox quote and a session reads back of another: a role's turn that said
 * nothing (AFK-9176), and one whose verdict came back with none (AFK-10855).
 */
const REST_LINES = () => literalProse("src/lib/domain/sessions.ts", ["WORDLESS_LINE", "UNJUDGED_LINE"]);

describe("one possessive to a phrase", () => {
  /* AFK-1712: what agents are briefed with carries no possessive chain
     ("its Inbox row's subject", "the cell's Zot's mirrors"), because they
     write the way they are written to, and `CHAIN_RULE` asks them not to.
     The corpus reads the builders as their literals, as the agent hears
     them, so a comment about the code is not held to it; and
     `session-manager.ts`, which writes its logs, and the launch specs and
     role copy moved out of it (AFK-5218), which brief a role on its standing
     documents, are held to it too. */
  it("chains no possessives in anything an agent is told", () => {
    const chained: string[] = [];
    expect(REST_LINES().map((t) => t.text).join(" ")).toContain("ended before it said anything");
    for (const { path, text } of [...once(texts), ...SESSION_MANAGER_FILES.flatMap((f) => literalProse(f)), ...REST_LINES()]) {
      // The rule itself quotes the chains it names, and so does the rewrite a chained write is sent back with.
      for (const { line, chain } of possessiveChains(text.split(CHAIN_RULE).join("").split(SAY_IN_WORDS).join(""))) chained.push(`${rel(path)}:${line} — ${chain}`);
    }
    expect(chained).toEqual([]);
  });

  /* The screens too (AFK-1712): every string literal and JSX text in
     `src/components` and `src/app`, which is where Laurence reads. DESIGN.md
     §8 holds new copy to the rule; this holds the copy already there. A verb
     between two possessives reads as a chain ("afk's plugin approves afk's
     own tools"): reword it, which reads better anyway. */
  /* A template's substitution reads as a word, so a name put in before a
     possessive chains as it does on screen: `${target.name}'s Zot's` is
     "X's Zot's" (AFK-5740). */
  const SUBSTITUTION = "X";

  /* `keep` sees each file's path from the repo root, and a file it turns away is never parsed. */
  function screenText(dir: string, keep: (file: string) => boolean = () => true): { path: string; text: string }[] {
    const out: { path: string; text: string }[] = [];
    const walk = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const path = join(d, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name) && !/\.(test|guard)\.tsx?$/.test(entry.name) && keep(rel(path))) {
          const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true,
            entry.name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
          const visit = (node: ts.Node) => {
            const text = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)
              ? node.text
              : ts.isTemplateExpression(node)
                ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(SUBSTITUTION)
                : null;
            if (text) out.push({ path: join(path, `line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`), text });
            ts.forEachChild(node, visit);
          };
          visit(source);
        }
      }
    };
    walk(join(ROOT, dir));
    return out;
  }

  /* What `src/lib` puts on a screen (AFK-5740): the files the UX standard's
     *Applies to* names below `src/lib`, whose words reach a screen whole,
     such as an Inbox alert's or a transcript row's. Kept beside the
     standard's list: a file it adds there belongs here too. */
  const LIB_SCREEN_FILES = [
    "src/lib/**/*-words.ts",
    "src/lib/**/*-format.ts",
    "src/lib/**/*-copy.ts",
    "src/lib/openbao-watch.ts",
    "src/lib/vuln-alerts.ts",
    "src/lib/meter-rule.ts",
    "src/lib/guardrails/hold.ts",
    "src/lib/cells/start-watch.ts",
    "src/lib/answers-queued.ts",
    "src/lib/journey-steps.ts",
    "src/lib/journey-changes.ts",
    "src/lib/journey-place.ts",
    "src/lib/landing-read.ts",
    "src/lib/wait-kinds.ts",
    "src/lib/activity-order.ts",
    "src/lib/transcript.ts",
    "src/lib/plan-rows.ts",
    "src/lib/inbox/**",
    "src/lib/inbox-push.ts",
    "src/lib/releases-read.ts",
    "src/lib/deployments-read.ts",
    "src/lib/plan-read.ts",
    "src/lib/pool-read.ts",
    "src/lib/versions-read.ts",
    "src/lib/domain/chrome-status.ts",
    "src/lib/domain/activity.ts",
    "src/lib/domain/clients.ts",
    "src/lib/domain/journeys.ts",
  ];

  /* A glob as LIB_SCREEN_FILES writes it: `**` spans any depth, `*` one name. */
  const glob = (g: string) =>
    new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*\*|\*/g, (m) => (m === "**/" ? "(?:.*/)?" : m === "**" ? ".*" : "[^/]*"))}$`);
  const LIB_SCREEN_GLOBS = LIB_SCREEN_FILES.map(glob);
  const onLibScreen = (file: string) => LIB_SCREEN_GLOBS.some((g) => g.test(file));

  /* Each tree is parsed once in a run of this file, and every test reads the same texts. */
  const memo = <T,>(make: () => T) => {
    let made: T | undefined;
    return () => (made ??= make());
  };
  /** `screenText` for `src/components` and `src/app`. */
  const pageScreenText = memo(() => [...screenText("src/components"), ...screenText("src/app")]);
  /** `screenText` for the `src/lib` files `LIB_SCREEN_FILES` names. */
  const libScreenText = memo(() => screenText("src/lib", onLibScreen));

  /* Words the code reads in only to put its own in their place, so they never reach a screen. */
  const NEVER_SHOWN = new Set([
    // An earlier terminal agent's error, which `refusedClause` words afresh.
    "your terminal had no room left for its main's bundle",
  ]);

  it("chains no possessives on a screen", () => {
    const texts = [...pageScreenText(), ...libScreenText()].filter(({ text }) => !NEVER_SHOWN.has(text));
    expect(texts.length).toBeGreaterThan(1000);
    const chained = texts.flatMap(({ path, text }) => possessiveChains(text).map(({ chain }) => `${rel(path)} — ${chain}`));
    expect(chained).toEqual([]);
  });

  it("calls no account a Claude account on a screen (AFK-8560)", () => {
    // The UX standard's Terms: the accounts sessions run their models on are model accounts.
    const texts = pageScreenText();
    const misnamed = texts.filter(({ text }) => /\bClaude\s+accounts?\b/i.test(text)).map(({ path }) => rel(path));
    expect(misnamed).toEqual([]);
  });

  it("calls no account a Claude account in the guides (AFK-8977)", () => {
    // Read whole, so a line break inside the phrase can't hide it.
    const mdIn = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? mdIn(join(dir, e.name)) : e.name.endsWith(".md") ? [join(dir, e.name)] : [],
      );
    const guides = ["README.md", ...mdIn("docs").filter((p) => !p.startsWith("docs/store/")), ...mdIn("examples")];
    expect(guides).toContain("docs/PROVIDERS.md");
    const misnamed = guides.filter((p) => /\bClaude\s+accounts?\b/i.test(readFileSync(join(ROOT, p), "utf8")));
    expect(misnamed).toEqual([]);
  });

  it("reads the src/lib files the UX standard names, so their screens are held too (AFK-5740)", () => {
    const files = new Set(libScreenText().map(({ path }) => rel(path).replace(/\/line \d+$/, "")));
    for (const f of ["src/lib/guardrails/hold.ts", "src/lib/transcript.ts", "src/lib/delivery/release-copy.ts", "src/lib/a11y-copy.ts", "src/lib/inbox/proposals.ts"]) {
      expect(files).toContain(f);
    }
    expect([...files].some((f) => f.endsWith(".test.ts"))).toBe(false);
  });

  it("reads LIB_SCREEN_FILES' globs at any depth below `**`", () => {
    for (const f of ["src/lib/inbox/a/b/x.ts", "src/lib/a/b/x-words.ts", "src/lib/x-words.ts", "src/lib/inbox/x.ts"]) expect(onLibScreen(f), f).toBe(true);
    for (const f of ["src/lib/inbox-x/y.ts", "src/lib/a/x-word.ts", "src/lib/a/x-words.tsx.bak"]) expect(onLibScreen(f), f).toBe(false);
  });

  it("still finds a chain, so the detector has not gone quiet", () => {
    expect(possessiveChains("Its Inbox row's subject is the cell's Zot's mirror.").map((c) => c.chain)).toEqual([
      "Its Inbox row's",
      "cell's Zot's",
    ]);
  });
});

describe("pointers resolve", () => {
  /* Skills reachable by name. A pointer at a skill that does not exist is
     the worst kind: the agent hunts for it, or invents what it would have
     said. Every skill a session is given is afk's own and on disk: the CLI's
     built-in artifact skills left every allowlist with the Artifact tool
     (AFK-850). */

  /* Names spelt as `afk:` and a skill that are not skills, each with its reason. */
  const NOT_A_SKILL = new Set([
    // The declared tool a full copy's apply and destroy are recorded under, `afk:terraform-throwaway` (AFK-3162), as pinned_copy's full copies record them.
    "terraform-throwaway",
  ]);

  function skillsOnDisk(): Set<string> {
    return new Set(readdirSync(SKILLS_DIR));
  }

  /* The three ways the corpus names a skill: `afk:do-todo`, "`grilling`
     skill", and "`/do-todo` sessions". A skill's name has no underscore, so
     `afk:run_in_copy`, the name a record keeps afk's own call under, is
     none (AFK-10460). */
  function skillsNamedIn(text: string): string[] {
    const names: string[] = [];
    for (const m of text.matchAll(/afk:([a-z][a-z-]*)(?![\w])/g)) if (!NOT_A_SKILL.has(m[1])) names.push(m[1]);
    for (const m of text.matchAll(/`([a-z][a-z-]*)`(?: canvas)? skill/g)) names.push(m[1]);
    for (const m of text.matchAll(/`\/([a-z][a-z-]*)`/g)) names.push(m[1]);
    return names;
  }

  it("names only skills that exist", () => {
    const known = skillsOnDisk();
    const dangling: string[] = [];
    for (const { path, text } of once(texts)) {
      for (const name of skillsNamedIn(text)) {
        if (!known.has(name)) {
          dangling.push(`${rel(path)} → ${name}`);
        }
      }
    }
    expect(dangling).toEqual([]);
  });

  /* And a seat is pointed only at a skill its profile offers (AFK-2019): the
     CLI hides an unlisted skill and refuses it, so a briefing or a wake
     naming one runs blind, AFK-393's class. A skill may name another — the
     grilling trio composes its members — so skills are not held to it. */
  it("points each seat only at skills it is offered", () => {
    const missing: string[] = [];
    for (const t of texts) {
      if (!t.seat || t.kind === "skill") continue;
      const offered = seats.find((s) => s.seat === t.seat)!.skills;
      for (const m of t.text.matchAll(/afk:([a-z][a-z-]*)/g)) if (!offered.includes(`afk:${m[1]}`)) missing.push(`${t.seat} — ${rel(t.path)} → afk:${m[1]}`);
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it("finds at least one skill reference, so the patterns above still match", () => {
    const found = once(texts).flatMap(({ text }) => skillsNamedIn(text));
    expect(found.length).toBeGreaterThan(5);
  });

  /* Relative markdown links are how disclosed reference is reached. A dead
     one silently downgrades the material to "not read". */
  it("resolves every relative markdown link", () => {
    const dead: string[] = [];
    for (const { path, text } of once(texts)) {
      for (const m of text.matchAll(/\]\((\.[^)]+\.md)\)/g)) {
        if (!existsSync(join(dirname(path), m[1]))) dead.push(`${rel(path)} → ${m[1]}`);
      }
    }
    expect(dead).toEqual([]);
  });
});

describe("tool names are real", () => {
  /* Backticked snake_case reads as a tool name to an agent. Anything the
     corpus spells that way and the platform does not serve is a name the
     agent will try to call. Non-tools spelled this way are listed rather
     than pattern-matched away, so a new one is a deliberate decision.

     The four owner ids are tool *arguments*, and the prose has to spell them
     because naming an altitude is the whole of how a document is placed now
     that nothing refuses one (AFK-19); `epic_id` is the fifth (AFK-206), and
     `session_id` the retired fourth, an exploration's (AFK-156), which the
     prose still names where it tells a session not to use it. An argument cited in prose carries the
     same risk as a tool — an agent passing `todo_id` to something that has no
     such field — but the schemas are what answer that, and they are on every
     tool that takes them. `remaining_estimate` is the same kind of thing:
     ask_questions's count field, which the grilling skill has to spell
     because keeping it honest is part of the protocol (AFK-102). */
  const NOT_A_TOOL = new Set([
    "wont_do",
    // A Compose service's memory key, which a Do's service kill names as the way to give it more (AFK-9965).
    "mem_limit",
    // `record_verify`'s verdict that returns the change to its Do (AFK-1746).
    "send_back",
    "product_id",
    "client_id",
    "todo_id",
    "session_id",
    "epic_id",
    "remaining_estimate",
    // `ask_questions`' flag for a card only the user may answer (AFK-178).
    "for_user", "click_op", "sign_in", "device_code", // and `file_ask`'s click op and its sign-in, which the briefs name with Click ops on (AFK-10228)
    // `record_verify`'s field for a pass's minor notes, each naming the rule it departs from (AFK-10568).
    "minor_notes",
    // Its sibling: the flag that says a card carries a finding rather than a
    // question about the work, which is how the route is counted (AFK-296).
    "loose_end",
    // The event that means the human spoke, which a routed message never is.
    "user_input",
    // A column on `documents`, not a tool (AFK-374) — `rolePreamble` names it
    // to say a role's documents are its own.
    "role_job",
    // `ask_questions`' per-question canvas link (AFK-535), which the UX
    // pass's demo branch names (AFK-538).
    "canvas_url",
    // `add_todo`'s and `update_todo`'s schedule argument, which the filing
    // rule names as the home of a soak (AFK-600).
    "surfaces_on",
    // `open_simulator`'s argument for a fresh device of a type (AFK-611).
    "device_type",
    // `wait`'s re-check date on `add_todo` and `update_todo` (AFK-1537).
    "recheck_on",
    // What the channel-gated and role tools name, read since every surface
    // joined the corpus (AFK-1110). Bash's argument, which `ask_questions`'
    // `call` need not match.
    "run_in_background",
    // `rest_until`'s and `wait_for`'s say that dependents need the wait (AFK-939).
    "dependents_need_it",
    // An `answer_stale` answer (AFK-1189).
    "no_longer",
    // The walls an ask stands on (ASK_WALLS).
    "not_invited",
    "named_person",
    "identity_check",
    // An ask's checks (AFK-684), and a credential probe's providers.
    "key_vault",
    "at_assembly",
    "bedrock_api_key",
    "aws_iam",
    // `scan_public`'s per-file count and its next page (AFK-1559).
    "by_file",
    "next_offset",
    // `deliver`'s digest of a change set, which a confirming call may carry (AFK-2146).
    "change_set_sha256",
    // The ops-schedule block's keys, which ROLE_COPY names for the ops
    // manager (AFK-440), read since role copy joined the corpus (AFK-2019).
    "expiry_lead",
    "stg_health",
    "prod_health",
    // `wait_for`'s accepted wait asking a person to let failed lines through (AFK-5870).
    "let_through",
    // The Working agreement block's keys, which its drafting wake names for the ops manager (AFK-2654).
    "issue_type",
    "security_lead",
    "tech_lead",
    "pull_requests",
    "open_at_once",
    "new_per_week",
    "follow_up",
    "nudge_after_days",
    // `request_command`'s off-turn field, which its description names (AFK-7220).
    "why_yours",
    // Its flag asking for what the command printed in the note (AFK-6414).
    "paste_back",
    // `close_todo`'s two ways to close landed code a target runs, which do-todo's closing names (AFK-7642).
    "live_check",
    "no_live_check",
    // `credential_reach`'s argument naming one row where two share a variable, which its refusal names (AFK-2577).
    "credential_id",
    // `list_todos`' window and the Activity column its `stage` names (AFK-10236).
    "closed_since",
    "filed_since",
    "needs_you",
  ]);

  it("reads the served catalogue", () => {
    /* If the catalogue ever empties this drops to zero and the guards below
       pass vacuously — so assert it is populated. */
    expect(served.size).toBeGreaterThan(100);
  });

  /** Each backticked snake_case name in `of` that the platform does not serve and NOT_A_TOOL does not list. */
  function unknownCites(of: { path: string; text: string }[]): string[] {
    const unknown: string[] = [];
    for (const { path, text } of of) {
      for (const m of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
        if (!served.has(m[1]) && !NOT_A_TOOL.has(m[1])) unknown.push(`${rel(path)} → ${m[1]}`);
      }
    }
    return unknown;
  }

  it("cites no tool the platform does not serve", () => {
    expect(unknownCites(once(texts))).toEqual([]);
  });

  /* A tool's handler hands back words too — a refusal, a `next` hint — and
     an agent reads them straight after the call (AFK-2577). So a refusal
     naming a tool nothing serves fails the guard above, wherever in the
     handler, or in a helper of the same file it calls, it is written. */
  it("fails a refusal naming an unserved tool, in a handler or a helper it calls", () => {
    const fixture = `
      import { defTool } from "./tool";
      function refuse(id: string): never {
        throw new Error(\`no todo \${id}: file it with \\\`file_todoz\\\` first\`);
      }
      export const tools = [
        defTool("read_thing", "Reads a thing.", {}, async ({ id }) => {
          if (!id) throw new Error("name one, as \`list_thingz\` gives them");
          return id === "x" ? refuse(id) : { next: "call \`read_todo\` next" };
        }),
      ];`;
    const read = handlerProse("src/lib/tools/fixture.ts", fixture);
    expect(unknownCites(read).map((u) => u.replace(/^.*→ /, "")).sort()).toEqual(["file_todoz", "list_thingz"]);
    // And the real handlers are in the corpus, so the guard above reads them.
    expect(texts.some((t) => t.kind === "handler" && t.path.includes("credential-reach.ts") && t.text.includes("`credential_id`"))).toBe(true);
  });

  /* A handler's words can live elsewhere: a top-level constant of its file,
     or a helper module under `src/lib/tools/` that serves no tool itself,
     such as `epic-retired.ts` (AFK-8186). Both are followed, through a
     re-export and a renamed import too; a module no file holds, as
     `@/lib/elsewhere` here, is passed over. */
  it("fails a refusal naming an unserved tool, in a constant or a helper module a handler imports", () => {
    const fixture = `
      import { defTool } from "./tool";
      import { refuseRetired as retired } from "./fixture-helper";
      import { wording } from "@/lib/elsewhere";
      const DECLINED = "declined: ask with \`ask_policyz\` first";
      export const tools = [
        defTool("read_thing", "Reads a thing.", {}, async ({ id }) => {
          if (!id) throw new Error(DECLINED);
          return id === "x" ? retired(id) : { next: wording };
        }),
      ];`;
    const helper = `
      export { HINT } from "./fixture-hint";
      import { HINT } from "./fixture-hint";
      export function refuseRetired(id: string): never {
        throw new Error(\`\${id} is retired: \${HINT}\`);
      }
      export function unused() { return "never handed back: \`unused_toolz\`"; }`;
    const hint = `export const HINT = "move it with \`move_epicz\`";`;
    const read = handlerProse("src/lib/tools/fixture.ts", fixture, {
      "src/lib/tools/fixture-helper.ts": helper,
      "src/lib/tools/fixture-hint.ts": hint,
    });
    expect(unknownCites(read).map((u) => u.replace(/^.*→ /, "")).sort()).toEqual(["ask_policyz", "move_epicz"]);
    expect(read.some((t) => t.path.includes("fixture-hint.ts"))).toBe(true);
    // And the real ones are read: a declined policy write's words, and the retired epic's refusal beside the tools.
    expect(texts.some((t) => t.kind === "handler" && t.path.includes("tools/docs.ts") && t.text === "The user declined. Nothing was written.")).toBe(true);
    expect(texts.some((t) => t.kind === "handler" && t.path.includes("epic-retired.ts"))).toBe(true);
  });

  /* And one hop outside `src/lib/tools/` (AFK-10460): a name a tools module
     imports from any module under `src/`, in each form the tree imports one,
     is read in that module, with the names that module declares and
     re-exports. What that module imports in turn is not, nor a log line,
     which goes to the hub's log rather than into an answer. */
  it("fails a refusal naming an unserved tool, in a module outside src/lib/tools/ a handler imports, in each form", () => {
    const fixture = `
      import { defTool } from "./tool";
      import { refuseOutside } from "@/lib/fixture-named";
      import outsideDefault from "../fixture-default";
      import * as space from "@/lib/fixture-space";
      export const tools = [
        defTool("read_thing", "Reads a thing.", {}, async ({ id }) => {
          if (!id) return refuseOutside(id);
          if (id === "d") return outsideDefault();
          if (id === "n") return space.spaceWords;
          if (id === "a") return (await import("@/lib/fixture-awaited")).awaitedWords;
          const { boundWords } = await import("../fixture-bound");
          const whole = await import("@/lib/fixture-whole");
          log.info("thing", "a log line naming \`log_toolz\`");
          return id === "b" ? boundWords : whole.wholeWords;
        }),
      ];`;
    const read = handlerProse("src/lib/tools/fixture.ts", fixture, {
      "src/lib/fixture-named.ts": `
        import { deeper } from "./fixture-deeper";
        const LEAD = "call \`named_toolz\` first";
        export function refuseOutside(id: string): string { return \`\${id}: \${LEAD}, then \${deeper}\`; }`,
      "src/lib/fixture-deeper.ts": `export const deeper = "a second hop's \`deeper_toolz\`";`,
      "src/lib/fixture-default.ts": `export default function () { return "ask with \`default_toolz\`"; }`,
      "src/lib/fixture-space.ts": `export const spaceWords = "use \`space_toolz\`"; export const unread = "never handed back: \`unread_toolz\`";`,
      "src/lib/fixture-awaited.ts": `export const awaitedWords = "use \`awaited_toolz\`";`,
      "src/lib/fixture-bound.ts": `export { boundWords } from "./fixture-bound-words";`,
      "src/lib/fixture-bound-words.ts": `export const boundWords = "use \`bound_toolz\`";`,
      "src/lib/fixture-whole.ts": `export * from "./fixture-star";`,
      "src/lib/fixture-star.ts": `export const wholeWords = "use \`whole_toolz\`";`,
    });
    expect(unknownCites(read).map((u) => u.replace(/^.*→ /, "")).sort()).toEqual(["awaited_toolz", "bound_toolz", "default_toolz", "named_toolz", "space_toolz", "whole_toolz"]);
    expect(read.some((t) => t.path.includes("fixture-named.ts") && t.text === "call `named_toolz` first")).toBe(true);
  });

  /* A wake names its tools bare ("call catch_up_main"), so the backticked
     guard above passes a wake whose tool was renamed — the failure AFK-1635
     was filed to close, after AFK-341's wake named a skill no session could
     load for 34 hours. So every bare snake_case word in the wake and
     guardrail texts is a served tool or listed here (AFK-1795). */
  const NOT_A_TOOL_BARE = new Set([
    // Playwright's own tools, which the browser rules name.
    "browser_run_code_unsafe",
    "browser_start_video",
    // Arguments: the Agent tool's, Bash's, a slide's, `edit_doc`'s.
    "subagent_type",
    "slide_id",
    "old_string",
    // An auto-mode write's ending (AFK-1737), which the Accept's relay quotes.
    "until_todo",
    // A demo slide's kind, and the shell function a driven step marks itself with.
    "by_eye",
    "afk_mark",
  ]);

  it("names no bare tool in a wake the platform does not serve", () => {
    const unknown: string[] = [];
    for (const { path, text } of once(texts.filter((t) => t.kind === "wake"))) {
      for (const m of text.matchAll(/(?<![\w./-])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?![\w/-])/g)) {
        if (!served.has(m[1]) && !NOT_A_TOOL.has(m[1]) && !NOT_A_TOOL_BARE.has(m[1])) unknown.push(`${rel(path)} → ${m[1]}`);
      }
    }
    expect([...new Set(unknown)]).toEqual([]);
  });
});

describe("each seat names only tools it is served (AFK-2019)", () => {
  /* The security-pass skill read `read_vulnerabilities`, which only the
     Security lead is served, while every exploration, pass and role was
     offered the skill; and a client exploration was told to put decisions on
     cards it had no tool to put. Both passed the guard above, which asks
     only whether a name is served somewhere. So a tool a seat's own words
     name — its briefing, its skills and its wakes, backticked or bare — is
     one that seat is served, or a mention listed here: a sentence that names
     another seat's tool and says so. Each is matched by the words around the
     name, so the same name said plainly elsewhere still fails. Descriptions
     are held only to the catalogue: one tool is described alike on every
     seat that holds it. */
  const SAID_OF_ANOTHER: { tool: string; seats?: readonly string[]; quote: string; why: string }[] = [
    { tool: "wait_for", quote: "a Do parks with `wait_for({ sitting: true })`", why: "CARD_CONSENT_OPS_RULE: what a Do does while the user's card waits" },
    { tool: "wait_for", quote: "in a Do, `wait_for` that todo", why: "CARD_CONSENT_OPS_RULE: how a Do waits on an ask" },
    { tool: "wait_for", seats: ["ops-click-ops"], quote: "that work waits on the verdict with wait_for({ guardrail: true })", why: "DECLARE_MOVE: how the Do whose todo a declaration names waits on its verdict (AFK-11818)" },
    { tool: "wait_for", seats: ["ops-click-ops"], quote: "telling the Do to wait with wait_for({ guardrail: true })", why: "opsHandMoves: what the ops manager tells the Do to call while its declaration is held (AFK-11818)" },
    { tool: "wait_for", quote: "Once you have asked again, park with wait_for({ sitting: true }) as before", why: "storedRewriteMessage says it to a Do only (`isDo`)" },
    {
      tool: "read_vulnerabilities",
      quote: "Where you are the Security lead, you already triage the monitor's own\nfindings as they arrive: `read_vulnerabilities`",
      why: "the security pass runs by hand where the role is off, and says what to do without it",
    },
    {
      tool: "read_rule_use",
      quote: "Where you are served `read_rule_use`",
      why: "both pass skills are offered to every exploration, pass and role, and only the tech lead, the UX manager and the two passes read rule use (AFK-3348)",
    },
    {
      tool: "lint_docs",
      quote: "Where you are served `lint_docs`",
      why: "the architecture skill is offered to every exploration, pass and role, and only the codebase pass and the tech lead lint the tree (AFK-1973)",
    },
    {
      tool: "read_landing_speed",
      quote: "Where you are served `read_landing_speed`",
      why: "the architecture skill is offered to every exploration, pass and role, and only some of them read landing speed (AFK-2362)",
    },
    {
      tool: "read_code_health",
      quote: "Where you are served `read_code_health`",
      why: "the architecture skill is offered to every exploration, pass and role, and only the codebase pass, the tech lead and explorations read code health (AFK-10371)",
    },
    { tool: "query_history", seats: ["plan-verify"], quote: "and `query_history` where you are served it", why: "a Verify reads history on afk alone (`readsHistory`, AFK-2567)" },
    { tool: "query_history", seats: ["verify"], quote: ", which query_history shows", why: "verifyTask says it, in verifyArgumentLines, only where the Verify reads history (`history`, AFK-2567)" },
    { tool: "query_history", seats: ["plan-verify"], quote: "; query_history on its session shows the same conversation as rows", why: "PLAN_VERIFY_HISTORY says it only where the Verify is served query_history (`history`, AFK-2567, AFK-10522)" },
    {
      tool: "query_history",
      seats: ["range-verify"],
      quote: '("Fix\n     query_history failing on the hub")',
      why: "verify-range's example of a finding's title quotes the tool, and calls nothing",
    },
    { tool: "land", seats: ["verify"], quote: "`land` refuses a Do's branch", why: "a Verify is told what its verdict unblocks, not to land" },
    { tool: "make_plan", seats: ["plan-verify"], quote: "`make_plan` refuses a draft", why: "a plan Verify is told what its verdict unblocks, not to make the plan" },
    { tool: "catch_up_main", seats: ["range-verify"], quote: "landing, catch_up_main, or one from before", why: "a release Verify reads what landed by that route; it calls nothing" },
    {
      tool: "add_repo",
      seats: ["verify", "plan-verify", "range-verify"],
      quote: "add one with add_repo before writing code",
      why: "the context names it on a product with no repo, where no change is ever verified; the fixture product has none",
    },
  ];

  const allowed = (seat: string, tool: string, text: string, at: number) =>
    SAID_OF_ANOTHER.some((a) => {
      if (a.tool !== tool || (a.seats && !a.seats.includes(seat))) return false;
      for (let i = text.indexOf(a.quote); i >= 0; i = text.indexOf(a.quote, i + 1)) if (at >= i && at < i + a.quote.length) return true;
      return false;
    });

  it("passes on every seat", () => {
    expect(unservedNames(texts, seats, served, allowed)).toEqual([]);
  });

  it("fails a skill that names a tool its seat lacks", () => {
    const skill: Text = {
      seat: "explore",
      kind: "skill",
      path: join(SKILLS_DIR, "security-pass/SKILL.md"),
      text: "The monitor's own findings are already triaged: `read_vulnerabilities` lists them.",
    };
    expect(unservedNames([skill], seats, served, allowed)).toEqual(["explore — plugin/afk/skills/security-pass/SKILL.md → read_vulnerabilities"]);
    // Bare, as a wake names it, it fails the same way.
    expect(unservedNames([{ ...skill, kind: "wake", text: "Call read_transcript_picks." }], seats, served, allowed)).toHaveLength(1);
    // And on the seat that is served it, it passes.
    expect(unservedNames([{ ...skill, seat: "security" }], seats, served, allowed)).toEqual([]);
  });

  it("lists no mention that no longer matches anything", () => {
    const stale = SAID_OF_ANOTHER.filter((a) => !texts.some((t) => t.seat && t.text.includes(a.quote)));
    expect(stale.map((a) => `${a.tool}: ${a.quote}`)).toEqual([]);
  });

  /* Who hears each wake is not in `wakes.ts`, which keeps only words, so
     `WAKE_HEARERS` says it beside the corpus. A wake naming a tool with no
     entry fails here rather than defaulting to every seat. */
  it("says which seats hear every wake that names a tool", () => {
    const declared = wakeDeclarations();
    const unheard = declared
      .filter((d) => !WAKE_HEARERS[d.name])
      .filter((d) => d.texts.some(({ text }) => { const n = namesIn(text); return [...n.backticked, ...n.bare].some((x) => served.has(x)); }))
      .map((d) => `${d.file}: ${d.name}`);
    expect(unheard).toEqual([]);
    const names = new Set(declared.map((d) => d.name));
    expect(Object.keys(WAKE_HEARERS).filter((n) => !names.has(n))).toEqual([]);
    const seatNames = new Set(seats.map((s) => s.seat));
    expect(Object.entries(WAKE_HEARERS).flatMap(([n, h]) => h.seats.filter((s) => !seatNames.has(s)).map((s) => `${n} → ${s}`))).toEqual([]);
  });
});

/**
 * A tool that replaces a whole text names the one that replaces part of it.
 *
 * AFK-140's finding, pinned. `edit_doc` had been served for a week when a
 * session judged reproducing a 63,000-character document too risky to attempt
 * and filed the correction as a todo instead. Nothing was broken: the session
 * held `update_doc`'s schema, that schema described wholesale replacement
 * honestly and completely, and an agent reading a complete description does
 * not go looking for a second one. A capability nothing points at is a
 * capability nobody has — which is the same lesson AFK-19 learned about
 * writing across altitudes, so this is the second time, and it gets a test.
 *
 * The pointer has to sit on the *replacing* tool. Saying it on `edit_doc`
 * reaches only the session that already found `edit_doc`.
 */
describe("the surgical tool is reachable from the wholesale one", async () => {
  const PAIRS: Array<[string, string, HarnessTool[]]> = [
    ["update_doc", "edit_doc", docsTools],
    ["update_doc", "edit_doc", clientDocsTools("any-client", "C")],
    ["update_todo", "edit_todo", await productTools("any-product", "any-session", "any-todo")],
    ["update_todo", "edit_todo", docsTools],
    ["update_todo", "edit_todo", clientDocsTools("any-client", "C")],
  ];

  it.each(PAIRS)("%s names %s", (wholesale, surgical, tools) => {
    const tool = tools.find((t) => t.name === wholesale);
    expect(tool, `${wholesale} is not on this surface`).toBeDefined();
    expect(tool!.description).toContain(surgical);
  });

  /* And the surgical one is actually served wherever the pointer is made,
     so the description never names a tool the surface does not have. */
  it.each(PAIRS)("serves %s alongside %s", (_wholesale, surgical, tools) => {
    expect(tools.map((t) => t.name)).toContain(surgical);
  });
});

describe("one meaning, one place", () => {
  /* The shared blocks are the sanctioned way for two altitudes to say the
     same thing: named once, interpolated many times. Any *other* paragraph
     appearing in two builders is a const waiting to be extracted — which is
     exactly what two byte-identical paragraphs across the product and client
     doc surfaces were before TODO-102. */
  const SHARED = [
    PLATFORM_MODEL,
    DOC_FOLDER_RULE,
    DOC_MARKDOWN_RULE,
    DOC_WRITING_RULE,
    PRODUCT_ALTITUDE,
    LOOSE_ENDS_RULE,
    PRODUCT_DOCS_RULE,
    DOC_REACH_RULE,
    // Every briefing's (AFK-1038): who spoke is the block afk writes.
    SPEAKER_RULE,
    // And how to write to a person, at every altitude (AFK-1712, AFK-3588).
    CHAIN_RULE,
    THING_RULE,
    // And an Inbox item by its label, never a card (AFK-7231).
    INBOX_LABEL_RULE,
    // A Do's and a Chat's both (AFK-566): the sourcing order and the walls.
    HAND_RULE,
    // A helper rather than a const, but the same sanctioned sharing: both of a
    // todo's jobs state the todo. Built here from the fixture the builders
    // below are given, so the guard compares like with like.
    todoBody("TODO-1", "b"),
    // Both of a todo's jobs may be the session in front of the user when they
    // say take it off, so both carry the same paragraph — and only when the
    // todo is actually on Activity (AFK-85).
    ON_ACTIVITY_RULE,
    // Both altitudes an exploration runs at are told when to name it, because
    // both put a card on Activity (AFK-175) — and the codebase pass hears
    // the pill rule beside it, because it files todos in quantity (AFK-191).
    // They were told when to end it too, until AFK-265 took the declaration
    // out of every preamble (ADR 0033).
    EXPLORATION_NAME_RULE,
    EPIC_OFFER_RULE,
    // And how a plan across todos is written, because both file todos whose
    // Do sessions work from the plan (AFK-180).
    PLAN_RULE,
    // And how they answer those Do sessions' questions, which come to them
    // first (AFK-178) — as do a todo's jobs, which file todos too, with the
    // half that says they found the work rather than drew it (AFK-249).
    ORIGIN_ANSWER_RULE,
    FILER_ANSWER_RULE,
    // And that a product whose product manager is on takes what they file there (AFK-10210).
    HANDED_ON_ELSEWHERE_RULE,
  ].flatMap((block) => block.split("\n").filter(Boolean));

  const CONTEXT = "<<context>>";
  const PRODUCT = productPreamble({
    workspaceReady: true,
    workspacePath: "/w",
    peerPrefix: "widget/",
    builds: true,
    commitsSinceArchPass: 0,
    everHadArchPass: true,
    archPassScheduled: false,
    context: CONTEXT,
  });
  /* The designer's half of the product preamble (AFK-416), which an
     exploration, a pass and a role extend instead. */
  const DESIGNS = productPreamble({
    workspaceReady: true,
    workspacePath: "/w",
    peerPrefix: "widget/",
    builds: false,
    commitsSinceArchPass: 0,
    everHadArchPass: true,
    archPassScheduled: false,
    context: CONTEXT,
  });

  const BUILDERS: Record<string, string> = {
    product: PRODUCT,
    designs: DESIGNS,
    todo: todoPreamble({
      productPreamble: PRODUCT,
      sessionName: "widget/do/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "b" },
      onActivity: true,
      attachments: [],
    }),
    explore: explorePreamble({ productPreamble: DESIGNS }),
    architecture: architecturePreamble({ productPreamble: DESIGNS }),
    role: rolePreamble({
      basePreamble: DESIGNS,
      role: {
        self: "product manager",
        accountable: "product goals, the roadmap and the Plan.",
        documents: ["Roadmap", "Acceptance criteria"],
      },
    }),
    clientDocs: clientDocsPreamble({
      client: { name: "C" },
      products: [],
      docs: [],
      totalDocs: 0,
    }),
  };

  /* `todo` and `explore` each extend `product`, by design — an
     extension repeats its base wholesale, so those pairs are exempt. What is
     *not* exempt is any two of them against each other: they are different
     sessions in the same workspace, and the paragraph that says which is which
     has to differ. */
  const EXTENDS: Record<string, string> = {
    todo: "product",
    designs: "product",
    explore: "designs",
    architecture: "designs",
    role: "designs",
  };

  it("repeats a paragraph across altitudes only through a named shared block", () => {
    const seen = new Map<string, string[]>();
    for (const [name, append] of Object.entries(BUILDERS)) {
      for (const para of append.split("\n").filter(Boolean)) {
        if (para === CONTEXT || SHARED.includes(para)) continue;
        if (!seen.has(para)) seen.set(para, []);
        seen.get(para)!.push(name);
      }
    }
    const repeated: string[] = [];
    for (const [para, names] of seen) {
      const distinct = names.filter((n) => !(EXTENDS[n] && names.includes(EXTENDS[n])));
      if (distinct.length > 1) repeated.push(`${distinct.join(" + ")}: ${para.slice(0, 70)}…`);
    }
    expect(repeated).toEqual([]);
  });
});

describe("the context budget", () => {
  /* A preamble is loaded unconditionally, every session, every turn. These
     ceilings are the standing bar TODO-102 left behind, set just above what
     the rewrite landed at: an edit that adds a sentence passes, an edit that
     re-grows a pruned paragraph does not. Raising one is a deliberate act —
     move the number and say why in the commit body, never here.

     Until AFK-2019 these were five builders' ceilings, measured on made-up
     facts and an empty context, and the `role` one on a product manager no
     real product briefs: real roles' copy grew from 1,244 words to 3,484
     under it. Now each seat's ceiling is measured on its composed briefing
     (`seat-briefings.ts`), context, who's who and role copy included, with a
     little headroom. Each raise and its reason up to AFK-11414 is in afk's
     record "The prose guard's word ceilings: each raise and its reason"
     (records/ in its documents); a later raise's why is in its commit body. */
  const CEILING: Record<string, number> = {
    docs: 110,
    client: 1837,
    explore: 4450,
    // An exploration on a product whose product manager is off (AFK-10210).
    "explore-off": 4907,
    "architecture-pass": 3350,
    "ux-pass": 3350,
    // A UX pass on afk, which walks staging's board (AFK-10329).
    "ux-pass-afk": 3467,
    do: 6157,
    // A Do with the Click ops switch on (AFK-10228).
    "do-click-ops": 6427,
    // A Do on afk, served staging_steps and told its routes (AFK-13477).
    "do-afk": 6717,
    // A Verify of each kind is a seat of its own (AFK-8470).
    verify: 687,
    "plan-verify": 640,
    "range-verify": 707,
    pm: 4497,
    ux: 3942,
    // afk's UX manager off afk, served no staging_reads (AFK-10329).
    "ux-off": 3877,
    tech: 5462,
    ops: 7147,
    // The ops manager with the Click ops switch on (AFK-10228), and its Commands for az, gh and aws as runs (AFK-10227).
    "ops-click-ops": 7822,
    security: 4917,
    delivery: 4822,
    architect: 4907,
    // A filed conversation's reader (AFK-14297), its briefing and first message.
    conversation: 380,
    // The same job tidying a team's requests before a conversation (AFK-14298), its briefing and first message.
    tidying: 410,
    // The same job filing a request from a person's words on an Ask (AFK-14300), its briefing and first message.
    filing: 380,
  };

  function words(text: string): number {
    return text.split(/\s+/).filter(Boolean).length;
  }

  it("has a ceiling for every seat", () => {
    expect(seats.map((s) => s.seat).filter((s) => !(s in CEILING))).toEqual([]);
  });

  for (const [seat, ceiling] of Object.entries(CEILING)) {
    it(`keeps the ${seat} seat's briefing under ${ceiling} words`, () => {
      const s = seats.find((x) => x.seat === seat)!;
      for (const b of s.briefings) expect([b.name, words(b.text)]).toEqual([b.name, Math.min(words(b.text), ceiling)]);
    });
  }

  // AFK-2701: every briefing that sends a clone to $AFK_SCRATCH sends the
  // session's logs and working files there too, or a model writes them to /tmp.
  it("sends working files to $AFK_SCRATCH wherever a briefing sends a clone there", () => {
    const told = seats.flatMap((s) => s.briefings.filter((b) => b.text.includes("$AFK_SCRATCH")).map((b) => [`${s.seat}/${b.name}`, b.text.includes(SCRATCH_FILES)]));
    expect(told.length).toBeGreaterThan(0);
    expect(told.filter(([, ok]) => !ok)).toEqual([]);
  });

  // AFK-2434's sentence closes its paragraph, and AFK-2429's relationship paragraph starts its own.
  it("keeps the architect's split and merge sentence a paragraph apart from the relationship one", () => {
    const text = seats.find((x) => x.seat === "architect")!.briefings.map((b) => b.text).join("\n");
    expect(text).toContain("propose it with propose_shape.\n\nNever change a relationship");
    expect(text).not.toMatch(/propose_shape\.N/);
  });

  // AFK-9518: a first drawing's why promised a relationship at its Accept, which records none.
  it("tells the architect a first drawing records no relationship, and what its why says instead", () => {
    const text = seats.find((x) => x.seat === "architect")!.briefings.map((b) => b.text).join("\n");
    expect(text).toContain(
      "A first drawing records no relationship, so its why never says one goes on record at its Accept: it says that the relationship with each product check_views lists under relationshipsUnrecorded follows in an Architecture change of its own once the drawing is accepted, which the check run at that Accept asks you for, consulting as below.",
    );
  });

  it("keeps every skill description to one pointer-sized line", () => {
    const tooLong: string[] = [];
    for (const { path, text } of skillDocs()) {
      const m = text.match(/^description:\s*(.+)$/m);
      if (!m) continue;
      if (m[1].length > 260) tooLong.push(`${rel(path)} (${m[1].length})`);
    }
    expect(tooLong).toEqual([]);
  });

  /* Sprawl: a document too long even when every line is live. The cure is
     the ladder — disclose reference behind a pointer.

     800 → 825 with AFK-247: the drawing step says what a mocked frame's text
     is for. Nothing did, and half of 24 audited canvases narrated the build
     inside the frame, three of those strings shipping verbatim into a product
     within the hour (AFK-246). One sentence, in the step that reaches the
     moment, and the builder's half folded into it rather than repeated at
     step 5 — the body is loaded whole when the skill fires.

     825 → 850 with AFK-290: do-todo's closing paragraph says where a loose end
     goes now that a drawn todo names a session to send it to, and that `mine
     now` ends this session's part in one. The rule is the briefing's; these
     words are the step that reaches the moment, which is the cut between the
     two this file keeps.

     850 → 915 with AFK-308: do-todo's step 3 names the second decision that
     already answers its canvas question — a plan whose `## Decided` says the
     work was deliberately left undrawn — says silence is not one of them, and
     exempts a todo that changes no screen. A skill body is loaded only when
     the skill fires, which is what makes these words affordable where the same
     sentences in a preamble would not be.

     915 → 927 with AFK-150: step 5's isolation clause names the worktree
     route in the briefing and sends the session to this product's own setup
     document first, where it has one — the same 12 words the briefing itself
     spends, since a Do reads both.

     927 → 992 with AFK-357: step 4's announcement names the shape a
     collision actually takes — a value picked from a namespace peers share,
     not just a touched file — with the three examples grilling found
     (migration version, dev-server port, ADR number); step 6 adds that a
     clean rebase is not proof nothing collided, so a change touching
     `migrations.ts` re-runs the suite regardless. Both are the words that
     stop the file-granularity gap AFK-347/AFK-349/AFK-336 fell into.

     992 → 1066 with AFK-344: do-todo gains three role-product sentences —
     step 2's grilling ends when the questions run out rather than on a
     closing go/no-go, step 3's draw ask is skipped, and the closing
     paragraph says a loose end its origin does not take goes to the product
     manager rather than the user. Each is one clause naming the one thing a
     Do on such a product cannot infer from the ungated wording above it.

     1066 → 1103 with AFK-375: step 2 gains one sentence — on a product with
     standing roles, this todo's acceptance criteria, or its epic's, are what
     it closes against, and a question about them is `product`-kind. Without
     it a grilling Do had no way to know the criteria a role wrote were the
     bar to grill to rather than one more paragraph to read past.

     1103 → 1117 with AFK-407: step 5 names `rest_until` for a wait on a
     clock, beside a background task for a wait on a task you started. Two
     Dos held both slots of a cap of 2 sleeping until an hour, because
     nothing at the moment of waiting said the platform would hold it.

     1117 → 1165 with AFK-414: what cannot be demoed is not accepted, so on
     a role product step 6 is done only once the criteria's journey has been
     driven on the deployed tier, and the closing body cites each criterion
     by number. The how — and what a lagging tier means — stays in the
     briefing's role-product clause, so the skill only points at it.

     1165 → 1210 with AFK-326: step 5 and the close name the `loose_end`
     flag. They said only "by the rule in your briefing", and a Do that met
     a finding bearing on its own work carded it as a scope question,
     unmarked, two runs in three of the sweep — so the route worked and
     could not be counted.

     1210 → 1220 with AFK-575: step 5 says what a clock rest is `for`,
     the work proving itself or the outside world, which Activity reads
     for the card's column.

     1220 → 1230 with AFK-600: step 5 says what needs this todo starts only
     once it closes as done, so a rest holds it too. A client product's Do rested a
     week after landing what six todos needed, and told the user the next
     one could start.

     1230 → 1260 with AFK-566: step 5 says an act from outside is the Do's
     to drive whatever a plan says, and that only a wall makes it the
     user's, on a card carrying `hand`. On 7 Oct the user sent eleven acts
     back to Dos that had put them to the user on a plan's word.

     1260 → 1285 with AFK-370: step 4's announced value is named with its
     namespace, never a bare number, and a shared noun is called out. TODO-56
     announced "V38" meaning a store cache key; AFK-334 read it as a
     migration version and relayed the wrong number on.

     1285 → 1325 with AFK-1742: step 1 reads the briefing's *Policies* from
     the store, a long one by `section`, and step 5 works from them and
     expects a Verify. A Do was never shown the standards its work is judged
     against.

     1325 → 1355 with AFK-1746: step 6 says how a Do works with its Verify:
     ask with wait_for and its proof, fix or dispute each finding by id, a
     finding argued twice goes up the questions chain, land once it passes.
     `land` refuses a Do's branch without a pass.

     1355 → 1385 with AFK-1926: step 5 says a command card is one run whose
     result the person may paste back, judged before it is placed, and never
     a plan to compare, output to decide from or a prompt but a secret's.
     AFK-809's card had a person read Terraform's plan and type "yes".

     1385 → 1430 with AFK-3348: both pass skills end on the rule-use step,
     a decision with its reason on every rule no Verify cited since the
     last pass, which keeps a policy small now it has no size cap (about
     45 words; the UX pass's skill measured 1428, after AFK-3457 had
     trimmed it to 1374 to make room for its own rewrite).

     1430 → 1455 with AFK-6573: the rule-use step also reads each rule's
     growth, weighs it in a kept rule's reason, and sends a grown rule's
     evidence to the record its section links (about 20 words in each
     pass skill).

     1455 → 1485 with AFK-6731: every rule opens with its statement, which
     is all a Verify is quoted of it, and the pass gives each unstated rule
     one (about 30 words in the UX pass's skill, which states a rule's
     shape, and 20 in the codebase pass's).

     1485 → 1575 with AFK-7266: a scheduled UX pass walks a rotation of the
     surfaces longest unwalked beside its changed range, keeps the Rotation
     table in its record and holds each surface to its siblings (about 90
     words in the UX pass's skill, after trimming its old range paragraph).

     AFK-7642 adds about 35 words to do-todo's closing, which names
     `live_check` and `no_live_check`, the two ways close_todo takes landed
     code a delivery target runs; it stays within AFK-7266's 1575.

     1575 → 1610 with AFK-9568: do-todo's step 7 has a Do run
     `scripts/doc-anchors.mts` as part of the floor where a repo carries
     it, about 45 words: a nine-word line, and three longer ones that
     neither counted it in the floor nor said how to find it, moved at most
     one of three runs of its eval case (do-todo-runs-the-doc-anchors-check),
     and this one moved all three.

     1610 → 1640 with AFK-10641: do-todo's step 7 has a Do run its added
     and edited tests on the merge base's code and fill `wait_for`'s
     `criteria` map from what failed there, 38 words; the field's own
     description says what each entry holds, so the skill says only when
     to run it and what to record.

     1640 → 1655 with AFK-11294: a todo's title opens with the work's verb,
     and a Do that copies it into a commit subject loses a push to the
     subject-form check, so do-todo's step 7 says a subject states what is
     true once it lands, whatever the title, in 14 words.

     1655 → 1670 with AFK-11247: improve-ux's step 4 says when a pass writes
     a rule from its BASELINE.md into a product's UX standard, and that it
     copies the heading, statement and body word for word, which its eval
     case wrote in 1 of 3 runs at 1,654 words. The rule's own words sit in
     BASELINE.md, behind the pointer.

     1670 → 1695 with AFK-12682: a Verify is quoted none of a section's
     prose, so both pass skills' rule-use step says a requirement belongs
     in a rule with its statement and moves one found in prose (about 25
     words in each; improve-ux sat at 1669, and its step 5 gave back three
     by naming the record shorter).

     1695 → 1700 with AFK-12958: do-todo's step 7 has a Do break each
     branch it added, one at a time, before it asks for a Verify, and name
     what it broke and the case that failed (about 40 words).

     1700 holds with AFK-15346, which takes AFK-10641's words out of
     do-todo: it falls to 1,660, but improve-ux and verify sit at 1,700. */
  it("keeps every skill document under 1700 words", () => {
    const sprawling: string[] = [];
    for (const { path, text } of skillDocs()) {
      const count = text.split(/\s+/).filter(Boolean).length;
      if (count > 1700) sprawling.push(`${rel(path)} (${count})`);
    }
    expect(sprawling).toEqual([]);
  });

  /* AFK-4254: a session reads a skill on a Mac and in a cell alike, and a
     cell's workspace is the pod's own copy, with no shared checkout in it.
     do-todo said "keep off the shared checkouts" in both until then. */
  it("names no shared checkout in any skill, and sends a Do to a fresh clone", () => {
    const shared = skillDocs().filter(({ text }) => /shared checkout/i.test(text)).map(({ path }) => rel(path));
    expect(shared).toEqual([]);
    const doTodo = skillDocs().find(({ path }) => path.endsWith("do-todo/SKILL.md"));
    expect(doTodo?.text.replace(/\s+/g, " ")).toContain("a fresh clone of your own to work in, a dev server of your own");
  });

  /* AFK-7695: AFK-9117's clause is what made do-todo's grills graders pass
     in the eval runs (its hold runs in no eval), so a test holds it in step 2. */
  /* AFK-11174: the remote holds its first push the same way (AFK-9598). */
  it("tells a Do that afk refuses its first edit and its first push until a question is on its todo, in step 2", () => {
    const doTodo = skillDocs().find(({ path }) => path.endsWith("do-todo/SKILL.md"));
    const text = doTodo?.text.replace(/\s+/g, " ") ?? "";
    const hold = "afk refuses a Do's first edit, and its first push to afk's remote, until a question is on its todo";
    expect(text).toContain(hold);
    expect(text.indexOf(hold)).toBeGreaterThan(text.indexOf("2. **Grill**"));
    expect(text.indexOf(hold)).toBeLessThan(text.indexOf("3. **Draw it, if it changes screens.**"));
  });

  /* AFK-8927: "Then, if there is a why, say it in the body" let eval Dos
     close on close_todo alone, with no record of what they drove. */
  it("has a Do write its closing body every time, before close_todo", () => {
    const doTodo = skillDocs().find(({ path }) => path.endsWith("do-todo/SKILL.md"));
    const text = doTodo?.text.replace(/\s+/g, " ") ?? "";
    expect(text).toContain("Then, every time, write the body (`update_todo`) before `close_todo`: what landed, how it was proved, and the why");
    expect(text).not.toContain("if there is a why");
  });

  /* AFK-7845: a Do met the Verification standard's floor (afk's typecheck)
     only through its Verify, and three branches failed `types` there in
     three days. The skill names no product's checks, since every product's
     Dos read it, so it sends the Do to the floor its own standard names. */
  it("has a Do run its standard's floor of every proof before it asks for a Verify", () => {
    const doTodo = skillDocs().find(({ path }) => path.endsWith("do-todo/SKILL.md"));
    const text = doTodo?.text.replace(/\s+/g, " ") ?? "";
    const floor =
      "Before you ask for a Verify, or land where there is none, run, on the head you pushed, the floor of every proof your product's Verification standard names, and quote each run in the proof.";
    expect(text).toContain(floor);
    expect(text.indexOf(floor)).toBeLessThan(text.indexOf("`wait_for({ verify })` with that proof"));
  });

  /* AFK-7110: four Dos heard of the shape gate only when their Verify sent
     the change back, and only then asked the architect for the amendment
     a person still had to accept. Step 6 sends them to the architect as
     soon as their plan shows the key. */
  it("has a Do ask the architect for an Architecture amendment as soon as its plan shows the key", () => {
    const doTodo = skillDocs().find(({ path }) => path.endsWith("do-todo/SKILL.md"));
    const text = doTodo?.text.replace(/\s+/g, " ") ?? "";
    const ask =
      "Where your change adds or removes an image, chart, workload or Compose service on a product whose architect is on, ask the architect (`ask_questions`, kind `architecture`) to draft the Architecture amendment as soon as your plan shows it: a person accepts it, and your Verify can't pass the change until then.";
    expect(text).toContain(ask);
    expect(text.indexOf(ask)).toBeLessThan(text.indexOf("7. **Land it**"));
  });

  /* AFK-7266: no scheduled UX pass raised the Inbox's missing divider
     (AFK-4643), since a pass walked only the screens its commits changed.
     A scheduled pass now walks a rotation of the surfaces longest unwalked
     too, held against its siblings, and keeps the rotation in its record. */
  describe("the UX pass's rotation", () => {
    const text = () => skillDocs().find(({ path }) => path.endsWith("improve-ux/SKILL.md"))?.text.replace(/\s+/g, " ") ?? "";

    it("walks the surfaces longest unwalked as well as the changed range, each once in four passes", () => {
      expect(text()).toContain("It covers what changed since the last pass and the surfaces its rotation has due");
      expect(text()).toContain("what the commits since your briefing's *UX pass: last at `<time>`* change");
      expect(text()).toContain("and the quarter of the **Rotation** table longest unwalked, so every surface is walked at least once in four scheduled passes.");
      expect(text()).not.toMatch(/walk only|covers only what changed/);
    });

    it("holds a rotation surface against the patterns its siblings share", () => {
      expect(text()).toContain("Hold each surface to its **siblings** too: a control, layout or pattern they share that it lacks or does another way.");
    });

    /* AFK-13515: the briefing lists a part by heading alone, so the skill says what names the parts a change touches. */
    it("says read_doc with paths names the parts a change touches", () => {
      expect(text()).toContain("a session reads it by part: the core and the parts its change touches, which `read_doc` with `paths` names.");
    });

    it("keeps a Rotation table in the record, carried forward, built on the first pass with every surface unwalked", () => {
      expect(text()).toContain("The table, a row per surface with the date it was last walked, comes forward from the newest record; the first builds it with every surface unwalked.");
      expect(text()).toContain("Woken on the schedule, it carries the **Rotation** table, each surface walked dated today.");
    });

    /* AFK-15054: the pass of 20 Dec 2026 read the screens past staging's
       release from code alone, which never set two siblings side by side.
       A scheduled pass now walks them on main, on a server of its own. */
    const pastRelease = () => skillDocs().find(({ path }) => path.endsWith("improve-ux/PAST-RELEASE.md"))?.text.replace(/\s+/g, " ") ?? "";

    it("sends a scheduled pass to PAST-RELEASE.md for what main carries past its environment's release", () => {
      expect(text()).toContain("and what main carries past its release by [PAST-RELEASE.md](./PAST-RELEASE.md).");
    });

    it("walks what main carries past the release on a server of its own serving main, beside the siblings", () => {
      expect(pastRelease()).toContain("`list_deliveries` names what each delivery target last received.");
      expect(pastRelease()).toContain("`git log <version>..main` lists the commits in your range it lacks.");
      expect(pastRelease()).toContain("serve main on a server of your own in your pod");
      expect(pastRelease()).toContain("each surface beside the sibling screens that draw the same parts.");
    });

    it("walks an environment that follows main, or has no delivered target, as it stands", () => {
      expect(pastRelease()).toContain("Where it names no delivered target for the environment, or the environment follows main, walk the environment as it stands");
    });

    it("stops the server, deletes its home, and reads from code only where the pod can't build, saying why", () => {
      expect(pastRelease()).toContain("stop that server and delete its home and its clone.");
      expect(pastRelease()).toContain("Only where your pod can't build the product, read such a surface from code, and say in the record why.");
    });

    it("marks such a surface walked on main at its commit in the Rotation table", () => {
      expect(pastRelease()).toContain("The record's **Rotation** table marks each such surface *walked on main at ⟨commit⟩*, never *from code*.");
    });
  });
});
