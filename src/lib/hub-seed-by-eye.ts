import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { BY_HUMAN, BY_PLATFORM, type ListedTodo, type Todo, type TodoActor, type TodoFiledBy, type TodoOutcome } from "./domain/todos";
import type { Product } from "./domain/products";

/**
 * The device checks' set-up on a hub's fixture board (AFK-4868): one Fixture
 * todo for each item of the UX manager's list that needs a state made, whose
 * body carries an `afk-script` block, so a person's Start runs a scripted Do
 * (`runner/scripted-cli.mts`) that makes it, at no cost. `hub-seed.mts` keeps
 * them at every boot, only where the store holds the fixture seed's stamp,
 * since a hub's seed runs once and keeps the board it made, so a change to
 * the seed never reaches staging's. Each is kept stopped, so no sweep starts
 * it; each Do ends by closing its todo, and the next boot reopens it,
 * stopped, under the same title and ref, so a check's steps name one todo.
 * Each was titled *By eye: …* until AFK-11897, and is found under that
 * title too and renamed in place, so it keeps its ref. Each Do ends what it
 * makes with a message of its own saying it has started or is ready, and
 * what the person does next. A person's Revive on one whose Do still waits,
 * or was ended part way, makes the state afresh (AFK-12414): each script's
 * last turn is an `again` step, which runs the turn before it again unless
 * the revival carries what it waited on.
 */

/** The fixture product they are kept on, by slug, as the tier's seed makes it. */
const FIXTURE = "fixture";

/** What the boot step makes, and nothing else. */
export interface ByEyeSeedStore {
  getSetting(key: string): Promise<string | null>;
  listProducts(status?: "active"): Promise<Pick<Product, "id" | "slug">[]>;
  listTodosForProduct(productId: string): Promise<Pick<ListedTodo, "id" | "ref" | "title" | "state" | "onActivityAt">[]>;
  getTodo(id: string): Promise<Pick<Todo, "id" | "body"> | null>;
  createTodo(productId: string, title: string, filedBy: TodoFiledBy, body?: string): Promise<Pick<Todo, "id" | "ref">>;
  updateTodo(by: TodoActor | null, id: string, patch: { title?: string; body?: string }): Promise<unknown>;
  setTodoState(by: TodoActor | null, id: string, state: "open" | "closed", outcome?: TodoOutcome): Promise<unknown>;
}

type Step = Record<string, unknown>;

/** A Fixture todo as the boot finds it. */
type KeptTodo = Awaited<ReturnType<ByEyeSeedStore["listTodosForProduct"]>>[number];

/** A body: what the todo is for, then the scripted Do's turns. */
function body(what: string, turns: Step[][]): string {
  return `${what}\n\nA device check's set-up on this fixture board (AFK-4868): Start runs a scripted Do, which makes the state and calls no model. The board reopens this todo, stopped, at its next boot.\n\n\`\`\`afk-script\n${JSON.stringify({ turns })}\n\`\`\`\n`;
}

const close = (ref: string): Step => ({ tool: "close_todo", input: { todo_id: ref, outcome: "done" } });

/** A last turn a revival reaches only where a person revived the Do part way: the set-up runs again (AFK-12414). */
const AGAIN: Step[] = [{ again: {} }];

/** Item 1's page: fields to focus and type into once a person takes control. */
const SCREEN_PAGE =
  "data:text/html," +
  encodeURIComponent(
    '<!doctype html><meta name="viewport" content="width=device-width"><title>Device check: a live screen</title>' +
      '<body style="font:18px system-ui;margin:24px"><h1>A live screen</h1><p>Take control, tap a field and type.</p>' +
      '<p><input aria-label="A line" placeholder="A line" style="font:inherit;width:90%"></p>' +
      '<p><textarea aria-label="Some lines" placeholder="Some lines" rows="4" style="font:inherit;width:90%"></textarea></p></body>',
  );

/**
 * Item 3's design, written by a shell step into a folder of the Do's own and
 * published there, since a hub draws no stills (a design's stills are drawn in
 * the publishing session's cell) and the tier's seed publishes Fixture's design
 * from the hub: read back, it hands the transcript each board's picture.
 */
