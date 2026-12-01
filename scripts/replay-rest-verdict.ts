/**
 * Replay the rest classifier over turn-ends the platform already logged, and
 * score it (AFK-267).
 *
 *   npx tsx scripts/replay-rest-verdict.ts <db> --sample 200
 *   npx tsx scripts/replay-rest-verdict.ts <db> --kind do/todo --sample 120 --out run.jsonl
 *   npx tsx scripts/replay-rest-verdict.ts <db> --rubric candidate.md --out run.jsonl
 *   npx tsx scripts/replay-rest-verdict.ts <db> --score run.jsonl --cell realtask:self/needs_you
 *   npx tsx scripts/replay-rest-verdict.ts <db> --peer --since 2026-09-18 --out peer.jsonl
 *   npx tsx scripts/replay-rest-verdict.ts <db> --live [--since 2026-09-25] [--cases 20]
 *   npx tsx scripts/replay-rest-verdict.ts <db> --handovers --since 2026-09-20 --until 2026-10-21
 *   npx tsx scripts/replay-rest-verdict.ts --handovers --rests finished.jsonl
 *
 * `<db>` is a store's password-less `postgres://` URL, its password in the
 * file `AFK_PG_PASSWORD_FILE` names (*Working in an isolated checkout*): the
 * board's replica, as `AFK_HISTORY_DB` names it, or a tier's schema
 * (`…/afk_tier?search_path=tier_2351`). Never a URL carrying a password: an
 * argument is readable by every process on the machine.
 *
 * `--live` spends nothing: it reads the verdicts the platform itself logged
 * as `rest` events and labels each by what the log shows next (AFK-291) —
 * see `scoreLive`.
 *
 * This is the harness the numbers on AFK-264's plan came from, in the tree
 * rather than in a scratch directory, because every rule in `rest-verdict.ts`
 * was settled by running it and the next change to those rules should be
 * settled the same way. AFK-260's throwaway Python is attached to AFK-267 and
 * this is its descendant; the extraction below is a faithful port.
 *
 * **Read-only, always.** Every transaction it opens is read-only
 * (`openLog`), and it writes nothing anywhere but the `--out` file. Pointing
 * it at the real board's log is safe and is the point — the log is the
 * corpus — but see *Working in an isolated checkout* on why a dev server
 * must never be pointed there.
 *
 * ## What a turn-end is
 *
 * One pass over `session_events` in `seq` order. A turn-end is a `status`
 * event of `idle`, carrying what the turn held: the user's opening message,
 * its tool calls, the last thing it said, and the background tasks live at
 * that moment. Then what happened *next*, which is the stratum:
 *
 * - `self`   — an SDK `init` came first: the session resumed itself.
 * - `user`   — a `user_input` came first: a human spoke to it.
 * - `ended`  — neither: the session was over.
 *
 * ## Why the label is weak, and what to do about it
 *
 * What happened next is **not** the truth. "The user replied" does not mean
 * the session needed a reply — of 37 `finished`/`waiting` verdicts on turns
 * the user replied to, about 34 were right and the user was simply carrying
 * on. "It resumed itself" does not mean it needed nobody: a user who merges a
 * pull request on GitHub wakes the session's watcher without ever typing into
 * afk, and nine of the ten worst misses in the original sample were exactly
 * that.
 *
 * So the table below is a map of where to *look*, not a score. `--cell` is
 * the tool that matters: it prints one cell case by case — the verdict's
 * line, the tail of the final message, and the user's reply where there was
 * one — and the cases are judged by reading them. Anyone who reports an
 * accuracy number off this script has misread it.
 */
import { postgresDriver } from "../src/lib/store/driver";
import type { Driver } from "../src/lib/store/driver-types";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { PEER_RUBRIC, REST_MODEL, REST_RUBRIC, classifyPeerTurn, classifyRest, guard, guardFinished, guardHandedOver, guardOwnLine, handOverStep, isAmbient, isHumanWatcher, type BackgroundTask, type PeerMessage, type TurnEnd } from "../src/lib/rest-verdict";
import { peerWaker, transcriptPath } from "../src/lib/cli-transcript";
import type { RestVerdict } from "../src/lib/domain/sessions";
import { weekOf } from "../src/lib/utc-week";

// The database is positional and optional: a `--score` of a run that carries
// its own tasks needs no database at all, and before AFK-278 passing none
// made `--score` itself the database and died inside it. A leading `--` is
// a flag, never a database.
const argv = process.argv.slice(2);
const dbPath: string | undefined = argv[0]?.startsWith("--") ? undefined : argv[0];
const flags = dbPath === undefined ? argv : argv.slice(1);
const model = flagValue("--model") ?? REST_MODEL;
const out = flagValue("--out");
const score = flagValue("--score");
const cell = flagValue("--cell");
const sample = Number(flagValue("--sample") ?? 200);
const concurrency = Number(flagValue("--concurrency") ?? 4);
const rubricFile = flagValue("--rubric");
/**
 * Classify one stratum only, rather than a share of each (AFK-265).
 *
 * The stratified sample is right when the question is "how does the rubric
 * behave", and wrong when it is "what does this one bucket look like":
 * AFK-265 is judged on the turns that called `end_session`, and an even share
 * of thirteen strata gives it fifteen of them. With this the whole bucket is
 * classified and the table is that bucket's, not the log's.
 */
const only = flagValue("--only");
/**
 * Classify one session kind only — `do/todo`, `explore/product` (AFK-292).
 *
 * The sibling of `--only`, cut the other way. A stratum says what happened
 * next; a kind says whose rules the turn ran under, and the two questions do
 * not overlap: AFK-292 is judged on Do turn-ends whatever they did next, and
 * an even share of thirteen strata gives it a handful of them scattered
 * across every kind. The kind is already extracted and already recorded on
 * every scored row; this is the filter that was missing.
 */
const kind = flagValue("--kind");
/**
 * Score the peer question instead (AFK-457): every turn-end whose turn a
 * peer's message started, with its true waker read off the CLI transcript,
 * judged the way the live platform now judges it — against the verdict the
 * log recorded for it under the old prompt. `--rubric` then names a candidate
 * `PEER_RUBRIC`. See `replayPeer`.
 */
const peerMode = flags.includes("--peer");
/**
 * Score the verdicts the platform logged live instead (AFK-291): no model is
 * called, the `rest` events are read against what happened next. See
 * `scoreLive`.
 */
const liveMode = flags.includes("--live");
/** With `--live`: how many cases to print beneath each rate, newest first. */
const cases = Number(flagValue("--cases") ?? 15);
/** With `--peer` or `--live`: only turns that ended on or after this ISO date. */
const since = flagValue("--since");
/**
 * Re-apply the hand-over guards to the verdicts the platform logged
 * (AFK-1590), spending nothing: see `replayHandovers`. Takes `--since`,
 * `--until` and `--kind` (a prefix, `explore/` unless named).
 */
const handoversMode = flags.includes("--handovers");
/** With `--handovers`: only rests before this ISO date. */
const until = flagValue("--until");
const rubric = rubricFile ? readFileSync(rubricFile, "utf8") : peerMode ? PEER_RUBRIC : REST_RUBRIC;

function flagValue(name: string): string | undefined {
  const at = flags.indexOf(name);
  return at >= 0 ? flags[at + 1] : undefined;
}

if (!dbPath && !score && !flagValue("--rests")) {
  console.error(
    "usage: npx tsx scripts/replay-rest-verdict.ts <db-path> [--sample n] [--only <stratum>] [--kind <job/altitude>] [--model haiku|sonnet] [--rubric file.md] [--out run.jsonl] [--concurrency n]\n" +
      "       npx tsx scripts/replay-rest-verdict.ts <db-path> --score run.jsonl [--cell <stratum>/<state>]\n" +
      "         (--score re-applies the guard in the tree; the db path is only needed to join\n" +
      "          the live tasks back onto a run saved before Scored.tasks existed)",
  );
  process.exit(1);
}

