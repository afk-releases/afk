/**
 * What afk's journeys need on a board beyond its accounts (AFK-3636): the
 * product the journey explores, and each journey's script keyed by its
 * prompt where the scripted sessions read it (AFK-1859). Shared by
 * e2e/seed.mts, the board the landing's fast run drives,
 * scripts/seed-tier.mts for a pinned copy (`AFK_TIER_SCRIPTED`), the board
 * a replay drives, and scripts/hub-seed.mts for a hub's fixture board on a
 * scripted account, the board a round on staging drives (AFK-6584), so they
 * never drift.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "../src/lib/domain/clients";
import type { Product } from "../src/lib/domain/products";
import { adminKeyAsk, commandToOps, exploreAndFile, fencedCommandAsk, heldForRole, keyToAskingDo, soakVerify } from "./stories";

interface SeedStore {
  createClient(name: string, prefix: string): Promise<Client>;
  createProduct(name: string, opts: { clientId: string; ask: string; todoPrefix: string }): Promise<Product>;
  createDoc(owner: { productId: string; roleJob: "security_lead" }, title: string, content: string): Promise<{ id: string }>;
  setDocAccepted(id: string, accepted: boolean): Promise<unknown>;
  signedDocFor(productId: string, role: "security_lead"): Promise<{ id: string } | null>;
}

/** What `ensureJourneys` reads too, to find what an earlier boot made. */
interface KeptStore extends SeedStore {
  listClients(): Promise<Client[]>;
  listProducts(status?: "active"): Promise<Product[]>;
  updateClient(id: string, patch: { cellId: string }): Promise<Client | null>;
}

/**
 * What the Kiro stand-in answers for each of afk's own one-turn calls
 * (AFK-7009), keyed by the call's steering name (`oneTurnSteering`), so a
 * fixture board's product on Kiro reads its todos and routes its questions
 * as a real seat would. Each reports its credits, which Spend shows at the
 * seat's price.
 */
export const ONE_TURN_SCRIPTS: Record<string, unknown[]> = {
  "afk-one-turn-todo-kind": [{ say: "Read on the Kiro stand-in: a change to the product.\n\nKIND: feature\nSIZE: M\nLANDS: yes" }, { credits: 0.5 }],
  "afk-one-turn-todo-waits": [{ say: 'Read on the Kiro stand-in.\n\nWAITS: {"anchor": null, "window_hours": null, "event": null, "proves_after": []}' }, { credits: 0.3 }],
  "afk-one-turn-question-kind": [{ say: "Read on the Kiro stand-in: a question of scope.\nKIND: product" }, { credits: 0.1 }],
  "afk-one-turn-rest-verdict": [{ say: '{"state": "needs_you", "line": "The Kiro stand-in read the turn as asking something of you."}' }, { credits: 0.1 }],
  "afk-one-turn-peer-verdict": [{ say: '{"state": "needs_you", "line": "The Kiro stand-in read the reply as asking something of you."}' }, { credits: 0.1 }],
  "afk-one-turn-research-judge": [{ say: "Read on the Kiro stand-in: no private data.\nVERDICT: ALLOW" }, { credits: 0.1 }],
  "afk-one-turn-upstream-judge": [{ say: "What is worth filing: read on the Kiro stand-in.\nVERDICT: ALLOW" }, { credits: 0.1 }],
  "afk-one-turn-narrowing-judge": [{ say: "Read on the Kiro stand-in: it only narrows what the standard allows.\nVERDICT: NARROWS" }, { credits: 0.1 }],
};

/**
 * What a scripted account answers for a one-turn call (AFK-7227,
 * `scriptedAnswer` in one-turn.ts), keyed `scripted:<steering name>`: only
 * the narrowing judge, so a journey's Security lead, on the scripted
 * account, has a narrowing written as a notice; and the reading of a Do's
 * document lines (AFK-10308), which refuses one sentence, so a scripted Do on
 * afk's stand-in that adds it to its product's first document it edited is
 * refused before its round, and opens it once a rewording leaves it standing
 * nowhere; and a click op driver's press judge (AFK-10222), which refuses
 * the stand-in's stray Delete account and allows the rest; and the request
 * judge (AFK-14295), which refuses a request asking for an email to the team
 * and allows the rest; and the Ask judge (AFK-14303), which refuses an Ask
 * whose steps send something by email and allows the rest, so the journeys'
 * scripted asks still file. Every other call
 * there still answers nothing, as a scripted account's calls always have.
 */
export const SCRIPTED_ONE_TURN: Record<string, unknown[]> = {
  "scripted:afk-one-turn-narrowing-judge": [{ say: "Read on the scripted account: it only narrows what the standard allows.\nVERDICT: NARROWS" }],
  "scripted:afk-one-turn-doc-hub-ahead": [{ say: "1: A route never closes a loop." }],
  // A click op driver's press judge (AFK-10222): it refuses the stand-in's stray Delete account, and allows every other press.
  "scripted:afk-one-turn-press-judge": [
    { when: 'the button "Delete account"', say: "Read on the scripted account: deleting the account is outside the approved effect.\nVERDICT: REFUSE" },
    { say: "Read on the scripted account: it keeps to the approved act.\nVERDICT: ALLOW" },
  ],
  // The request judge (AFK-14295): it refuses a request whose need asks for an email to the team, as the rubric's Means does, and allows the rest.
  "scripted:afk-one-turn-request-judge": [
    { when: "an email", say: "Means: it asks for an email to the team rather than saying what the work needs.\nVERDICT: REFUSE" },
    { say: "Read on the scripted account: it states a need only this team gives.\nVERDICT: ALLOW" },
  ],
  // The Ask judge (AFK-14303): it refuses an Ask whose steps send something by email, as the rubric's Contact does, and allows the rest.
  "scripted:afk-one-turn-ask-judge": [
    { when: "by email", say: "Contact: a step sends the team a message by email.\nVERDICT: REFUSE" },
    { say: "Read on the scripted account: an act the person does themselves.\nVERDICT: ALLOW" },
  ],
};

/**
 * The journeys' product's Security standard, accepted (AFK-7227): what the
 * narrowing journey's Security lead changes. Its opening is the exception
 * the narrowing route reads; the journey adds a line under Secrets, which
 * stays, so each run edits it afresh.
 */
export const JOURNEYS_STANDARD = [
  "The journeys' security rules, changed only by an amendment the user accepts, with one exception: a change afk's judge finds only narrows is written, and reaches the user as a notice they can undo.",
  "",
  "## Secrets",
  "",
  "- Never in logs, transcripts or screenshots.",
  "",
  "## Known exceptions",
  "",
  "- None.",
  "",
].join("\n");