function designBoard(title: string, line: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head>` +
    `<body style="font:18px system-ui;margin:24px;background:#1e1e2e;color:#cdd6f4"><h1>${title}</h1><p>${line}</p>` +
    '<p style="padding:12px;border-radius:8px;background:#cba6f7;color:#11111b;display:inline-block">A button-shaped block</p></body></html>'
  );
}
const DESIGN_FILES: Record<string, string> = {
  "design.json": JSON.stringify({
    title: "Device check: a design to read",
    boards: [
      { file: "desk.html", title: "At the desk", frame: "desk", w: 1280, h: 800 },
      { file: "phone.html", title: "On a phone", frame: "phone", w: 390, h: 844 },
    ],
    notes: [{ text: "Published by a device check's scripted Do, so its transcript holds the stills read_design hands back." }],
  }),
  "desk.html": designBoard("At the desk", "A board drawn at the desk's width."),
  "phone.html": designBoard("On a phone", "A board drawn at a phone's width."),
};
/** A shell step's command: the folder written under a fresh temporary directory, its path on stdout. */
export const DESIGN_SHELL =
  'set -e\nd=$(mktemp -d)/by-eye-design\nmkdir -p "$d"\n' +
  Object.entries(DESIGN_FILES)
    .map(([file, text]) => `cat > "$d/${file}" <<'AFKEOF'\n${text}\nAFKEOF\n`)
    .join("") +
  'printf %s "$d"';

/** How long item 1's turn stays open, so its screen does, for a person to take control within. */
export const SCREEN_MINUTES = 15;

/** Item 4's question, which the answer's revival quotes (`sittingAnswerLines` in `wakes.ts`) and a person's Revive never does. */
export const INBOX_QUESTION =
  "This is the device check of an Inbox item that arrives while the phone is locked (AFK-686). The push is what is checked: once you have seen it, answer here to settle the item, and this Do closes its todo.";

/** Item 4's question, which reaches the Inbox as a stored card. */
const ask: Step = {
  tool: "ask_questions",
  input: {
    questions: [
      {
        header: "Device check",
        question: INBOX_QUESTION,
        options: [
          { label: "Settled", description: "The push arrived, and this item opened from it", recommended: true },
          { label: "No push came", description: "The item is here, but no push arrived" },
        ],
        for_user: true,
      },
    ],
    remaining_estimate: 0,
  },
};

/** Item 2's paragraphs: about 300 rows of a paragraph each, as a long session's are. */
export const LONG_ROWS = 300;
function paragraph(n: number): string {
  const lines = [
    "read the next file of the change and checked it against the plan",
    "ran the test file for the part just touched, and it passed",
    "looked at how the neighbouring code names the same thing",
    "noted a case the plan didn't name, to come back to",
  ];
  return `Row ${n} of ${LONG_ROWS}. Here the session ${lines[n % lines.length]}. ` + "A sentence of the kind a session writes between its calls, long enough to wrap on a phone. ".repeat(1 + (n % 3));
}

/** One item: its title, which keys it, and its body for the ref it was given. */
export interface ByEyeTodo {
  item: number;
  title: string;
  /** The title it was kept under before AFK-11897, by which a board made before it finds it. */
  formerly: string;
  body(ref: string): string;
}

/** The five todos (AFK-4868), for the board's time zone. */
export function byEyeTodos(zone: string): ByEyeTodo[] {
  return [
    {
      item: 1,
      title: "Device check: a live screen to take control of",
      formerly: "By eye: a live screen to take control of",
      body: (ref) =>
        body("Item 1 of Not yet checked on a real device (AFK-2087): a session's screen, live, with fields to take control of and type into.", [
          [
            { tool: "browser_navigate", server: "playwright", input: { url: SCREEN_PAGE } },
            {
              say: `Ready: take control of my screen now, tap a field, type, and hand it back. My screen shows a page with two fields for ${SCREEN_MINUTES} minutes, then I close this todo.`,
            },
            // The turn stays open, so its browser does: a rest would draw the ask nudge, whose turn ends the script,
            // and a Do still resting after it is parked, which ends the CLI and its browser with it.
            { shell: `sleep ${SCREEN_MINUTES * 60}` },
            { say: "Time is up: closing." },
            close(ref),
          ],
          AGAIN,
        ]),
    },
    {
      item: 2,
      title: "Device check: a long transcript",
      formerly: "By eye: a long transcript",
      body: (ref) =>
        body(
          `Item 2 of Not yet checked on a real device (AFK-1823): a session whose transcript runs to ${LONG_ROWS} rows, to scroll up through.`,
          [[...Array.from({ length: LONG_ROWS }, (_, i) => ({ say: paragraph(i + 1) })), { say: `Ready: scroll up through these ${LONG_ROWS} rows now.` }, close(ref)], AGAIN],
        ),
    },
    {
      item: 3,
      title: "Device check: a session that read a design",
      formerly: "By eye: a session that read a design",
      body: (ref) =>
        body(`Item 3 of Not yet checked on a real device (AFK-3672): a session that published a design and called read_design, so its transcript holds the design's pictures.`, [
          [
            // A shell step, not a write: a Do's plan hold refuses its first write until a question is on its todo.
            { shell: DESIGN_SHELL },
            { tool: "publish_design", input: { dir: "{{step:0:stdout}}", note: "A design for the device check to read", todo_id: ref } },
            { tool: "read_design", input: { design: "{{step:1:design}}" } },
            { say: "Ready: scroll up to the design's pictures, in the result above." },
            close(ref),
          ],
          AGAIN,
        ]),
    },
    {
      item: 4,
      title: "Device check: an Inbox item while the phone is locked",
      formerly: "By eye: an Inbox item while the phone is locked",
      body: (ref) =>
        body("Item 4 of Not yet checked on a real device (AFK-686): a Do that waits a minute, then puts a question in your Inbox, so it arrives while the phone is locked.", [
          [
            { say: "Started: lock your phone now. A Question arrives in your Inbox in about a minute." },
            // An earlier try's Question, unanswered, leaves the Inbox first (AFK-12414); on a first try none is out.
            { tool: "withdraw_questions", input: { questions: [INBOX_QUESTION], reason: "A new try at the device check asks again" } },
            { shell: "sleep 60" },
            // Asked twice: the first call hands the batch back unstored, the second stores it as a card in the Inbox.
            // Only the person can say whether the push came, so it is for_user, past the product's own roles.
            ask,
            ask,
            { tool: "wait_for", input: { why: "the person's answer to the device check", sitting: true } },
          ],
          // The answer revives the Do here; a person's Revive with no answer runs the first turn again (AFK-12414).
          [{ again: { unless: INBOX_QUESTION } }, { say: "Thanks: closing." }, close(ref)],
        ]),
    },
    {
      item: 5,
      title: "Device check: a todo due tomorrow",
      formerly: "By eye: a todo due tomorrow",
      body: (ref) =>
        body(
          "Item 5 of Not yet checked on a real device (AFK-153): files a Fixture todo scheduled for tomorrow, on the board's calendar, so its due-today push goes out as the day comes.",
          [
            [
              { shell: `printf %s "$(TZ=${zone} date -d tomorrow +%F)"` },
              {
                tool: "add_todo",
                input: { title: "Device check: due today", body: `Filed by ${ref}'s scripted Do for a device check (AFK-4868): it surfaces today, so its due-today push went out.`, surfaces_on: "{{step:0:stdout}}" },
              },
              { say: "Ready: a todo surfacing tomorrow is filed. Keep your phone to hand at midnight on the board's calendar: its push goes out within five minutes of it." },
              close(ref),
            ],
            AGAIN,
          ],
        ),
    },
  ];
}