/** One logged turn-end, with what happened after it. */
interface Row extends TurnEnd {
  sessionId: string;
  seq: number;
  at: string;
  /** `self`, `user` or `ended` — see the header on why this is a weak label. */
  resumed: string;
  /** What the user said next, when they said anything. */
  reply: string;
  /** The turn declared itself done: `end_session` or `close_todo`. */
  declared: string[];
  /** Which bucket of the table this belongs in. */
  stratum: string;
}

/* ---------------------------------------------------------------------------
 * Extraction — a port of AFK-260's `extract.py`, attached to AFK-267.
 * ------------------------------------------------------------------------- */

/**
 * The board's store, opened read-only: every transaction is
 * `default_transaction_read_only`, so nothing here can write the log it
 * reads. `where` is the store's `postgres://` URL, as `HARNESS_DB` names it,
 * with `AFK_PG_PASSWORD_FILE` for a URL that names no password.
 */
async function openLog(where: string): Promise<Driver> {
  if (!/^postgres(ql)?:\/\//.test(where)) {
    console.error(`${where} is not a postgres:// URL: the log is the store's session_events on Postgres.`);
    process.exit(1);
  }
  return postgresDriver(where, { timeouts: false, readOnly: true });
}

interface LogEvent {
  session_id: string;
  seq: number;
  created_at: string;
  type: string;
  payload: string;
}

/**
 * The events `where` picks, in `seq` order, a page at a time. Keyed on
 * `seq`, so each page is a seek rather than an offset, and the whole log is
 * never held at once. `where` may use `$1`… for `params`; the page's own
 * bound comes after them.
 */
async function* events(db: Driver, where: string, params: unknown[] = []): AsyncGenerator<LogEvent> {
  const PAGE = 5000;
  let after = -1;
  for (;;) {
    const page = (
      await db.query(
        `select session_id, seq, created_at, type, payload::text as payload from session_events
          where (${where}) and seq > $${params.length + 1}
          order by seq limit ${PAGE}`,
        [...params, after],
      )
    ).rows as unknown as LogEvent[];
    for (const e of page) yield e;
    if (page.length < PAGE) return;
    after = Number(page[page.length - 1].seq);
  }
}

async function extract(path: string): Promise<Row[]> {
  const db = await openLog(path);
  const { kinds, attached } = await sessionKinds(db);

  /**
   * When each todo was closed, so a turn-end can be asked whether its todo was
   * open *at the time* rather than whether it is open now (AFK-292).
   *
   * A todo closed and then reopened has its `closed_at` cleared, so it reads
   * as having been open all along. That is the one case this gets wrong, and
   * it is rare enough in the log to be worth less than the join it would cost.
   */
  const closedAt = new Map<string, string | null>();
  for (const r of (await db.query("select id, closed_at from todos", [])).rows as {
    id: string;
    closed_at: string | null;
  }[]) {
    closedAt.set(r.id, r.closed_at);
  }
  try {
    return await walkTurnEnds(db, kinds, attached, closedAt);
  } finally {
    await db.close();
  }
}

/** Each session's kind (`do/todo`, `explore/product`), and the todo a todo session is attached to. */
async function sessionKinds(db: Driver) {
  // The job is derived, not stored — `jobOf` in `store/sessions.ts` is the
  // authority and this is it in SQL's reach: a todo's mode is its job (and a
  // row from before modes existed is a Do), an epic's chat is a Chat, and a
  // product or client row is an exploration unless it is marked as an
  // codebase pass. The verdicts replayed here were given when every
  // job the retired line ran revived as a Chat, so that is what they read
  // as; nothing revives any of them now (AFK-661).
  const kinds = new Map<string, string>();
  /**
   * Session → the todo it is attached to, for `todoOpen` below. Only a todo
   * session has one, which is the first of the three ways the live caller
   * answers *not applicable*.
   */
  const attached = new Map<string, string>();
  for (const r of (await db.query("select id, mode, altitude, attach_id from sessions", [])).rows as {
    id: string;
    mode: string | null;
    altitude: string;
    attach_id: string;
  }[]) {
    if (r.altitude === "todo") attached.set(r.id, r.attach_id);
    const job =
      r.altitude === "todo"
        ? r.mode === null || r.mode === "do"
          ? "do"
          : "chat"
        : r.altitude === "epic"
          ? "chat"
          : r.mode === "architecture"
            ? "architecture"
            : "explore";
    kinds.set(r.id, `${job}/${r.altitude}`);
  }
  return { kinds, attached };
}

async function walkTurnEnds(
  db: Driver,
  kinds: Map<string, string>,
  attached: Map<string, string>,
  closedAt: Map<string, string | null>,
): Promise<Row[]> {
  const tasks = new Map<string, BackgroundTask[]>();
  /**
   * Sessions with a Do's routed questions outstanding — the log's stand-in for
   * `wokenByRoute` (AFK-292).
   *
   * `questions_routed` is written on the origin when a Do sends it a batch,
   * and the live flag is cleared the moment the user speaks, so a `user_input`
   * clears this too. It is an approximation in one direction: the live rule
   * excludes only an origin the platform *revived*, and this excludes one that
   * was already live as well. It errs towards saying the rule would not have
   * fired, which is the safe way for a harness deciding whether to ship a rule
   * to be wrong.
   */
  const routed = new Set<string>();
  const turns = new Map<string, TurnEnd & { declared: string[] }>();
  const open = new Map<string, Row>();
  const rows: Row[] = [];
  const blank = () => ({ kind: "", user: "", tools: [], tasks: [], text: "", declared: [], handedOver: false });
  const turnOf = (sid: string) => {
    let t = turns.get(sid);
    if (!t) turns.set(sid, (t = blank()));
    return t;
  };

  // Paged rather than collected: the log is millions of rows, and
  // materialising it costs more memory than the machine has to spare beside
  // the platform.
  const cursor = events(db, "type in ('status','user_input','session_ended','questions_routed','sdk')");

  for await (const e of cursor) {
    const sid = e.session_id;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type === "sdk") {
      if (p.type === "assistant") {
        // A subagent's words are not the session's — the same rule
        // `LiveSession.recordTurn` applies live.
        if (p.parent_tool_use_id) continue;
        const t = turnOf(sid);
        const content = ((p.message as { content?: unknown[] })?.content ?? []) as Record<
          string,
          unknown
        >[];
        for (const c of content) {
          if (c.type === "text" && typeof c.text === "string" && c.text.trim()) {
            t.text = c.text.trim();
          } else if (c.type === "tool_use") {
            const name = String(c.name);
            const i = (c.input ?? {}) as Record<string, unknown>;
            const description = ["description", "title", "file_path", "skill", "command", "pattern"]
              .map((k) => i[k])
              .find((v): v is string => typeof v === "string" && v.length > 0);
            t.tools.push({ name, description: (description ?? "").slice(0, 90) });
            t.handedOver = handOverStep(name, c.input) ?? t.handedOver;
            if (name.endsWith("end_session") || name.endsWith("close_todo")) {
              t.declared.push(name.replace(/^mcp__harness__/, ""));
            }
          }
        }
        continue;
      }
      if (p.type === "system" && p.subtype === "background_tasks_changed") {
        tasks.set(
          sid,
          ((p.tasks ?? []) as Record<string, unknown>[]).map((t) => ({
            taskType: String(t.task_type),
            description: String(t.description ?? ""),
            ambient: typeof t.ambient === "boolean" ? t.ambient : undefined,
            ...(t.parent_task_id ? { subagent: true } : {}),
          })),
        );
      } else if (p.type === "system" && p.subtype === "init") {
        // The level is per-process; a new CLI inherits no tasks.
        tasks.set(sid, []);
        const row = open.get(sid);
        if (row && !row.resumed) row.resumed = "self";
      }
      continue;
    }
    if (e.type === "questions_routed") {
      routed.add(sid);
      continue;
    }
    if (e.type === "user_input") {
      // An origin the user speaks to is theirs again, and the live flag is
      // cleared in exactly the same place (`sendUserMessage`).
      routed.delete(sid);
      const text = String(p.text ?? "").slice(0, 600);
      const row = open.get(sid);
      if (row && !row.resumed) {
        row.resumed = "user";
        row.reply = text.slice(0, 300);
      }
      turnOf(sid).user = text;
      continue;
    }
    if (e.type === "session_ended") continue;
    // A status event.
    const status = String(p.status ?? "");
    if (status === "idle") {
      const t = turnOf(sid);
      // What `LiveSession.restTodoOpen` would have told the guard, as far as
      // the log can answer it: the todo's state at this moment, or null for a
      // session with no todo, one on its way out, or one holding a Do's
      // routed questions.
      const todoId = attached.get(sid);
      const closed = todoId ? closedAt.get(todoId) : undefined;
      const todoOpen =
        !todoId || t.declared.length || routed.has(sid)
          ? null
          : !closed || closed > e.created_at;
      open.set(sid, {
        sessionId: sid,
        seq: e.seq,
        at: e.created_at,
        kind: kinds.get(sid) ?? "unknown",
        user: t.user,
        tools: t.tools.slice(-10),
        tasks: tasks.get(sid) ?? [],
        text: t.text.slice(-3500),
        declared: t.declared,
        todoOpen,
        handedOver: t.handedOver,
        resumed: "",
        reply: "",
        stratum: "",
      });
      turns.set(sid, blank());
    } else {
      const row = open.get(sid);
      if (!row) continue;
      open.delete(sid);
      if (!row.resumed) row.resumed = status;
      rows.push(row);
    }
  }

  for (const r of rows) {
    const real = r.tasks.filter((t) => !isAmbient(t)).length;
    // `declared` splits in two because the two calls mean different things and
    // AFK-265 is judged on one of them. `close_todo` is a write with an
    // outcome that happens to end a Do; `end_session` is a session declaring
    // itself finished, which is the claim the verdict is being asked to
    // replace. A turn that called both is a Do closing its todo, so the close
    // wins.
    const what = r.declared.includes("close_todo")
      ? "closed"
      : r.declared.length
        ? "declared"
        : real
          ? "realtask"
          : r.tasks.length
            ? "ambient"
            : "bare";
    r.stratum = `${what}:${r.resumed}`;
  }
  // A turn that said nothing is a dead start or an interrupt, and the live
  // classifier skips it too — see `classifyRestLater`.
  return rows.filter((r) => r.text && ["self", "user", "ended"].includes(r.resumed));
}