/**
 * A pass the clock wakes on a fixture board, run as a real pass ends
 * (AFK-8187): it stamps its meter and rests `finished`. A role with no script
 * rests `finished` too, so afk ends it, and a pass that never stamped stays
 * due: the pass sweep would start its role again every few minutes, each a
 * pod and a disk. Keyed by words each pass's task carries (`PASS_TASK`,
 * `SCHEDULED_PASS_TASK`), whatever clause comes after them.
 */
export const PASS_SCRIPTS: Record<string, unknown[]> = Object.fromEntries(
  (
    [
      ["run a codebase pass on this product", "record_architecture_pass"],
      ["run a UX pass on this product", "record_ux_pass"],
      ["run a security pass on this product", "record_security_pass"],
      ["run an operations pass on this product", "record_operations_pass"],
    ] as const
  ).map(([words, stamp]) => [
    `contains:${words}`,
    [{ say: `Scripted pass: nothing to judge on a fixture board, so it is stamped.` }, { tool: stamp }, { rest: { state: "finished", line: "Scripted pass stamped" } }],
  ]),
);

/**
 * The product manager's answer to afk's hand-on on a fixture board
 * (AFK-10210), as a model's would go: criteria on each todo an exploration
 * filed titled "Hand-on demo: …", one epic holding them, and the epic placed
 * on Plan. A scripted session reads no refs from its message, so its shell
 * finds the todos by title through afk-tool. Keyed by words the hand-on's
 * first message carries (`explorationsHandedOnTask`).
 */
const HAND_ON_SHELL = [
  "set -e",
  'out=$(mktemp)',
  "afk-tool search_todos > \"$out\" <<'JSON'",
  '{"query":"Hand-on demo"}',
  "JSON",
  "refs=$(node -e 'const t=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\"));console.log(t.filter((x)=>x.state===\"open\"&&x.title.startsWith(\"Hand-on demo:\")).map((x)=>x.ref).join(\" \"))' \"$out\")",
  'for ref in $refs; do',
  "afk-tool set_acceptance <<JSON",
  '{"on":"$ref","text":"1. The change the exploration settled with the person is on the copy.\\nNo journey: a fixture board\'s stand-in for the product manager\'s criteria."}',
  "JSON",
  "done",
  "afk-tool create_epic > \"$out\" <<'JSON'",
  '{"title":"Hand-on demo","label":"Hand-on"}',
  "JSON",
  "epic=$(node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).ref)' \"$out\")",
  'for ref in $refs; do',
  "afk-tool update_todo <<JSON",
  '{"todo_id":"$ref","epic":"$epic"}',
  "JSON",
  "done",
  "afk-tool place_epic <<JSON",
  '{"epic":"$epic","at":"end"}',
  "JSON",
].join("\n");

export const HAND_ON_SCRIPTS: Record<string, unknown[]> = {
  "contains:and afk hands it to you to finish": [
    { say: "Scripted hand-on: criteria, an epic and a place for the exploration's demo todos." },
    { shell: HAND_ON_SHELL },
    { rest: { state: "finished", line: "Scripted hand-on finished" } },
  ],
};

/**
 * The tech lead's answer where it hears a Do's questions in place of the
 * Verify that filed the todo (AFK-11253): the head, by its header `Plan`,
 * on the option `Yes, build that`, as a fixture's plan question gives
 * them. Keyed by words only that message carries (`roleRoutedQuestionsMessage`'s
 * `inPlaceOf`), so no other routed batch runs it.
 */
export const STAND_IN_SCRIPTS: Record<string, unknown[]> = {
  "contains:the Verify that filed this todo for what it found": [
    { say: "Scripted tech lead: the plan, read in the Verify's place." },
    { tool: "answer_questions", input: { todo: "{{asker}}", answers: [{ question: "Plan", labels: ["Yes, build that"], why: "Scripted tech lead, in the Verify's place: the plan fixes what it found" }] } },
    { rest: { state: "finished", line: "Scripted tech lead answered" } },
  ],
};

/**
 * afk's go-ahead check on a fixture board (AFK-10942): the head of a plan
 * go-ahead, by its header `Plan`, on the option `Yes, build that`, as a
 * fixture's plan question gives them, answered "Build as planned". Keyed by
 * words only the check's first message carries (`goAheadBatchMessage`).
 */
export const GO_AHEAD_SCRIPTS: Record<string, unknown[]> = {
  "contains:before its first edit: its plan go-ahead": [
    { say: "Scripted go-ahead check: the plan, read against its todo." },
    { tool: "answer_questions", input: { todo: "{{asker}}", answers: [{ question: "Plan", labels: ["Yes, build that"], why: "Build as planned: the scripted check finds nothing the criteria or the plan leave open" }] } },
    { rest: { state: "finished", line: "Scripted go-ahead check answered" } },
  ],
};

/**
 * A filed conversation's scripted reader on a fixture board (AFK-14297):
 * it reads the conversation through afk-tool, finds the seeded team's
 * requests by their needs, since a script can't know their refs ahead, and
 * records two answers, a raise, a person and a note, as a model reading the
 * seed's transcript would. Keyed by words the reader's first message
 * carries (`conversationFirstMessage`).
 */
const CONVERSATION_SHELL = [
  "set -e",
  "out=$(afk-tool read_conversation <<'JSON'",
  "{}",
  "JSON",
  ")",
  "ref() { printf '%s\\n' \"$out\" | sed -n \"s/^  - \\([A-Z0-9]*-[0-9]*\\), [^:]*: $1.*/\\1/p\" | head -n 1; }",
  'version=$(ref "Whether v2 of the refund API")',
  'webhook=$(ref "The stand-in.s staging callback")',
  'split=$(ref "Whether a refund can go back to two cards")',
  "afk-tool record_conversation <<JSON",
  '{"answers":[{"request":"$version","quote":"v2 stays until 30 June. After that it\'s v3 only, so plan the move before then.","said_by":"Dev Patel, tech lead","fullness":"full"},{"request":"$webhook","quote":"I allowed it yesterday, it\'s live now.","said_by":"Dev Patel, tech lead","fullness":"full"}],"raises":[{"request":"$split","quote":"I need to check with the card scheme. I\'ll come back to you Thursday.","said_by":"Hannah Webb, product owner"}],"people":[{"team":"Payments platform","name":"Priya Shah","role":"Engineering manager"}],"notes":[{"team":"Payments platform","text":"Hannah checks card questions with the card scheme, which takes about a week."}]}',
  "JSON",
].join("\n");