/**
 * Keep the five device-check todos on Fixture (AFK-4868): each made where
 * none holds its title or its former one, renamed in place where it holds
 * the former (AFK-11897), reopened stopped where closed, and its body put
 * back to the script this commit writes. One a Do is on is left as it is.
 * Says what it did, for hub-seed's log.
 */
export async function ensureByEyeTodos(store: ByEyeSeedStore, zone: string): Promise<string> {
  if (!(await store.getSetting(SEED_STAMP_KEY))) return "the store holds no fixture seed's stamp, so no device-check todos are kept";
  const fixture = (await store.listProducts("active")).find((p) => p.slug === FIXTURE);
  if (!fixture) return "no Fixture product, so no device-check todos are kept";
  const todos = await store.listTodosForProduct(fixture.id);
  const done: string[] = [];
  for (const item of byEyeTodos(zone)) {
    const had = todos.find((t) => t.title === item.title) ?? todos.find((t) => t.title === item.formerly);
    done.push(had && had.state === "open" && had.onActivityAt ? `${had.ref} left as it is, on Activity` : await keepTodo(store, fixture.id, item, had));
  }
  return `device-check todos on Fixture (AFK-4868): ${done.join("; ")}`;
}

/** One todo kept: made where none was, renamed and rewritten where it drifted, and reopened, stopped, where closed. */
async function keepTodo(store: ByEyeSeedStore, fixtureId: string, item: ByEyeTodo, had: KeptTodo | undefined): Promise<string> {
  const todo = had ?? (await store.createTodo(fixtureId, item.title, BY_HUMAN));
  const renamed = await writeTodo(store, todo, item, had);
  // Closed, then reopened: a reopen stamps the stop (AFK-1184), so no sweep starts it and a person's Start does.
  if (!had) await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
  if (!had || had.state === "closed") {
    await store.setTodoState(BY_PLATFORM, todo.id, "open");
    return `${todo.ref} ${had ? "reopened" : "made"}, stopped`;
  }
  return `${todo.ref} ${renamed ? "renamed" : "kept"}`;
}

/** Its title and body as this commit writes them, renamed in place from its former title (AFK-11897); whether it was renamed. */
async function writeTodo(store: ByEyeSeedStore, todo: Pick<Todo, "id" | "ref">, item: ByEyeTodo, had: KeptTodo | undefined): Promise<boolean> {
  const renamed = had !== undefined && had.title !== item.title;
  if (renamed) await store.updateTodo(BY_PLATFORM, todo.id, { title: item.title });
  const want = item.body(todo.ref);
  if ((await store.getTodo(todo.id))?.body !== want) await store.updateTodo(BY_PLATFORM, todo.id, { body: want });
  return renamed;
}