/* ---------------------------------------------------------------------------
 * Sampling — stratified, and seeded so two rubrics see the same rows.
 * ------------------------------------------------------------------------- */

/**
 * A deterministic shuffle. Not `Math.random()`: the whole value of this
 * harness is that a candidate rubric and the one in use are scored over
 * *identical* rows, and a fresh sample per run would put the difference
 * between them below the difference between two samples.
 */
function seeded(n: number): () => number {
  let s = n >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function stratifiedSample(rows: Row[], total: number): Row[] {
  const byStratum = new Map<string, Row[]>();
  for (const r of rows) {
    const list = byStratum.get(r.stratum) ?? [];
    list.push(r);
    byStratum.set(r.stratum, list);
  }
  const rand = seeded(20260918);
  const strata = [...byStratum.keys()].sort();
  // Even shares, with what a small stratum cannot fill handed back to the
  // others — so a rare bucket is fully covered and a common one is not
  // allowed to swamp the table.
  let budget = total;
  const picked: Row[] = [];
  for (let i = 0; i < strata.length; i++) {
    const rows = byStratum.get(strata[i])!;
    const share = Math.ceil(budget / (strata.length - i));
    const take = Math.min(share, rows.length);
    for (let j = rows.length - 1; j > 0; j--) {
      const k = Math.floor(rand() * (j + 1));
      [rows[j], rows[k]] = [rows[k], rows[j]];
    }
    picked.push(...rows.slice(0, take));
    budget -= take;
  }
  return picked;
}

/* ---------------------------------------------------------------------------
 * Scoring
 * ------------------------------------------------------------------------- */

interface Scored {
  sessionId: string;
  seq: number;
  stratum: string;
  /** `do/todo`, `explore/product` — which surface's rules this turn ran under. */
  kind?: string;
  verdict: RestVerdict | null;
  /** What the caller could see and the rubric could not. */
  declared: string[];
  text: string;
  reply: string;
  /**
   * The background tasks live when the turn ended — the guard's whole input,
   * recorded so that `--score` can re-apply the guard *in the tree* to a run
   * that has already been paid for (AFK-278).
   *
   * Without this a saved run holds the verdict but not what produced it, so a
   * changed guard could only be measured by spawning the model again — and
   * the module's own comment already worries that a rule the replay cannot
   * apply is a rule the replay cannot score. Optional because every run saved
   * before this field existed lacks it; `joinFromLog` fills those back in.
   */
  tasks?: BackgroundTask[];
  /**
   * What the open-todo guard was told, as the extraction reconstructs it
   * (AFK-292) — the same reason `tasks` is here: a saved run must carry the
   * guard's whole input, or a changed rule can only be measured by spawning
   * the model again. Optional because runs saved before this field lack it,
   * and those rows are simply left out of the count.
   */
  todoOpen?: boolean | null;
  /** What the hand-over guard was told (AFK-1590), for the same reason. */
  handedOver?: boolean;
}

const STATES = ["needs_you", "waiting", "finished", "stalled", "(unparsed)"] as const;

/**
 * Fill in what a saved run does not carry, from the log it came out of — the
 * live tasks a run saved before `Scored.tasks` existed (AFK-278), and the todo
 * state a run saved before `Scored.todoOpen` did (AFK-292).
 *
 * This is what makes a guard change measurable without spending the model
 * again — and for a change to the guards alone that is not a shortcut, it is
 * the better measurement. Two runs of one rubric moved ten of AFK-267's 136
 * rows against each other, which is more than a guard rule of this size moves,
 * so re-running would bury the difference in noise that arithmetic does not
 * have.
 *
 * It re-runs the extraction rather than walking the log itself: every scored
 * row came out of `extract`, so every one of them is in what it returns, and
 * one walk that is already tested beats a second one that has to agree with it.
 */
async function joinFromLog(path: string, scored: Scored[]): Promise<void> {
  if (!scored.some((r) => !r.tasks || r.todoOpen === undefined || r.handedOver === undefined)) return;
  const byKey = new Map<string, Row>();
  for (const row of await extract(path)) byKey.set(`${row.sessionId}:${row.seq}`, row);
  for (const row of scored) {
    const found = byKey.get(`${row.sessionId}:${row.seq}`);
    if (!found) continue;
    row.tasks ??= found.tasks;
    row.todoOpen ??= found.todoOpen;
    row.handedOver ??= found.handedOver;
    row.kind ??= found.kind;
  }
}

/**
 * Re-apply the guard *as it stands in the tree* to a run that was saved with
 * an older one, and say what moved (AFK-278).
 *
 * This is what makes a guard change measurable without spending the model
 * again — and for a change to `guard` alone that is not a shortcut, it is the
 * better measurement. Two runs of one rubric moved ten of AFK-267's 136 rows
 * against each other, which is more than a guard rule of this size moves, so
 * re-running would bury the difference in noise that arithmetic does not have.
 *
 * **From `said ?? state`, never from `state`.** `classifyRest` saves the
 * *guarded* verdict, so a row the old guard already flipped records
 * `needs_you` with `said: "waiting"`. Re-scoring the stored state would treat
 * that as the model's own answer, and a row the old guard flipped could never
 * come back — which is exactly the case a loosened guard would need to show.
 */
function reguard(scored: Scored[]): void {
  const moves: string[] = [];
  for (const row of scored) {
    if (!row.verdict || !row.tasks) continue;
    const said = row.verdict.said;
    const raw: RestVerdict = said ? { state: said, line: row.verdict.line } : row.verdict;
    const now = guardOwnLine(
      guardHandedOver(guardFinished(guard(raw, row.tasks), row.kind ?? "", row.todoOpen), row.kind ?? "", row.handedOver),
      row.kind ?? "",
    );
    const was = row.verdict.state;
    if (now.state !== was) {
      const why = row.tasks.filter((t) => !isAmbient(t) && isHumanWatcher(t));
      moves.push(
        `  ${row.stratum.padEnd(16)} ${row.sessionId.slice(0, 8)} seq ${row.seq}  ${was} → ${now.state}` +
          (now.said === "finished" ? (row.kind?.startsWith("do/") ? "  (its todo was still open)" : "  (an exploration's hand-over)") : "") +
          why.map((t) => `\n      ${t.taskType}: ${t.description}`).join(""),
      );
    }
    row.verdict = now;
  }
  const missing = scored.filter((s) => s.verdict && !s.tasks).length;
  if (missing) {
    console.log(
      `\n${missing} row(s) carry no tasks and were left as saved — pass the db path to join them.`,
    );
  }
  if (!moves.length) {
    console.log("\nThe guard in the tree agrees with every verdict this run saved.");
    return;
  }
  console.log(
    `\n${moves.length} verdict(s) moved by the guard in the tree, against what this run saved:`,
  );
  for (const m of moves) console.log(m);
}

function table(scored: Scored[]) {
  const counts = new Map<string, Map<string, number>>();
  for (const s of scored) {
    const row = counts.get(s.stratum) ?? new Map<string, number>();
    const key = s.verdict?.state ?? "(unparsed)";
    row.set(key, (row.get(key) ?? 0) + 1);
    counts.set(s.stratum, row);
  }
  const width = Math.max(18, ...[...counts.keys()].map((k) => k.length + 2));
  console.log(
    "\n" + "what happened next".padEnd(width) + STATES.map((s) => s.padStart(11)).join(""),
  );
  for (const stratum of [...counts.keys()].sort()) {
    const row = counts.get(stratum)!;
    const n = [...row.values()].reduce((a, b) => a + b, 0);
    console.log(
      `${stratum} (${n})`.padEnd(width) +
        STATES.map((s) => String(row.get(s) ?? 0).padStart(11)).join(""),
    );
  }
  const guarded = scored.filter((s) => s.verdict?.said).length;
  if (guarded) console.log(`\n${guarded} verdict(s) overridden by the live-task guard.`);
  // The rule the original replay never tested and AFK-292 shipped: a Do that
  // says it has finished on a todo it has not closed reads `needs_you`. The
  // population is every `finished` left standing on an open todo; the
  // demotions are what the guard actually moved, which `--score` has already
  // applied by the time this prints.
  const population = scored.filter(
    (s) => s.verdict?.state === "finished" && !s.declared.includes("close_todo"),
  ).length;
  const demoted = scored.filter((s) => s.verdict?.said === "finished").length;
  const unknown = scored.filter((s) => s.verdict && s.todoOpen === undefined).length;
  console.log(
    `${population} 'finished' verdict(s) on a turn that did not call close_todo` +
      `; ${demoted} demoted to needs_you by the open-todo guard` +
      (unknown ? ` (${unknown} row(s) carry no todo state and could not be asked)` : ""),
  );
}

function printCell(scored: Scored[], spec: string) {
  const [stratum, state] = spec.split("/");
  const cases = scored.filter(
    (s) => s.stratum === stratum && (s.verdict?.state ?? "(unparsed)") === state,
  );
  console.log(`\n${cases.length} case(s) in ${spec}. Read them; the table cannot.\n`);
  for (const c of cases) {
    console.log("─".repeat(78));
    console.log(
      `${c.sessionId} seq ${c.seq}${c.kind ? ` · ${c.kind}` : ""}${c.declared.length ? ` · declared ${c.declared.join(", ")}` : ""}`,
    );
    console.log(`verdict: ${c.verdict?.state ?? "(unparsed)"} — ${c.verdict?.line ?? ""}`);
    console.log(`final message (tail):\n${c.text.slice(-700)}`);
    if (c.reply) console.log(`\nuser replied: ${c.reply}`);
  }
}

/* ---------------------------------------------------------------------------
 * Peer-started turns (AFK-457)
 * ------------------------------------------------------------------------- */

/** What the log says about how one turn began — the join `extract` lacks. */
interface TurnStart {
  /** When it began: the `running` that followed a rest. */
  began: string;
  /** Anything afk sent into it: `user_input`, or a platform event's type. */
  starters: string[];
  /** The verdict in force when it began, if one had landed. */
  standing: RestVerdict | null;
  /** The verdict the log recorded for its own end, under the old prompt. */
  logged: RestVerdict | null;
  cliSessionId: string | null;
  cwd: string | null;
}

/** Everything afk writes when it sends a turn in (`sendUserMessage`, `sendPlatformMessage`). */
const SENT = [
  "user_input",
  "questions_routed",
  "work_review",
  "answer_overridden",
  "slide_answered",
  "slide_carried",
  "demo_feedback",
  "sitting_opened",
  "close_nudged",
  "rest_revived",
];

/**
 * A second walk of the log, keyed like `extract`'s rows (`session:idle seq`),
 * for what began each turn and where the session stood when it did. Kept
 * apart from `extract` so the rows every other mode scores are untouched.
 */
async function turnStarts(path: string): Promise<Map<string, TurnStart>> {
  const db = await openLog(path);
  const out = new Map<string, TurnStart>();
  interface S {
    status: string;
    rest: RestVerdict | null;
    sent: string[];
    turn: TurnStart | null;
    ended: TurnStart | null;
    cli: string | null;
    cwd: string | null;
  }
  const state = new Map<string, S>();
  const cursor = events(
    db,
    `type in ('status','rest',${SENT.map((t) => `'${t}'`).join(",")})
       or (type = 'sdk' and payload ->> 'type' = 'system' and payload ->> 'subtype' = 'init')`,
  );
  for await (const e of cursor) {
    let s = state.get(e.session_id);
    if (!s) state.set(e.session_id, (s = { status: "", rest: null, sent: [], turn: null, ended: null, cli: null, cwd: null }));
    const p = JSON.parse(e.payload) as Record<string, unknown>;
    if (e.type === "sdk") {
      s.cli = String(p.session_id ?? "") || s.cli;
      // The first cwd is where the CLI filed the transcript.
      s.cwd ??= typeof p.cwd === "string" ? p.cwd : null;
      if (s.turn) s.turn.cliSessionId = s.cli;
      continue;
    }
    if (e.type === "rest") {
      const verdict = { state: p.state, line: p.line, said: p.said } as RestVerdict;
      s.rest = verdict;
      if (s.ended && !s.ended.logged) s.ended.logged = verdict;
      continue;
    }
    if (e.type !== "status") {
      s.sent.push(e.type);
      continue;
    }
    const status = String(p.status ?? "");
    if (status === "running" && (s.status === "idle" || s.status === "starting")) {
      s.turn = { began: e.created_at, starters: s.sent, standing: s.rest, logged: null, cliSessionId: s.cli, cwd: s.cwd };
      s.ended = null;
    } else if (status === "idle" && s.turn) {
      s.turn.starters = s.sent;
      out.set(`${e.session_id}:${e.seq}`, s.turn);
      s.ended = s.turn;
      s.turn = null;
      s.sent = [];
      s.rest = null;
    } else if (status === "idle") {
      s.sent = [];
      s.rest = null;
    }
    s.status = status;
  }
  await db.close();
  return out;
}

interface PeerScored {
  sessionId: string;
  seq: number;
  at: string;
  kind: string;
  from: string;
  peerText: string;
  standing: RestVerdict | null;
  logged: RestVerdict | null;
  /** The live platform's answer now: a new ask, or null for "carried". */
  verdict: RestVerdict | null;
  /** How it was reached: the peer question, or the full rubric with nothing standing. */
  judged: "peer" | "full";
  text: string;
}

/**
 * Replay every peer-started turn the log holds and read the difference.
 *
 * The number that matters is the push: a turn the old prompt judged
 * `needs_you` pushed (or re-pushed a standing ask), and under AFK-457 a
 * carried turn sends nothing. Every such row is printed in full, because the
 * todo asks for each to be read by hand: a genuine new ask the peer question
 * carried is the one failure that costs the user something.
 */
async function replayPeer(path: string) {
  const rows = (await extract(path)).filter((r) => !since || r.at >= since);
  const starts = await turnStarts(path);
  const candidates: { row: Row; start: TurnStart; peer: PeerMessage }[] = [];
  let noTranscript = 0;
  for (const row of rows) {
    const start = starts.get(`${row.sessionId}:${row.seq}`);
    if (!start || start.starters.length || !start.cliSessionId) continue;
    const file = transcriptPath(start.cwd ?? "", start.cliSessionId);
    if (!file) {
      noTranscript += 1;
      continue;
    }
    const peer = await peerWaker(file, Date.parse(start.began));
    if (peer) candidates.push({ row, start, peer });
  }
  // The latest `sample` of them; `slice(-0)` would be all of them, not none.
  const picked = sample > 0 ? candidates.slice(-sample) : [];
  console.log(
    `${candidates.length} peer-started turn-end(s)${since ? ` since ${since}` : ""} · ${noTranscript} self-started with no transcript · classifying ${picked.length}`,
  );
  if (out) writeFileSync(out, "");
  const scored: PeerScored[] = [];
  const queue = [...picked];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const turn = { ...c.row, user: "", peer: c.peer };
        const verdict = c.start.standing
          ? await classifyPeerTurn(turn, c.start.standing, model, rubric)
          : await classifyRest(turn, model, REST_RUBRIC);
        const record: PeerScored = {
          sessionId: c.row.sessionId,
          seq: c.row.seq,
          at: c.row.at,
          kind: c.row.kind,
          from: c.peer.from,
          peerText: c.peer.text.slice(0, 400),
          standing: c.start.standing,
          logged: c.start.logged,
          verdict,
          judged: c.start.standing ? "peer" : "full",
          text: c.row.text,
        };
        scored.push(record);
        if (out) appendFileSync(out, JSON.stringify(record) + "\n");
      }
    }),
  );
  printPeer(scored);
}