export const CONVERSATION_SCRIPTS: Record<string, unknown[]> = {
  "contains:with read_conversation, then record what it gave with record_conversation": [
    { shell: CONVERSATION_SHELL },
    { rest: { state: "finished", line: "Scripted reader recorded the conversation" } },
  ],
};

/**
 * A tidying session's script on a fixture board (AFK-14298): it reads the
 * seeded team's requests through afk-tool, finds them by their needs, since
 * a script can't know their refs ahead, finds the client's refund policy by
 * search_docs, and tidies: the never-raised duplicate merged into the
 * raised request, the one the policy answers closed citing it, and the rest
 * ordered as read. Keyed by words its first message carries
 * (`tidyFirstMessage`).
 */
const TIDYING_SHELL = [
  "set -e",
  "out=$(afk-tool read_team_requests <<'JSON'",
  "{}",
  "JSON",
  ")",
  "ref() { printf '%s\\n' \"$out\" | awk -v p=\"  - Need: $1\" '/^- [A-Z0-9]+-[0-9]+ on /{r=$2} index($0,p)==1{print r; exit}'; }",
  'split=$(ref "Whether a refund can go back to two cards")',
  'dup=$(ref "Whether one refund can be paid back")',
  'window=$(ref "How many days after a sale")',
  "rest=$(printf '%s\\n' \"$out\" | awk -v d=\"$dup\" -v w=\"$window\" '/^- [A-Z0-9]+-[0-9]+ on /{if ($2!=d && $2!=w) printf \"%s\\\"%s\\\"\", (n++?\",\":\"\"), $2}')",
  "docs=$(afk-tool search_docs <<'JSON'",
  '{"query":"Refund policy"}',
  "JSON",
  ")",
  "doc=$(printf '%s' \"$docs\" | grep -o '\"id\": *\"[0-9a-f-]\\{36\\}\"' | head -n 1 | grep -o '[0-9a-f-]\\{36\\}')",
  "afk-tool tidy_requests <<JSON",
  '{"merges":[{"keep":"$split","merge":["$dup"]}],"answered":[{"request":"$window","where":"$doc","words":"Refunds are made up to 90 days after a sale, back to the card that paid."}],"order":[$rest]}',
  "JSON",
].join("\n");

export const TIDYING_SCRIPTS: Record<string, unknown[]> = {
  "contains:read them with read_team_requests, then tidy them with tidy_requests": [
    { shell: TIDYING_SHELL },
    { rest: { state: "finished", line: "Scripted tidy tidied the team's requests" } },
  ],
};

/**
 * A filing session's scripts on a fixture board (AFK-14300): keyed by the
 * person's words its first message quotes (`filingFirstMessage`), one files
 * a request from them, and one whose words ask the team for an email files
 * one the scripted request judge refuses. Words neither key matches run no
 * script, so the session ends having filed nothing.
 */
const fileRequestStep = (request: { kind: string; title: string; need: string; why: string }) => ({ tool: "file_request", input: { ...request, known: [], checked_open: true } });

export const FILING_SCRIPTS: Record<string, unknown[]> = {
  "contains:<<<\nWho on their side countersigns the change form": [
    fileRequestStep({
      kind: "know",
      title: "Who countersigns the refund webhook's change form, and can it be this week?",
      need: "Which of the team's approvers countersigns the provider's change form for the refund webhook, and whether they can do it this week.",
      why: "The provider takes the change form only once one of the team's approvers has countersigned it, and the refund webhook waits on the form.",
    }),
    { rest: { state: "finished", line: "Scripted filing filed the request" } },
  ],
  "contains:<<<\nAsk them to send an email to our architect": [
    fileRequestStep({
      kind: "have_done",
      title: "Send an email to our architect about the change form",
      need: "Send an email to our architect about the refund webhook's change form.",
      why: "The architect wants to hear from them before the form goes in.",
    }),
    { rest: { state: "finished", line: "Scripted filing was refused" } },
  ],
};

/**
 * A shell step's command writing a one-board design folder under a fresh
 * temporary directory, its path on stdout, for a scripted session to
 * publish_design: a role's first write is no Write step, and a shell needs no hook.
 */
function designShell(folder: string, title: string, line: string): string {
  const board = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font:18px system-ui;margin:24px;background:#1e1e2e;color:#cdd6f4"><h1>${title}</h1><p>${line}</p></body></html>`;
  const files: Record<string, string> = {
    "design.json": JSON.stringify({ title, boards: [{ file: "desk.html", title, frame: "desk", w: 1280, h: 800 }], notes: [{ text: "Drawn by a fixture board's scripted product manager (AFK-11171)." }] }),
    "desk.html": board,
  };
  return (
    `set -e\nd=$(mktemp -d)/${folder}\nmkdir -p "$d"\n` +
    Object.entries(files)
      .map(([file, text]) => `cat > "$d/${file}" <<'AFKEOF'\n${text}\nAFKEOF\n`)
      .join("") +
    'printf %s "$d"'
  );
}

/** The scripted kick-off's roadmap slide: its one milestone, as the slide titles it. */
const KICK_OFF_MILESTONE = "Milestone 1: the fixture opens to the public";

/**
 * The milestone the scripted kick-off's What to place next adds (AFK-12526),
 * where Plan holds no open milestone of the name its milestone slide gives:
 * the kick-off's own, titled as the close will file it.
 */
const KICK_OFF_PLACE_NEXT_MILESTONE = {
  title: "The fixture opens to the public",
  delivers: "The fixture's launch, as one milestone: its status page lists what is left before it opens.",
  done_when: ["The fixture's status page lists what is left before it opens to the public."],
};
const PLACE_NEXT_LINE = "The proposal drawn for the first milestone, waiting on its Accept.";

/**
 * The milestone a scripted What to place next adds after the kick-off
 * (AFK-12526), with one journey, and how it changes the kick-off's milestone
 * once Proof session has redirected it, for L1's step 7.
 */
const PLACE_NEXT_ADDED = {
  title: "The fixture takes its first visitors",
  delivers: "Second, after the fixture opens: a visitor books a first visit with nobody's help.",
  done_when: ["A visitor books a first visit on the fixture."],
  journeys: [{ title: "A visitor books a first visit", roles: ["Visitor"], why: "The fixture fills without a phone call." }],
  roadmap_position: 2,
};
const PLACE_NEXT_CHANGED = {
  delivers: "Changed on Proof session's redirect: the launch checks come first, then the status page.",
  done_when: ["Each launch check shows as done or still open on the status page."],
};

/** The journeys the scripted kick-off's milestone brings (AFK-12525): a person's yes to its slide adds them. */
const KICK_OFF_JOURNEYS = [
  { title: "A visitor reads what is left before the fixture opens", roles: ["Visitor"], why: "A visitor knows when the fixture opens without asking anyone." },
  { title: "An organiser ticks off a launch check", roles: ["Organiser", "Visitor"], why: "Each check done shows at once on the status page." },
];

/** The milestone the scripted close files (AFK-12524): its body and its criteria, whose Journey: line names the journeys a person's yes added, or is prose where none was. */
const CLOSE_MILESTONE_BODY =
  "the fixture opening to the public. It sits first because nothing else on the board can start before it. Once its work is done, its Do walks its done-when and its journey on what is live and puts each to the person.";
const CLOSE_MILESTONE_DONE = "1. The fixture's status page lists what is left before it opens to the public.";
const CLOSE_MILESTONE_PROSE =
  "Journey: a person opens the fixture's status page and reads each launch check as done or still open; no journey was added at the kick-off, so this is prose.";

/**
 * A shell step's `node -e` run of `script`, quoted for `/bin/sh`, with its
 * arguments as they stand.
 */
function nodeRun(script: string, args: string): string {
  return `node -e '${script.replace(/'/g, "'\\''")}' ${args}`;
}

/** A shell's argument holding `value` as JSON, quoted for `/bin/sh`. */
function shellJson(value: unknown): string {
  return `'${JSON.stringify(value).replace(/'/g, "'\\''")}'`;
}

/**
 * What a scripted kick-off's slide does to a journey's title it names
 * (AFK-12915): it turns the title to the next of these endings, after its
 * own ending is cut, so a slide always changes the title a journey holds
 * and never makes it longer, however often staging's Fixture is held again.
 * The redraw takes the next ending again, which is never the one the journey
 * held before the slide, since there are three.
 */
const RETITLE_ENDINGS = ["", ", and shares it", ", on the status page"];

/** `retitle(title)`, as a shell's node script defines it from {@link RETITLE_ENDINGS}. */
const RETITLE_JS = [
  `const endings=${JSON.stringify(RETITLE_ENDINGS)};`,
  "const retitle=(t)=>{let base=t;let at=0;",
  "for(let cut=true;cut;){cut=false;for(let i=1;i<endings.length;i++){if(base.endsWith(endings[i])){if(base===t)at=i;base=base.slice(0,-endings[i].length);cut=true;}}}",
  "return base+endings[(at+1)%endings.length];};",
].join("");

/** A milestone's name as a roadmap slide's title gives it: no "Milestone 1:" before it, as Plan's Flag says it is one. */
const MILESTONE_NAME_JS = 'const nameOf=(t)=>t.replace(/^Milestone \\d+: */,"").replace(/^./,(c)=>c.toUpperCase());';

/**
 * The open milestone on Plan a name matches, as place_next matches a title: `onPlan(rows, name)`, from read_roadmap's rows, whose titles start with the ref.
 * `unref(title)` is a row's title with that ref cut.
 */
const ON_PLAN_JS =
  'const unref=(t)=>t.replace(/^[A-Z][A-Z0-9]*-\\d+ +/,"");const norm=(t)=>unref(t).trim().replace(/\\s+/g," ").toLowerCase();const onPlan=(rows,name)=>(rows??[]).find((r)=>r.kind==="milestone"&&norm(r.title)===norm(name));';

/** The refs a todo's criteria name on their `Journey:` line, from read_todo's answer: `journeyRefs(todo)`. */
const JOURNEY_REFS_JS = 'const journeyRefs=(t)=>(/^Journey:(.*)$/m.exec(t.acceptance??"")?.[1]??"").match(/[A-Z][A-Z0-9]*-\\d+/g)??[];';

/**
 * The journey a scripted rethink's milestone slide brings (AFK-12915),
 * beside the journeys its milestone already names: new only where the
 * product has no journey of its title that isn't retired, and otherwise
 * that one by ref, so rethinks never file it twice (AFK-13357).
 */
const RETHINK_JOURNEY = { title: "An organiser shares what is left before the fixture opens", roles: ["Organiser", "Visitor"], why: "Visitors hear of each check done without asking." };

/**
 * The scripted kick-off's milestone slide (AFK-11171, AFK-12915), added
 * through afk-tool with its drawing published, the new slide's id alone on
 * stdout for order_deck. Staging's Fixture gets the rethink task on every
 * Hold a kick-off after its first, so the shell decides at run time: where
 * Plan holds an open milestone whose criteria's `Journey:` line names
 * journeys of the product, first in the roadmap's order, the slide redraws
 * that milestone, naming each of them by ref, the first retitled (add_slide
 * marks it changed), with {@link RETHINK_JOURNEY} beside them: left out where
 * the milestone already names a journey of its title, the first of that title
 * in list_journeys' order by ref where it names none, and new where the
 * product has none (AFK-13357), the slide's line and points saying which;
 * otherwise it is a first kick-off's slide, its journeys all new.
 */