function printPeer(scored: PeerScored[]) {
  const pushedBefore = (r: PeerScored) => !r.logged || r.logged.state === "needs_you" || r.logged.state === "stalled" || r.logged.state === "finished";
  const pushesNow = (r: PeerScored) =>
    r.judged === "peer" ? r.verdict !== null : !r.verdict || r.verdict.state !== "waiting";
  const tally = new Map<string, number>();
  for (const r of scored) {
    const key = `${r.judged} · logged ${r.logged?.state ?? "(none)"} → ${r.judged === "peer" ? (r.verdict ? "new ask" : "carried") : (r.verdict?.state ?? "(unparsed)")}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  console.log(`\n${scored.length} peer-started turn-end(s)`);
  for (const [k, v] of [...tally.entries()].sort()) console.log(`  ${String(v).padStart(4)}  ${k}`);
  console.log(
    `push-eligible before: ${scored.filter(pushedBefore).length} · now: ${scored.filter(pushesNow).length}`,
  );
  const read = scored.filter((r) => r.judged === "peer" && r.logged?.state === "needs_you" && !r.verdict);
  console.log(`\n${read.length} turn(s) the old prompt called needs_you and the peer question carries — read each:`);
  for (const r of read) {
    console.log("─".repeat(78));
    console.log(`${r.sessionId} seq ${r.seq} · ${r.at} · ${r.kind} · from ${r.from}`);
    console.log(`standing: ${r.standing?.state} — ${r.standing?.line}`);
    console.log(`logged:   ${r.logged?.state} — ${r.logged?.line}`);
    console.log(`peer said: ${r.peerText.replace(/\s+/g, " ").slice(0, 200)}`);
    console.log(`final message (tail):\n${r.text.slice(-600)}`);
  }
}

/* ---------------------------------------------------------------------------
 * Live verdicts (AFK-291)
 * ------------------------------------------------------------------------- */

/**
 * Everything afk writes when it sends a turn in, a peer's revive of a parked
 * Do included — the turn's starter, where one is logged.
 */
const STARTERS = [...SENT, "peer_message_revived"];

/** One logged `rest` — the last one of its rest period — and what came after it. */
interface LiveRest {
  sessionId: string;
  seq: number;
  at: string;
  kind: string;
  /** The ref of the todo a todo session is on. */
  todo: string | null;
  state: string;
  said?: string;
  line: string;
  /** Carried from where the session stood (AFK-457), not judged by the classifier. */
  carried: boolean;
  realTasks: number;
  todoOpen?: boolean | null;
  ms: number;
  /**
   * What began the next turn: a starter's event type (`user_input`, …), or
   * `self` when afk sent nothing in — a task's notification, a peer's message
   * through the CLI, the session's own work — or `ended:<by>` when the session
   * ended first, or `still` when nothing has happened since.
   */
  next: string;
  nextAt: string | null;
  /** What the user said, when it was the user. */
  reply: string;
  /** For a `waiting` rest on a real task: when the last real task ended with the session still at rest. */
  tasksEndedAt: string | null;
  /**
   * The process went away under the rest and was started again — a platform
   * restart, a crash — so whatever it was waiting on died with it.
   */
  restarted: boolean;
}

/** A session the platform ended on a `finished` verdict, and what revived it. */
interface FinishedEnd {
  sessionId: string;
  at: string;
  kind: string;
  line: string;
  /** The starter's event type, `self` if a turn began with none logged, or null if never revived. */
  revivedBy: string | null;
  revivedAt: string | null;
  reply: string;
}

/**
 * One walk of the log from the first `rest` event (or `--since`), labelling
 * each rest by what the log shows next. No model is called: these are the
 * verdicts the platform acted on.
 *
 * Only the last `rest` of a rest period counts — a peer-started turn writes
 * the carried state, then may replace it when `classifyPeerLater` answers —
 * because that is the one the session was standing on when the next thing
 * happened.
 */
async function walkLive(db: Driver) {
  const { kinds, attached } = await sessionKinds(db);
  const todos = new Map<string, { ref: string; closedAt: string | null }>();
  for (const r of (await db.query("select id, ref, closed_at from todos", [])).rows as {
    id: string;
    ref: string;
    closed_at: string | null;
  }[]) {
    todos.set(r.id, { ref: r.ref, closedAt: r.closed_at });
  }
  const first = ((await db.query("select min(created_at) m from session_events where type = 'rest'", [])).rows[0] as { m: string | null }).m;
  const from = since ?? first;
  const rests: LiveRest[] = [];
  const ends: FinishedEnd[] = [];
  let idles = 0;
  if (!from) return { from, rests, ends, idles, todos, attached };

  interface S {
    status: string;
    rest: LiveRest | null;
    real: number;
    sent: { type: string; at: string; text: string }[];
    endedBy: string | null;
    end: FinishedEnd | null;
    lastLine: string;
  }
  const state = new Map<string, S>();
  const resolve = (s: S, next: string, at: string | null, reply = "") => {
    if (!s.rest) return;
    rests.push({ ...s.rest, next, nextAt: at, reply: reply.slice(0, 300) });
    s.rest = null;
  };
  const cursor = events(
    db,
    `created_at >= $1
       and (type in ('status','rest','session_ended',${STARTERS.map((t) => `'${t}'`).join(",")})
            or (type = 'sdk' and payload ->> 'type' = 'system' and payload ->> 'subtype' = 'background_tasks_changed'))`,
    [from],
  );
  for await (const e of cursor) {
    let s = state.get(e.session_id);
    if (!s) {
      state.set(e.session_id, (s = { status: "", rest: null, real: 0, sent: [], endedBy: null, end: null, lastLine: "" }));
    }
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type === "sdk") {
      const real = ((p.tasks ?? []) as Record<string, unknown>[])
        .map((t) => ({
          taskType: String(t.task_type),
          description: String(t.description ?? ""),
          ambient: typeof t.ambient === "boolean" ? t.ambient : undefined,
        }))
        .filter((t) => !isAmbient(t)).length;
      if (s.rest && s.status === "idle" && s.rest.state === "waiting" && s.real > 0 && real === 0) {
        s.rest.tasksEndedAt ??= e.created_at;
      }
      s.real = real;
      continue;
    }
    if (e.type === "rest") {
      const todoId = attached.get(e.session_id);
      s.rest = {
        sessionId: e.session_id,
        seq: e.seq,
        at: e.created_at,
        kind: kinds.get(e.session_id) ?? "unknown",
        todo: todoId ? (todos.get(todoId)?.ref ?? null) : null,
        state: String(p.state),
        said: typeof p.said === "string" ? p.said : undefined,
        line: String(p.line ?? ""),
        carried: p.carried === true,
        realTasks: Number(p.realTasks ?? 0),
        todoOpen: p.todoOpen as boolean | null | undefined,
        ms: Number(p.ms ?? 0),
        next: "",
        nextAt: null,
        reply: "",
        tasksEndedAt: null,
        restarted: false,
      };
      s.lastLine = s.rest.line;
      // A verdict that lands behind an ending — a Do's `close_todo` — has
      // nothing after it to be read against.
      if (s.status === "ended" || s.status === "error") resolve(s, `ended:${s.endedBy ?? s.status}`, e.created_at);
      continue;
    }
    if (e.type === "session_ended") {
      s.endedBy = String(p.by ?? "");
      if (p.by === "finished") {
        s.end = {
          sessionId: e.session_id,
          at: e.created_at,
          kind: kinds.get(e.session_id) ?? "unknown",
          line: s.lastLine,
          revivedBy: null,
          revivedAt: null,
          reply: "",
        };
      }
      continue;
    }
    if (e.type !== "status") {
      s.sent.push({ type: e.type, at: e.created_at, text: e.type === "user_input" ? String(p.text ?? "") : "" });
      continue;
    }
    const status = String(p.status ?? "");
    if (status === "starting" && s.rest && s.status === "idle") s.rest.restarted = true;
    if (status === "idle") {
      // An idle with no turn between: whatever stood is superseded unread.
      resolve(s, "idle", e.created_at);
      idles += 1;
      s.sent = [];
    } else if (status === "ended" || status === "error") {
      resolve(s, `ended:${s.endedBy ?? status}`, e.created_at);
      s.endedBy = null;
      s.sent = [];
    } else if (status !== "starting" && (s.status === "idle" || s.status === "starting")) {
      // A turn began. What afk sent in since the rest is what began it.
      const starter = s.sent[0];
      resolve(s, starter?.type ?? "self", e.created_at, starter?.text);
      if (s.end) {
        ends.push({ ...s.end, revivedBy: starter?.type ?? "self", revivedAt: e.created_at, reply: (starter?.text ?? "").slice(0, 300) });
        s.end = null;
      }
      s.sent = [];
    }
    s.status = status;
  }
  for (const s of state.values()) {
    resolve(s, "still", null);
    if (s.end) ends.push(s.end);
  }
  return { from, rests, ends, idles, todos, attached };
}

/** A duration between two ISO times, as a person would say it. */
function span(a: string, b: string | null): string {
  if (!b) return "—";
  const m = (Date.parse(b) - Date.parse(a)) / 60_000;
  if (m < 1) return `${Math.round(m * 60)}s`;
  if (m < 90) return `${Math.round(m)}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

function minutes(a: string, b: string | null): number {
  return b ? (Date.parse(b) - Date.parse(a)) / 60_000 : Infinity;
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "—");

function tally<T>(xs: T[], key: (x: T) => string): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ") || "none";
}

/** The session's last words before `seq` — the main thread's, never a subagent's. */
async function finalText(db: Driver, sessionId: string, seq: number): Promise<string> {
  const rows = (
    await db.query(
      `select payload from session_events
        where session_id = $1 and seq < $2 and type = 'sdk' and payload ->> 'type' = 'assistant'
        order by seq desc limit 60`,
      [sessionId, seq],
    )
  ).rows as { payload: string }[];
  for (const r of rows) {
    const p = JSON.parse(r.payload) as Record<string, unknown>;
    if (p.parent_tool_use_id) continue;
    const content = ((p.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
    const text = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => String(c.text).trim()).filter(Boolean);
    if (text.length) return text[text.length - 1];
  }
  return "";
}

/**
 * Score the verdicts the platform acted on (AFK-291).
 *
 * The replay above settled every rule before it shipped; this is what tells
 * anyone whether the rules still hold now that the verdict silences pushes
 * and ends sessions. Each section is a rate with its cases beneath, newest
 * first, and the same warning as the replay's table applies: what happened
 * next is a place to look, not the truth. Read the cases.
 *
 * 1. **Drift** — the judged verdicts by week. A Haiku version or a rubric
 *    edit shows here first.
 * 2. **A `finished` session ended, then revived** — how soon, and by whom. A
 *    wrong `finished` costs one revive, so this is a rate to watch; the
 *    user's own revives within the hour are the ones worth reading.
 * 3. **A `waiting` rest the user spoke into first** — the verdict sent no
 *    push. Read by hand: a reply does not mean the session needed one.
 * 4. **A `waiting` rest whose real tasks all ended, and nothing woke it** —
 *    the guard believed the session and the session never came back by
 *    itself. The dangerous one.
 * 5. **A Do that said `finished` on a todo still open** — demoted to
 *    `needs_you` (AFK-292), or left standing by a carve-out — and whether the
 *    todo closed after.
 */
async function scoreLive(path: string) {
  const db = await openLog(path);
  const { from, rests, ends, idles, todos, attached } = await walkLive(db);
  if (!from) {
    console.log("No `rest` events in this store: the deployed release predates AFK-267.");
    return;
  }
  const newest = <T extends { at: string }>(xs: T[]) => [...xs].sort((a, b) => b.at.localeCompare(a.at)).slice(0, cases);
  const judged = rests.filter((r) => !r.carried);
  console.log(
    `${rests.length} rest(s) since ${from.slice(0, 10)} (one per rest period: ${judged.length} judged, ${rests.length - judged.length} carried)` +
      ` · ${idles} idle turn-end(s), ${pct(idles - rests.length, idles)} with no rest at all` +
      " (said nothing, a turn began inside the settle, or the call failed)",
  );

  // 1. Drift.
  console.log("\n## 1. Judged verdicts by week\n");
  const states = ["needs_you", "waiting", "finished", "stalled"];
  console.log("week of".padEnd(12) + "n".padStart(6) + states.map((s) => s.padStart(11)).join("") + "  guarded  median call");
  const weeks = new Map<string, LiveRest[]>();
  for (const r of judged) weeks.set(weekOf(r.at), [...(weeks.get(weekOf(r.at)) ?? []), r]);
  for (const [w, rs] of [...weeks.entries()].sort()) {
    const ms = rs.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rs.length / 2)];
    console.log(
      w.padEnd(12) +
        String(rs.length).padStart(6) +
        states.map((s) => pct(rs.filter((r) => r.state === s).length, rs.length).padStart(11)).join("") +
        pct(rs.filter((r) => r.said).length, rs.length).padStart(9) +
        `${(ms / 1000).toFixed(1)}s`.padStart(13),
    );
  }
  console.log(`\nby kind: ${tally(judged, (r) => `${r.kind} ${r.state}`)}`);

  // 2. Finished, ended, revived.
  console.log("\n## 2. Sessions ended on `finished`, and what revived them\n");
  const revived = ends.filter((e) => e.revivedBy);
  const byUser = revived.filter((e) => e.revivedBy === "user_input");
  const soon = byUser.filter((e) => minutes(e.at, e.revivedAt) <= 60);
  console.log(
    `${ends.length} ended · ${revived.length} revived (${pct(revived.length, ends.length)}) · ` +
      `by the user ${byUser.length}, within the hour ${soon.length} (${pct(soon.length, ends.length)} of ended)`,
  );
  console.log(`ended, by kind: ${tally(ends, (e) => e.kind)}`);
  console.log(`revived by: ${tally(revived, (e) => e.revivedBy!)}`);
  const buckets = [["<10m", 10], ["<1h", 60], ["<24h", 1440], ["later", Infinity]] as const;
  console.log(
    "revived after: " +
      buckets
        .map(([label, max], i) => `${label} ${revived.filter((e) => { const m = minutes(e.at, e.revivedAt); return m < max && (i === 0 || m >= buckets[i - 1][1]); }).length}`)
        .join(" · "),
  );
  console.log(`\nThe user's revives, newest first (${Math.min(cases, byUser.length)} of ${byUser.length}):`);
  for (const e of newest(byUser)) {
    console.log("─".repeat(78));
    console.log(`${e.sessionId.slice(0, 8)} · ${e.at.slice(0, 16)} · ${e.kind} · revived ${span(e.at, e.revivedAt)} later`);
    console.log(`finished: ${e.line}`);
    console.log(`user said: ${e.reply.replace(/\s+/g, " ").slice(0, 240)}`);
  }

  // 3. Waiting, then the user.
  console.log("\n## 3. `waiting` rests, and what began the next turn\n");
  const waiting = rests.filter((r) => r.state === "waiting");
  for (const [label, rs] of [
    ["judged", waiting.filter((r) => !r.carried)],
    ["carried", waiting.filter((r) => r.carried)],
  ] as const) {
    console.log(`${label} (${rs.length}): ${tally(rs, (r) => r.next.startsWith("ended:") ? "ended" : r.next)}`);
  }
  const spoke = waiting.filter((r) => !r.carried && r.next === "user_input");
  console.log(
    `\n${spoke.length} judged \`waiting\` rest(s) the user spoke into first (${pct(spoke.length, waiting.filter((r) => !r.carried).length)}). ` +
      `Read them: a reply does not mean the session needed one. Newest ${Math.min(cases, spoke.length)}:`,
  );
  for (const r of newest(spoke)) {
    console.log("─".repeat(78));
    console.log(`${r.sessionId.slice(0, 8)} seq ${r.seq} · ${r.at.slice(0, 16)} · ${r.kind}${r.todo ? ` · ${r.todo}` : ""} · ${r.realTasks} real task(s) · user ${span(r.at, r.nextAt)} later`);
    console.log(`waiting: ${r.line}`);
    console.log(`final message (tail): ${(await finalText(db, r.sessionId, r.seq)).replace(/\s+/g, " ").slice(-400)}`);
    console.log(`user said: ${r.reply.replace(/\s+/g, " ").slice(0, 240)}`);
  }

  // 4. Waiting on a real task, and nothing woke it.
  console.log("\n## 4. `waiting` on a real task: did the session come back by itself?\n");
  const onTask = waiting.filter((r) => r.realTasks > 0);
  const how = (r: LiveRest) =>
    r.restarted
      ? "its process was restarted under it"
      : r.next === "self"
        ? "came back by itself"
        : r.next === "user_input"
          ? "the user woke it"
          : r.next === "still"
            ? "still at rest"
            : r.next.startsWith("ended:")
              ? `ended (${r.next.slice(6)})`
              : `woken by ${r.next}`;
  console.log(`${onTask.length} rest(s) waiting on a real task: ${tally(onTask, how)}`);
  const drained = onTask.filter((r) => r.tasksEndedAt);
  console.log(
    `${drained.length} saw every real task end while at rest, and ` +
      `${drained.filter((r) => how(r) !== "came back by itself").length} of those did not come back by itself`,
  );
  const bare = waiting.filter((r) => r.realTasks === 0);
  console.log(
    `${bare.length} \`waiting\` rest(s) with no real task live — carried, or a named wake (AFK-508): ` +
      tally(bare, (r) => `${r.carried ? "carried" : "judged"}→${r.next.startsWith("ended:") ? "ended" : r.next}`),
  );
  // Ended and still are the session's business — a park, a stop — unless
  // nothing ever ended it; the ones to read are where a human had to step in
  // or the wait died with the process.
  const stranded = onTask.filter((r) => r.restarted || r.next === "user_input" || r.next === "still");
  console.log(
    `\nThe guard believed it and nothing it waited on woke it: ${stranded.length} (${pct(stranded.length, onTask.length)}), newest ${Math.min(cases, stranded.length)}:`,
  );
  for (const r of newest(stranded)) {
    console.log("─".repeat(78));
    console.log(
      `${r.sessionId.slice(0, 8)} seq ${r.seq} · ${r.at.slice(0, 16)} · ${r.kind}${r.todo ? ` · ${r.todo}` : ""} · ${how(r)}` +
        (r.nextAt ? ` ${span(r.at, r.nextAt)} later` : "") +
        (r.tasksEndedAt ? ` · its tasks ended ${span(r.at, r.tasksEndedAt)} in` : " · its tasks never reported ending"),
    );
    console.log(`waiting: ${r.line}`);
    console.log(`final message (tail): ${(await finalText(db, r.sessionId, r.seq)).replace(/\s+/g, " ").slice(-300)}`);
    if (r.reply) console.log(`user said: ${r.reply.replace(/\s+/g, " ").slice(0, 200)}`);
  }

  // 5. A Do finished on an open todo.
  console.log("\n## 5. A Do that said `finished` on a todo still open\n");
  const doFinished = rests.filter((r) => r.kind === "do/todo" && r.todoOpen === true && (r.said === "finished" || r.state === "finished"));
  const closedAfter = (r: LiveRest) => {
    const id = attached.get(r.sessionId);
    const closed = id ? todos.get(id)?.closedAt : null;
    return closed && closed > r.at ? closed : null;
  };
  const demoted = doFinished.filter((r) => r.said === "finished");
  const standing = doFinished.filter((r) => r.state === "finished");
  console.log(`${doFinished.length} rest(s) · ${demoted.length} demoted to needs_you · ${standing.length} left \`finished\` by a carve-out`);
  console.log(`next: ${tally(doFinished, (r) => r.next)}`);
  console.log(
    `the todo closed: within the hour ${doFinished.filter((r) => minutes(r.at, closedAfter(r)) <= 60).length} · ` +
      `later ${doFinished.filter((r) => { const m = minutes(r.at, closedAfter(r)); return m > 60 && m < Infinity; }).length} · ` +
      `not since ${doFinished.filter((r) => !closedAfter(r)).length}`,
  );
  console.log(`\nNewest ${Math.min(cases, doFinished.length)}:`);
  for (const r of newest(doFinished)) {
    console.log("─".repeat(78));
    console.log(
      `${r.todo ?? r.sessionId.slice(0, 8)} · ${r.at.slice(0, 16)} · ${r.said ? "demoted" : "left finished"}${r.carried ? " (carried)" : ""} · ` +
        `then ${r.next}${r.nextAt ? ` ${span(r.at, r.nextAt)} later` : ""} · closed ${closedAfter(r) ? `${span(r.at, closedAfter(r))} later` : "not since"}`,
    );
    console.log(`finished: ${r.line}`);
  }
  await db.close();
}