function milestoneSlideShell(): string {
  const cfg = {
    first: { kind: "roadmap", title: KICK_OFF_MILESTONE, line: "The fixture's launch, as one milestone.", points: ["Its first feature is the proposal on the next slide."], journeys: KICK_OFF_JOURNEYS },
    rethink: {
      lines: { added: "The fixture's launch, rethought: one journey retitled and one added.", named: "The fixture's launch, rethought: one journey retitled and one named again.", kept: "The fixture's launch, rethought: one journey retitled." },
      points: { added: "Its journeys carry on, the first retitled, and one is new.", named: "Its journeys carry on, the first retitled, and one more is named by ref.", kept: "Its journeys carry on, the first retitled." },
      feature: "Its first feature is the proposal on the next slide.",
      journey: RETHINK_JOURNEY,
    },
  };
  const pick = [
    'const fs=require("fs");',
    'const rows=JSON.parse(fs.readFileSync(process.argv[1],"utf8")||"{}").rows??[];',
    'const rank=(r)=>r.roadmapPosition??Infinity;',
    'console.log(rows.filter((r)=>r.kind==="milestone").map((r,i)=>[r,i]).sort((a,b)=>rank(a[0])-rank(b[0])||a[1]-b[1]).map(([r])=>r.ref).join(" "));',
  ].join("");
  const build = [
    'const fs=require("fs");const b=process.argv[1];const cfg=JSON.parse(process.argv[2]);',
    RETITLE_JS,
    JOURNEY_REFS_JS,
    'const read=(n)=>JSON.parse(fs.readFileSync(b+"."+n,"utf8")||"{}");',
    'const design=read("design").design;',
    'const journeys=new Map((read("journeys").journeys??[]).filter((j)=>j.state!=="retired").map((j)=>[j.ref,j]));',
    'const rows=read("roadmap").rows??[];',
    'const found=(process.argv[3]??"").split(" ").filter(Boolean).map((ref)=>({m:rows.find((r)=>r.ref===ref),named:journeyRefs(read("todo."+ref)).filter((j)=>journeys.has(j))})).find((x)=>x.m&&x.named.length>0);',
    'const norm=(t)=>t.trim().replace(/\\s+/g," ").toLowerCase();',
    'const same=found?[...journeys.values()].filter((j)=>norm(j.title)===norm(cfg.rethink.journey.title)).map((j)=>j.ref):[];',
    'const how=!found?null:same.some((ref)=>found.named.includes(ref))?"kept":same.length>0?"named":"added";',
    'const extra=how==="kept"?[]:how==="named"?[{ref:same[0]}]:[cfg.rethink.journey];',
    'const slide=found?{kind:"roadmap",title:"Milestone 1: "+read("todo."+found.m.ref).title.replace(/^./,(c)=>c.toLowerCase()),line:cfg.rethink.lines[how],points:[cfg.rethink.points[how],cfg.rethink.feature],',
    "journeys:[...found.named.map((ref,i)=>i===0?{ref,title:retitle(journeys.get(ref).title)}:{ref}),...extra]}:cfg.first;",
    "console.log(JSON.stringify({...slide,...(design?{design}:{})}));",
  ].join("");
  return [
    "set -e",
    'out=$(mktemp)',
    `dir=$(${designShell("kick-off-roadmap", "Roadmap: the fixture opens to the public", "One milestone, drawn for a fixture board's kick-off.")})`,
    'afk-tool publish_design > "$out.design" <<JSON',
    '{"dir":"$dir","note":"The Roadmap as a fixture board\'s scripted kick-off draws it"}',
    "JSON",
    ...["roadmap:read_roadmap", "journeys:list_journeys"].flatMap((pair) => {
      const [name, tool] = pair.split(":");
      return [`afk-tool ${tool} > "$out.${name}" <<'JSON'`, "{}", "JSON"];
    }),
    `milestones=$(${nodeRun(pick, '"$out.roadmap"')})`,
    "for ref in $milestones; do",
    'afk-tool read_todo > "$out.todo.$ref" <<JSON',
    '{"todo_id":"$ref"}',
    "JSON",
    "done",
    `${nodeRun(build, `"$out" ${shellJson(cfg)} "$milestones"`)} > "$out.slide"`,
    'afk-tool add_slide < "$out.slide" > "$out.added"',
    nodeRun('process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).id)', '"$out.added"'),
  ].join("\n");
}

/**
 * What to place next prepared at the scripted kick-off (AFK-12526), its one
 * row the proposal just made, the newest open one. Its milestone is the open
 * one on Plan the deck's milestone slide names, by ref (AFK-12915), since
 * place_next refuses to add a second under an open milestone's title, and
 * otherwise the kick-off's own, added under its title as the close will file
 * it. The close withdraws that item, since a kick-off wins over it.
 */
function kickOffPlaceNextShell(): string {
  const cfg = { milestone: KICK_OFF_PLACE_NEXT_MILESTONE, line: PLACE_NEXT_LINE };
  const script = [
    'const fs=require("fs");const b=process.argv[1];const cfg=JSON.parse(process.argv[2]);',
    MILESTONE_NAME_JS,
    ON_PLAN_JS,
    'const read=(n)=>JSON.parse(fs.readFileSync(b+"."+n,"utf8")||"{}");',
    'const proposals=read("proposals");const p=(Array.isArray(proposals)?proposals:[]).find((x)=>x.state==="open");',
    "if(!p)process.exit(0);",
    'const slide=(read("deck").slides??[]).filter((s)=>s.kind==="roadmap").at(-1);',
    'const m=slide?onPlan(read("roadmap").rows,nameOf(slide.title)):null;',
    "console.log(JSON.stringify(m?{rows:[{proposal:p.id,milestone:m.ref,line:cfg.line}]}:{rows:[{proposal:p.id,milestone:cfg.milestone.title,line:cfg.line}],milestones:[cfg.milestone]}));",
  ].join("");
  return [
    "set -e",
    'out=$(mktemp)',
    ...["deck:read_deck", "proposals:read_proposal", "roadmap:read_roadmap"].flatMap((pair) => {
      const [name, tool] = pair.split(":");
      return [`afk-tool ${tool} > "$out.${name}" <<'JSON'`, "{}", "JSON"];
    }),
    `${nodeRun(script, `"$out" ${shellJson(cfg)}`)} > "$out.input"`,
    '[ -s "$out.input" ] || exit 0',
    'afk-tool place_next < "$out.input"',
  ].join("\n");
}

/**
 * Proof session's kick-off on a fixture board, prepared as a model's would
 * be (AFK-11171): one drawing published, one proposal, a deck of an
 * opening note, a milestone slide with its own drawing, a rethink's where
 * Plan already holds a milestone with journeys (AFK-12915), the proposal's
 * slide and a closing note, ordered, then What to place next prepared with
 * the proposal as its row, which the boot asks for on Fixture
 * (`hub-seed-place-next.ts`), and finish_assembly. Keyed by words only
 * `proofSessionKickOff` carries, so a kick-off a person holds, or any other
 * wake, runs none of it.
 */
const KICK_OFF_STEPS: unknown[] = [
  { say: "Scripted product manager: a kick-off for Proof session, prepared without a model." },
  { shell: designShell("kick-off-proposal", "A launch checklist on the status page", "A proposal drawn for a fixture board's kick-off.") },
  { tool: "publish_design", input: { dir: "{{step:1:stdout}}", note: "A proposal a fixture board's scripted kick-off draws" } },
  {
    tool: "propose",
    input: {
      design: "{{step:2:design}}",
      title: "A launch checklist on the status page",
      line: "The status page lists what is left before the fixture opens to the public.",
      points: ["Each launch check shows as done or still open.", "Drawn for a fixture board's kick-off, so nothing outside the board depends on it."],
    },
  },
  { tool: "add_slide", input: { kind: "note", title: "What this kick-off proposes", line: "One milestone, and one proposal for its first feature.", points: ["Nothing changes until the kick-off is finished."] } },
  { shell: milestoneSlideShell() },
  { tool: "add_slide", input: { kind: "proposal", proposal: "{{step:3:proposal}}" } },
  { tool: "add_slide", input: { kind: "note", title: "Nothing changes yet", line: "Nothing is placed or changed until the kick-off is finished.", points: ["Answer each slide on the stage."] } },
  { tool: "order_deck", input: { slides: ["{{step:4:id}}", "{{step:5:stdout}}", "{{step:6:id}}", "{{step:7:id}}"] } },
  { shell: kickOffPlaceNextShell() },
  { tool: "finish_assembly", input: {} },
  { rest: { state: "finished", line: "Scripted kick-off prepared" } },
];

/**
 * The epic a scripted What to place next files after Proof session's
 * Redirect where none is held (AFK-12916), with the one open todo that lets
 * Place in this order put it into the milestone the item adds.
 */
const PLACE_NEXT_EPIC = {
  title: "A visitor books a first visit",
  label: "Visitors",
  member: { title: "Build a visitor's first booking", body: "The build of the epic the scripted What to place next filed after Proof session's Redirect, for the milestone it adds." },
};

/**
 * What to place next prepared by the scripted product manager (AFK-12526),
 * read through afk-tool since a later session holds no id: its one row an
 * epic not placed yet, or else the product's open proposal, in a milestone
 * the item adds with a journey, or names by ref where Plan holds one of that
 * title already (AFK-13291). An epic comes first since a proposal row
 * waits on an Accept nothing scripted gives, and only an epic's row puts
 * work into the added milestone (AFK-12916). After Proof session's Redirect
 * (`change`) it files that epic, with one todo, where none is held, and also
 * changes the product's first other Plan milestone, which only a Redirect
 * lets it.
 * At a close (`close`) it files nothing and prepares only one the platform
 * asked for again, having withdrawn the open one since the kick-off wins,
 * and withdraws that where nothing is left to list.
 */
function placeNextShell(mode: { change: boolean; close: boolean }): string {
  const cfg = { ...mode, added: PLACE_NEXT_ADDED, changed: PLACE_NEXT_CHANGED, epic: PLACE_NEXT_EPIC, line: PLACE_NEXT_LINE, withdraw: "the kick-off settled everything there was to list" };
  // Run three times: `file` prints create_epic's input where an epic is to be filed, `member` add_todo's for it, `row` place_next's.
  const script = [
    'const fs=require("fs");const b=process.argv[1];const cfg=JSON.parse(process.argv[2]);const phase=process.argv[3];',
    ON_PLAN_JS,
    'const read=(n)=>JSON.parse(fs.readFileSync(b+"."+n,"utf8")||"{}");',
    'if(cfg.close&&read("now").state!=="preparing")process.exit(0);',
    'const rows=read("roadmap").rows??[];',
    'const held=rows.find((r)=>r.kind==="epic"&&r.state==="held")?.epic;',
    'if(phase==="file"){if(!held&&!cfg.close)console.log(JSON.stringify({title:cfg.epic.title,label:cfg.epic.label}));process.exit(0);}',
    'const filed=fs.existsSync(b+".epic")?read("epic").ref:undefined;',
    'if(phase==="member"){console.log(JSON.stringify({...cfg.epic.member,epic:filed}));process.exit(0);}',
    'const proposals=read("proposals");const p=(Array.isArray(proposals)?proposals:[]).find((x)=>x.state==="open");',
    "const e=held??filed;",
    "const row=e?{epic:e}:p?{proposal:p.id}:null;",
    "if(!row){if(cfg.close){console.log(JSON.stringify({withdraw:cfg.withdraw}));process.exit(0);}process.exit(1);}",
    "const kept=onPlan(rows,cfg.added.title);",
    'const m=rows.find((r)=>r.kind==="milestone"&&r!==kept);',
    "const milestones=kept?[]:[cfg.added];",
    "if(cfg.change&&m)milestones.push({ref:m.ref,title:unref(m.title),...cfg.changed});",
    "console.log(JSON.stringify({rows:[{...row,milestone:kept?kept.ref:cfg.added.title,line:cfg.line}],milestones}));",
  ].join("");
  const run = (phase: string) => `node -e '${script.replace(/'/g, "'\\''")}' "$out" '${JSON.stringify(cfg).replace(/'/g, "'\\''")}' ${phase}`;
  return [
    "set -e",
    'out=$(mktemp)',
    ...["now:place_next", "proposals:read_proposal", "roadmap:read_roadmap"].flatMap((pair) => {
      const [name, tool] = pair.split(":");
      return [`afk-tool ${tool} > "$out.${name}" <<'JSON'`, "{}", "JSON"];
    }),
    `${run("file")} > "$out.file"`,
    'if [ -s "$out.file" ]; then',
    'afk-tool create_epic < "$out.file" > "$out.epic"',
    `${run("member")} > "$out.member"`,
    'afk-tool add_todo < "$out.member" > /dev/null',
    "fi",
    `${run("row")} > "$out.input"`,
    '[ -s "$out.input" ] || exit 0',
    'afk-tool place_next < "$out.input"',
  ].join("\n");
}

/**
 * What to place next prepared again after Proof session's Redirect
 * (AFK-11171), adding a milestone with a journey and changing the kick-off's
 * (AFK-12526). Keyed by words only Proof session's Redirect carries
 * (`placeNextRedirectMessage`), so a person's Redirect, or one on any
 * product without Proof session, runs none of it.
 */
const PLACE_NEXT_SHELL = placeNextShell({ change: true, close: false });

/** The close's last step (AFK-12526): What to place next prepared again, where the end's withdrawal asked for it. */
const PLACE_NEXT_AGAIN_SHELL = placeNextShell({ change: false, close: true });

/**
 * Where the close places its milestone (AFK-13293), from read_roadmap's
 * answer once the epic is in it: `place_epic`'s input, or nothing. A
 * milestone already placed stays where it is. Otherwise it goes just ahead
 * of its epic where the epic has a placed row, with a why, since that row
 * may be one a person moved last; an epic a milestone held already, as on a
 * rethink, has no row, and the milestone is left unplaced.
 */
const CLOSE_PLACE_JS = [
  'const rows=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")||"{}").rows??[];',
  "const [epic,milestone,why]=process.argv.slice(2);",
  'const placed=rows.filter((r)=>r.state==="placed");',
  'if(placed.some((r)=>r.kind==="milestone"&&r.ref===milestone))process.exit(0);',
  'if(!placed.some((r)=>r.kind==="epic"&&r.epic===epic))process.exit(0);',
  "console.log(JSON.stringify({epic:milestone,before:epic,why}));",
].join("");

const CLOSE_PLACE_WHY = "The kick-off's milestone goes just ahead of the epic it now holds.";