/* ---------------------------------------------------------------------------
 * The hand-over guards over the logged verdicts (AFK-1590)
 * ------------------------------------------------------------------------- */

/**
 * One judged `rest`, with what the hand-over guards read: the turn's calls
 * (name and input) and the verdict's line, and what the user said next.
 */
interface HandoverRest {
  ref: string;
  at: string;
  kind: string;
  state: string;
  line: string;
  tools: { name: string; input: unknown }[];
  /** The user's next message into the session, or null if they never typed again. */
  reply: string | null;
}

/**
 * Re-apply `guardHandedOver` and `guardOwnLine` to the `rest` verdicts the
 * platform logged for one kind of session between `--since` and `--until`,
 * and print each verdict they move, with what the user said next.
 *
 * No model is called, and nothing has to be: both guards only move a
 * `finished` the model already gave, one on the turn's tool calls and one on
 * the verdict's own line, so the logged verdict is the model's half of the
 * answer. A fresh run would move about 7% of verdicts by itself (AFK-278
 * measured 10 of 136), which would blur exactly the list this prints.
 *
 * A turn is everything between one `rest` and the next, carried ones
 * included, since a peer's turn writes one; only the rests the model judged
 * (not `carried`) are scored, because a carried rest repeats the standing
 * verdict. The turn's calls are its top-level `tool_use` blocks, a
 * subagent's left out as `LiveSession.recordTurn` leaves them.
 *
 * **`--rests <file>`** reads the same rows from a JSON-lines file instead of
 * a database, one `HandoverRest` a line with `tools` as `[name, draft]`
 * pairs: how a session with `query_history` and no store credential feeds it
 * the real board's log (AFK-1590). Such a file need only carry the
 * `finished` rests, the only state either guard moves.
 */