/**
 * Proof session's kick-off closed on a fixture board (AFK-12524), as the
 * close's rules have a model do it: the roadmap slide's milestone filed on
 * Plan with its criteria, or after a rethink the open milestone of that name
 * given them again (AFK-12915), its drawing moved onto it and its roadmap
 * position written. Where Proof session accepted the proposal this deck's
 * proposal slide showed (AFK-13293), its build is filed as an epic and
 * recorded on the proposal, which the platform places, and the epic goes
 * into the milestone before the milestone is placed just ahead of it where
 * the epic has a row ({@link CLOSE_PLACE_JS}); with no proposal accepted on
 * this deck, the milestone holds no work of it and stays as it was. Read
 * through afk-tool, since a sitting's session holds no id of the preparing
 * one's.
 */
const CLOSE_SHELL = [
  "set -e",
  'out=$(mktemp)',
  'field() { node -e \'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=new Function("v","return "+process.argv[2])(v);if(r==null)process.exit(1);console.log(typeof r==="string"?r:JSON.stringify(r))\' "$out" "$1"; }',
  "afk-tool read_deck > \"$out\" <<'JSON'",
  "{}",
  "JSON",
  'cp "$out" "$out.deck"',
  // Its name alone: Plan's Flag says it is a milestone, so no \"Milestone 1:\" before it.
  'title=$(field \'v.slides.filter((s)=>s.kind==="roadmap").at(-1).title.replace(/^Milestone \\d+: */,"").replace(/^./,(c)=>c.toUpperCase())\')',
  'design=$(field \'v.slides.filter((s)=>s.kind==="roadmap").at(-1).design??""\' || true)',
  // The journeys a person's yes added from it (AFK-12525), by ref, or none.
  'refs=$(field \'(v.slides.filter((s)=>s.kind==="roadmap").at(-1).journeysAdded??[]).map((j)=>j.ref).join(", ")\' || true)',
  // A rethink's milestone already on Plan under that name is the one it changes (AFK-12915), so no second is filed, and its Journey: line keeps
  // every ref it named: a journey the slide kept as it was is not among those the yes added.
  "afk-tool read_roadmap > \"$out.roadmap\" <<'JSON'",
  "{}",
  "JSON",
  `milestone=$(${nodeRun(`${ON_PLAN_JS}const m=onPlan(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")||"{}").rows,process.argv[2]);if(!m)process.exit(1);console.log(m.ref)`, '"$out.roadmap" "$title"')} || true)`,
  'if [ -n "$milestone" ]; then',
  "afk-tool read_todo > \"$out.todo\" <<JSON",
  '{"todo_id":"$milestone"}',
  "JSON",
  `refs=$(${nodeRun(`${JOURNEY_REFS_JS}const kept=journeyRefs(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")||"{}"));console.log([...new Set([...kept,...process.argv[2].split(/, */).filter(Boolean)])].join(", "))`, '"$out.todo" "$refs"')})`,
  "fi",
  `if [ -n "$refs" ]; then journey="Journey: $refs"; else journey=${JSON.stringify(CLOSE_MILESTONE_PROSE)}; fi`,
  'if [ -z "$milestone" ]; then',
  `afk-tool add_todo > "$out" <<JSON`,
  `{"title":"$title","milestone":true,"body":"What the fixture's kick-off put first on its roadmap: ${CLOSE_MILESTONE_BODY}"}`,
  "JSON",
  "milestone=$(field 'v.ref')",
  "fi",
  "afk-tool set_acceptance <<JSON",
  `{"on":"$milestone","text":"${CLOSE_MILESTONE_DONE}\\n$journey"}`,
  "JSON",
  'if [ -n "$design" ]; then',
  "afk-tool move_design <<JSON",
  '{"design":"$design","todo_id":"$milestone"}',
  "JSON",
  "fi",
  "afk-tool place_epic <<JSON",
  '{"epic":"$milestone","roadmap_position":1}',
  "JSON",
  // Only a proposal this deck's slide showed (AFK-13293): one an earlier kick-off's accepted is settled, and its list names no slide.
  "afk-tool read_proposal > \"$out\" <<'JSON'",
  "{}",
  "JSON",
  "accepted=$(field 'v.filter((p)=>p.state===\"accepted\").map((p)=>p.id).join(\" \")' || true)",
  'proposal=""',
  'for id in $accepted; do',
  "afk-tool read_proposal > \"$out.proposal\" <<JSON",
  '{"proposal":"$id"}',
  "JSON",
  `if ${nodeRun(`const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const p=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));if(!d.slides.some((s)=>s.kind==="proposal"&&s.id===p.slideId))process.exit(1)`, '"$out.deck" "$out.proposal"')}; then proposal=$id; break; fi`,
  "done",
  'if [ -z "$proposal" ]; then exit 0; fi',
  'cp "$out.proposal" "$out"',
  "epic=$(field 'v.epic?.split(\" \")[0]' || true)",
  'if [ -z "$epic" ]; then',
  "ptitle=$(field 'v.title')",
  "afk-tool create_epic > \"$out\" <<JSON",
  '{"title":"$ptitle","label":"Launch"}',
  "JSON",
  "epic=$(field 'v.ref')",
  "afk-tool add_todo <<JSON",
  `{"title":"Build $ptitle","body":"The build of the proposal Proof session accepted at the fixture's kick-off.","epic":"$epic"}`,
  "JSON",
  "afk-tool propose <<JSON",
  '{"proposal":"$proposal","epic":"$epic"}',
  "JSON",
  "fi",
  "afk-tool place_epic <<JSON",
  '{"epic":"$epic","into":"$milestone"}',
  "JSON",
  // The order as it stands with the epic in the milestone: where the epic has a row, and whether the milestone is placed already.
  "afk-tool read_roadmap > \"$out.roadmap\" <<'JSON'",
  "{}",
  "JSON",
  `${nodeRun(CLOSE_PLACE_JS, `"$out.roadmap" "$epic" "$milestone" ${shellJson(CLOSE_PLACE_WHY)}`)} > "$out.place"`,
  'if [ -s "$out.place" ]; then afk-tool place_epic < "$out.place"; fi',
].join("\n");

/**
 * Proof session's Redirect of the kick-off's milestone (AFK-12525), redrawn
 * as a model would: a new roadmap slide for the same milestone, its first
 * journey retitled to the next of {@link RETITLE_ENDINGS} (AFK-12915), so a
 * rethink's redraw rewrites the journey it names, ordered just after the slide it redirected, so the stage
 * counts it as the same milestone. Read through afk-tool, since the session
 * hearing the Redirect may not be the one that prepared the deck.
 */