async function replayHandovers(path: string | undefined) {
  const prefix = kind ?? "explore/";
  const file = flagValue("--rests");
  const rests = file ? restsFromFile(file) : await restsFromLog(path!, prefix);
  const scored = rests.filter((r) => r.kind.startsWith(prefix) && (!since || r.at >= since) && (!until || r.at < until));
  const moved: { rest: HandoverRest; now: RestVerdict; by: string }[] = [];
  for (const rest of scored) {
    if (rest.state !== "finished") continue;
    let handedOver = false;
    for (const t of rest.tools) handedOver = handOverStep(t.name, t.input) ?? handedOver;
    const was: RestVerdict = { state: "finished", line: rest.line };
    const byTools = guardHandedOver(was, rest.kind, handedOver);
    const now = guardOwnLine(byTools, rest.kind);
    if (now.state === was.state) continue;
    moved.push({ rest, now, by: byTools.state !== was.state ? "hand-over" : "own line" });
  }
  const finished = scored.filter((r) => r.state === "finished").length;
  console.log(
    `${scored.length} judged rest(s) of ${prefix}* sessions${since ? ` from ${since}` : ""}${until ? ` to ${until}` : ""}` +
      `${file ? ` (from ${file})` : ""} · ${finished} finished · ${moved.length} moved to needs_you ` +
      `(${moved.filter((m) => m.by === "hand-over").length} by the hand-over, ${moved.filter((m) => m.by === "own line").length} by the own line)`,
  );
  for (const { rest, now, by } of moved) {
    console.log(
      `\n${rest.ref} · ${rest.at.slice(0, 16)} · ${by} → ${now.state}\n` +
        `  finished: ${rest.line}\n` +
        `  then: ${rest.reply === null ? "nobody typed into it again" : rest.reply}`,
    );
  }
}