const REDRAW_SHELL = [
  "set -e",
  'out=$(mktemp)',
  "afk-tool read_deck > \"$out\" <<'JSON'",
  "{}",
  "JSON",
  `node -e '${[
    'const fs=require("fs");',
    'const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));',
    'const r=v.slides.filter((s)=>s.kind==="roadmap"&&s.outcome==="redirected").at(-1);',
    "if(!r)process.exit(1);",
    RETITLE_JS,
    'const journeys=(r.journeys??[]).map(({ref,title,roles,why},i)=>({...(ref?{ref}:{}),title:i===0?retitle(title):title,roles,why}));',
    'fs.writeFileSync(process.argv[1]+".slide",JSON.stringify({kind:"roadmap",title:r.title,line:"Redrawn on the redirect: "+r.line,points:r.points??[],...(r.design?{design:r.design}:{}),journeys}));',
    'fs.writeFileSync(process.argv[1]+".ids",JSON.stringify(v.slides.map((s)=>s.id))+"\\n"+r.id);',
  ].join("")}' "$out"`,
  'afk-tool add_slide < "$out.slide" > "$out.added"',
  `node -e '${[
    'const fs=require("fs");',
    'const [ids,after]=fs.readFileSync(process.argv[1]+".ids","utf8").split("\\n");',
    'const added=JSON.parse(fs.readFileSync(process.argv[1]+".added","utf8")).id;',
    "const order=JSON.parse(ids);",
    "order.splice(order.indexOf(after)+1,0,added);",
    'console.log(JSON.stringify({slides:order}));',
  ].join("")}' "$out" > "$out.order"`,
  'afk-tool order_deck < "$out.order"',
].join("\n");

export const PRODUCT_MANAGER_SCRIPTS: Record<string, unknown[]> = {
  "contains:(no person, and not the user), has reached the end of the deck": [
    { say: "Scripted product manager: the kick-off's close, its milestone put on Plan." },
    { shell: CLOSE_SHELL },
    { shell: PLACE_NEXT_AGAIN_SHELL },
    { rest: { state: "finished", line: "Scripted kick-off closed" } },
  ],
  "contains:pressed Hold a kick-off on this product, so where the task below says the user asked for it": KICK_OFF_STEPS,
  "contains:(no person, and not the user), redirected the milestone on slide": [
    { say: "Scripted product manager: the milestone redrawn on Proof session's Redirect, with its journeys." },
    { shell: REDRAW_SHELL },
    { rest: { state: "finished", line: "Scripted milestone redrawn" } },
  ],
  "contains:on this staging board (no person, and not the user), redirected What to place next": [
    { say: "Scripted product manager: What to place next, prepared again after Proof session's Redirect." },
    { shell: PLACE_NEXT_SHELL },
    { rest: { state: "finished", line: "Scripted What to place next prepared again" } },
  ],
};

const CLIENT = "Journeys client";
const PRODUCT = "Journeys";

/**
 * The scripts, written whole: a running server reads them as each scripted
 * session's pod boots, so a change goes to a file beside them under this
 * process's own name and is renamed over them, and the same text is left as
 * it is (Verification standard 2.42).
 */
function writeScripts(scriptsPath: string): void {
  const text = JSON.stringify({ [exploreAndFile.prompt]: exploreAndFile.script, ...commandToOps.scripts, ...adminKeyAsk.scripts, ...fencedCommandAsk.scripts, ...keyToAskingDo.scripts, ...heldForRole.scripts, ...soakVerify.scripts, ...PASS_SCRIPTS, ...HAND_ON_SCRIPTS, ...STAND_IN_SCRIPTS, ...GO_AHEAD_SCRIPTS, ...CONVERSATION_SCRIPTS, ...TIDYING_SCRIPTS, ...FILING_SCRIPTS, ...PRODUCT_MANAGER_SCRIPTS, ...ONE_TURN_SCRIPTS, ...SCRIPTED_ONE_TURN }, null, 2);
  if (existsSync(scriptsPath) && readFileSync(scriptsPath, "utf8") === text) return;
  mkdirSync(path.dirname(scriptsPath), { recursive: true });
  const next = `${scriptsPath}.${process.pid}.next`;
  writeFileSync(next, text);
  renameSync(next, scriptsPath);
}

async function makeProduct(store: SeedStore, client: Client): Promise<Product> {
  return await store.createProduct(PRODUCT, {
    clientId: client.id,
    ask: "The product afk's end-to-end test explores, on a scripted account.",
    todoPrefix: "JRN",
  });
}

/** The product's Security standard, accepted, where it has none (AFK-7227). Whether it made one. */
async function ensureStandard(store: SeedStore, product: Product): Promise<boolean> {
  if (await store.signedDocFor(product.id, "security_lead")) return false;
  const doc = await store.createDoc({ productId: product.id, roleJob: "security_lead" }, "Security standard", JOURNEYS_STANDARD);
  await store.setDocAccepted(doc.id, true);
  return true;
}

/** The journeys' client and product, made on `store`, and the scripts written to `scriptsPath`. */
export async function seedJourneys(store: SeedStore, scriptsPath: string): Promise<{ client: Client; product: Product }> {
  const client = await store.createClient(CLIENT, "JRC");
  const product = await makeProduct(store, client);
  await ensureStandard(store, product);
  writeScripts(scriptsPath);
  return { client, product };
}

/**
 * The same on a board seeded once and booted many times, a hub's fixture
 * board: the client and product made only where absent, and the scripts
 * written at every boot, since a release can change them. Says what it did.
 */
export async function ensureJourneys(store: KeptStore, scriptsPath: string): Promise<string> {
  const clients = await store.listClients();
  let product = (await store.listProducts("active")).find((p) => p.name === PRODUCT);
  let made = false;
  if (!product) {
    const client = clients.find((c) => c.name === CLIENT) ?? (await store.createClient(CLIENT, "JRC"));
    product = await makeProduct(store, client);
    made = true;
  }
  // A hub whose sessions run in cells runs none for a client in no cell, and a slim cell adopts
  // only the clients there as it first joins: so the journeys' client goes to the cell the
  // others are in, as the release proof's does, on a board seeded before it did too.
  const client = (await store.listClients()).find((c) => c.id === product.clientId);
  const cellId = clients.find((c) => c.cellId)?.cellId ?? null;
  const placed = client && !client.cellId && cellId ? await store.updateClient(client.id, { cellId }) : null;
  const standard = await ensureStandard(store, product);
  writeScripts(scriptsPath);
  return `${made ? "made the journeys' product" : "the journeys' product is kept"}${placed ? ", its client put in the others' cell" : ""}${standard ? ", its Security standard accepted" : ""}, and their scripts written`;
}