function restsFromFile(file: string): HandoverRest[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const o = JSON.parse(l) as Omit<HandoverRest, "tools"> & { tools: [string, boolean | null][] };
      return { ...o, tools: o.tools.map(([name, draft]) => ({ name, input: { draft: draft === true } })) };
    });
}

/** The same rows, walked out of a store's log (`openLog`). */
async function restsFromLog(path: string, prefix: string): Promise<HandoverRest[]> {
  const db = await openLog(path);
  const { kinds } = await sessionKinds(db);
  const ids = [...kinds].filter(([, k]) => k.startsWith(prefix)).map(([id]) => id);
  const refs = new Map<string, string>();
  for (const r of (await db.query("select id, ref from sessions where ref is not null", [])).rows as {
    id: string;
    ref: string;
  }[]) {
    refs.set(r.id, r.ref);
  }
  // A day early, so the turn behind the first rest in the window is whole.
  const lead = since ? new Date(Date.parse(since) - 86_400_000).toISOString() : "1970-01-01";
  const tools = new Map<string, HandoverRest["tools"]>();
  const awaitingReply = new Map<string, HandoverRest[]>();
  const rests: HandoverRest[] = [];
  const cursor = events(
    db,
    // The ids go as one JSON text: the driver passes a JS array as a string.
    "session_id::text in (select json_array_elements_text($1::json)) and created_at >= $2 and created_at < $3 and type in ('rest','sdk','user_input')",
    [JSON.stringify(ids), lead, until ?? "9999-12-31"],
  );
  try {
    for await (const e of cursor) {
      const sid = e.session_id;
      let p: Record<string, unknown>;
      try {
        p = JSON.parse(e.payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (e.type === "user_input") {
        for (const r of awaitingReply.get(sid) ?? []) r.reply = String(p.text ?? "").replace(/\s+/g, " ").slice(0, 60);
        awaitingReply.delete(sid);
        continue;
      }
      if (e.type === "sdk") {
        if (p.type !== "assistant" || p.parent_tool_use_id) continue;
        const content = ((p.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
        for (const c of content) {
          if (c.type === "tool_use") tools.set(sid, [...(tools.get(sid) ?? []), { name: String(c.name), input: c.input }]);
        }
        continue;
      }
      // A rest: the turn behind it is over, whatever is scored.
      const turn = tools.get(sid) ?? [];
      tools.delete(sid);
      if (p.carried) continue;
      const rest: HandoverRest = {
        ref: refs.get(sid) ?? sid.slice(0, 8),
        at: new Date(e.created_at).toISOString(),
        kind: kinds.get(sid) ?? "",
        state: String(p.state ?? ""),
        line: String(p.line ?? ""),
        tools: turn,
        reply: null,
      };
      rests.push(rest);
      awaitingReply.set(sid, [...(awaitingReply.get(sid) ?? []), rest]);
    }
  } finally {
    await db.close();
  }
  return rests;
}


/* ---------------------------------------------------------------------------
 * The run
 * ------------------------------------------------------------------------- */

async function main() {
  if (handoversMode) {
    if (!dbPath && !flagValue("--rests")) {
      console.error("--handovers needs the db path, or --rests <file>.");
      process.exit(1);
    }
    await replayHandovers(dbPath);
    return;
  }
  if (liveMode) {
    if (!dbPath) {
      console.error("--live needs the db path.");
      process.exit(1);
    }
    await scoreLive(dbPath);
    return;
  }
  if (peerMode) {
    if (score) {
      printPeer(
        readFileSync(score, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as PeerScored),
      );
      return;
    }
    if (!dbPath) {
      console.error("--peer needs the db path.");
      process.exit(1);
    }
    if (process.env.VITEST) {
      console.error("VITEST is set — the classifiers will not spawn. Unset it.");
      process.exit(1);
    }
    await replayPeer(dbPath);
    return;
  }
  if (score) {
    const scored = readFileSync(score, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Scored);
    console.log(`${scored.length} scored turn-end(s) from ${score}`);
    // The table below is what the guard in the tree says *now*, which is the
    // "after" the todo asks for; `reguard` names every row where that differs
    // from what the run recorded, which is the "before".
    if (dbPath) await joinFromLog(dbPath, scored);
    reguard(scored);
    if (cell) printCell(scored, cell);
    else table(scored);
    return;
  }

  if (!dbPath) {
    console.error("a db path is needed to classify; only --score runs without one.");
    process.exit(1);
  }
  const all = await extract(dbPath);
  const rows = all.filter((r) => (!only || r.stratum === only) && (!kind || r.kind === kind));
  if (!rows.length) {
    console.error(
      `no turn-ends in ${[only && `stratum ${only}`, kind && `kind ${kind}`].filter(Boolean).join(" and ")}`,
    );
    process.exit(1);
  }
  const population = new Map<string, number>();
  for (const r of rows) population.set(r.stratum, (population.get(r.stratum) ?? 0) + 1);
  console.log(
    `${rows.length} turn-end(s) in the log · ` +
      [...population.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", "),
  );

  const picked = stratifiedSample(rows, sample);
  console.log(
    `classifying ${picked.length} · model ${model} · rubric ${rubricFile ?? "in use"}` +
      (out ? ` · appending to ${out}` : ""),
  );
  if (out) writeFileSync(out, "");

  // The `VITEST` short-circuit in `classifyRest` makes it answer null without
  // spawning. That is right for the suite and fatal here, so say so loudly
  // rather than printing a table of zeroes.
  if (process.env.VITEST) {
    console.error("VITEST is set — classifyRest will not spawn. Unset it.");
    process.exit(1);
  }

  const scored: Scored[] = [];
  let done = 0;
  const queue = [...picked];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        const verdict = await classifyRest(row, model, rubric);
        const record: Scored = {
          sessionId: row.sessionId,
          seq: row.seq,
          stratum: row.stratum,
          kind: row.kind,
          verdict,
          declared: row.declared,
          todoOpen: row.todoOpen,
          handedOver: row.handedOver,
          text: row.text,
          reply: row.reply,
          tasks: row.tasks,
        };
        scored.push(record);
        // Appended as it goes, so a run that is stopped — or that dies
        // halfway through four hundred spawns — keeps what it paid for.
        if (out) appendFileSync(out, JSON.stringify(record) + "\n");
        done += 1;
        if (done % 20 === 0) console.log(`  ${done}/${picked.length}`);
      }
    }),
  );

  const unparsed = scored.filter((s) => !s.verdict).length;
  console.log(`\n${scored.length} classified · ${unparsed} unparsed (each reads needs_you)`);
  table(scored);
  if (cell) printCell(scored, cell);
  if (out) console.log(`\n--score ${out} --cell <stratum>/<state> to read a cell case by case.`);
}

void main();
