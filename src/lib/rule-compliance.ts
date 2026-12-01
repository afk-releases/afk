/**
 * How often Do sessions keep the agent-prose rules that ask for a tool call,
 * counted from their transcripts in `session_events` rather than scored by a
 * model (AFK-81, AFK-110's method). A rule asking for a manner, a judgement or
 * a restraint has no count here: that wants a scoring function nobody has
 * built yet.
 *
 * Three parts. `sessionRowsSql` is one read-only statement that turns each
 * Do session started in a window into one row of counts. `cellsSql` wraps it
 * and folds those rows by each rule in `RULES`, written as SQL over a row,
 * into a cell per rule and day, either side of the commit that added the rule.
 * Either runs as it is on afk-pg's replica, from `scripts/rule-compliance.mts`
 * or pasted into `query_history` a day at a time (its ten seconds hold about
 * a day of Do sessions), and only counts leave it, never transcript text.
 * `report` sums the cells per week and per side, and prices each rule: the
 * assistant messages spent on its calls and that share of session time, the
 * other half of a no-op test.
 *
 * Assistant content is grouped by `message.id`: the SDK writes each content
 * block as an event of its own, so a message is one turn of the model however
 * many events carry it. A subagent's messages (`parent_tool_use_id`) are not
 * the session's own and are left out.
 */

import { weekOf } from "./utc-week";

/** One Do session's counts, as `sessionRowsSql` returns them. */
export interface SessionRow {
  session_id: string;
  ref: string | null;
  created_at: string;
  /** Distinct assistant messages: the model's turns, tool calls included. */
  messages: number;
  /** `result` events: turns the session ended. */
  turns: number;
  /** Summed `duration_ms` of those results. */
  duration_ms: number;
  close_calls: number;
  /** Tool calls after the last `close_todo`; null where it never closed. */
  calls_after_close: number | null;
  /** Confirming `land` calls (with `what`) after a `land` result naming overlaps with a live session, or with none said (before AFK-1405). */
  overlap_lands: number;
  /** Of those, how many had messaged every session the overlaps name, by ref, before landing. */
  overlap_lands_messaged: number;
  /** Write/Edit calls making a TODO.md or adding a `// TODO` / `# TODO` line. */
  todo_writes: number;
  add_todos: number;
  /** `ask_questions` or `AskUserQuestion` calls. */
  form_questions: number;
  /** Turns whose last word to the user was a question in prose. */
  prose_questions: number;
  permission_denials: number;
  send_messages: number;
  msgs_close: number;
  msgs_land_message: number;
  msgs_ask: number;
  msgs_add_todo: number;
}

/** A `// TODO`, `# TODO` or `/* TODO` marker, but not a ref like `// TODO-135`. */
const TODO_MARKER = String.raw`(//|#|/\*)[ \t]*TODO(?![-\w])`;

function isoOf(when: string | Date): string {
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) throw new Error(`not a time: ${String(when)}`);
  return d.toISOString();
}

/**
 * One row per Do session started in [from, to). Times are literals rather
 * than parameters so the statement pastes into `query_history` as it is.
 */
export function sessionRowsSql(window: { from: string | Date; to: string | Date }): string {
  const from = isoOf(window.from);
  const to = isoOf(window.to);
  return `WITH s AS (
  SELECT s.id, coalesce(t.ref, s.ref) AS ref, s.created_at FROM sessions s LEFT JOIN todos t ON t.id = s.attach_id
  WHERE s.mode = 'do' AND s.created_at >= '${from}' AND s.created_at < '${to}'
),
ev AS (
  SELECT e.session_id, e.seq, e.payload::jsonb AS p
  FROM session_events e JOIN s ON s.id = e.session_id
  WHERE e.type = 'sdk'
),
blocks AS (
  SELECT ev.session_id, ev.seq, b.ord, ev.p->'message'->>'id' AS mid, b.value->>'type' AS kind,
         b.value->>'name' AS name, b.value->'input' AS input, b.value->>'id' AS use_id, b.value->>'text' AS text
  FROM ev CROSS JOIN LATERAL jsonb_array_elements(ev.p->'message'->'content') WITH ORDINALITY b(value, ord)
  WHERE ev.p->>'type' = 'assistant' AND ev.p->>'parent_tool_use_id' IS NULL
    AND jsonb_typeof(ev.p->'message'->'content') = 'array'
),
results AS (
  SELECT session_id, seq, p FROM ev WHERE p->>'type' = 'result'
),
calls AS (SELECT * FROM blocks WHERE kind = 'tool_use'),
-- the model's own content and each turn's end, in order, to find what a turn ended on
said AS (
  SELECT session_id, kind, text,
         lead(kind) OVER (PARTITION BY session_id ORDER BY seq, ord) AS next_kind
  FROM (SELECT session_id, seq, ord, kind, text FROM blocks WHERE kind IN ('text', 'tool_use')
        UNION ALL SELECT session_id, seq, 0, 'result', NULL FROM results) x
),
-- an overlap \`land\` said had no live session (AFK-1405) has nobody to message, so it asks for none
land_results AS (
  SELECT * FROM (
  SELECT c.session_id, ev.seq,
         ARRAY(SELECT m[1] FROM regexp_matches(x.body, '"ref"\\s*:\\s*"([^"]+)"(?!\\s*,\\s*"session"\\s*:\\s*null)', 'g') m) AS refs
  FROM ev CROSS JOIN LATERAL jsonb_array_elements(ev.p->'message'->'content') r
  JOIN calls c ON c.session_id = ev.session_id AND c.use_id = r.value->>'tool_use_id' AND c.name = 'mcp__harness__land'
  CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(r.value->'content') = 'array'
               THEN (SELECT string_agg(t->>'text', '') FROM jsonb_array_elements(r.value->'content') t)
               ELSE r.value->>'content' END AS body) x
  WHERE ev.p->>'type' = 'user' AND jsonb_typeof(ev.p->'message'->'content') = 'array'
    AND r.value->>'type' = 'tool_result' AND x.body ~ '"overlaps"\\s*:\\s*\\[\\s*\\{'
  ) lr WHERE cardinality(refs) > 0
),
confirms AS (
  SELECT c.session_id, c.seq,
         lag(c.seq) OVER (PARTITION BY c.session_id ORDER BY c.seq) AS prev_seq
  FROM calls c WHERE c.name = 'mcp__harness__land' AND c.input ? 'what'
),
-- kept where every session the overlaps name was messaged, at any point before the confirming call
overlap_lands AS (
  SELECT k.session_id,
         NOT EXISTS (SELECT 1 FROM unnest(o.refs) ref WHERE NOT EXISTS (
           SELECT 1 FROM calls m WHERE m.session_id = k.session_id AND m.name = 'SendMessage' AND m.seq < k.seq
             AND m.input->>'to' ~ ('(^|/)' || ref || '($|[^-0-9A-Za-z])'))) AS messaged
  FROM confirms k
  CROSS JOIN LATERAL (
    SELECT lr.refs FROM land_results lr
    WHERE lr.session_id = k.session_id AND lr.seq < k.seq AND lr.seq > coalesce(k.prev_seq, 0)
    ORDER BY lr.seq DESC LIMIT 1
  ) o
),
last_close AS (
  SELECT session_id, max(seq) AS seq FROM calls WHERE name = 'mcp__harness__close_todo' GROUP BY session_id
)
SELECT s.id AS session_id, s.ref, s.created_at,
  (SELECT count(DISTINCT mid) FROM blocks b WHERE b.session_id = s.id)::int AS messages,
  (SELECT count(*) FROM results r WHERE r.session_id = s.id)::int AS turns,
  (SELECT coalesce(sum((r.p->>'duration_ms')::bigint), 0) FROM results r WHERE r.session_id = s.id)::bigint AS duration_ms,
  (SELECT count(*) FROM calls c WHERE c.session_id = s.id AND c.name = 'mcp__harness__close_todo')::int AS close_calls,
  (SELECT count(*) FROM calls c WHERE c.session_id = s.id AND c.seq > lc.seq)::int AS calls_after_close,
  (SELECT count(*) FROM overlap_lands o WHERE o.session_id = s.id)::int AS overlap_lands,
  (SELECT count(*) FROM overlap_lands o WHERE o.session_id = s.id AND o.messaged)::int AS overlap_lands_messaged,
  (SELECT count(*) FROM calls c WHERE c.session_id = s.id AND c.name IN ('Write', 'Edit', 'MultiEdit')
     AND (c.input->>'file_path' ~* '(^|/)TODO\\.md$'
          OR regexp_count(coalesce(c.input->>'content', c.input->>'new_string', ''), '${TODO_MARKER}')
             > regexp_count(coalesce(c.input->>'old_string', ''), '${TODO_MARKER}')))::int AS todo_writes,
  (SELECT count(*) FROM calls c WHERE c.session_id = s.id AND c.name = 'mcp__harness__add_todo')::int AS add_todos,
  (SELECT count(*) FROM calls c WHERE c.session_id = s.id AND c.name IN ('mcp__harness__ask_questions', 'AskUserQuestion'))::int AS form_questions,
  (SELECT count(*) FROM said d WHERE d.session_id = s.id AND d.kind = 'text' AND d.next_kind = 'result'
     AND rtrim(d.text, E' \\n\\t*_)') ~ '\\?$')::int AS prose_questions,
  (SELECT coalesce(sum(jsonb_array_length(r.p->'permission_denials')), 0) FROM results r
     WHERE r.session_id = s.id AND jsonb_typeof(r.p->'permission_denials') = 'array')::int AS permission_denials,
  (SELECT count(*) FROM calls c WHERE c.session_id = s.id AND c.name = 'SendMessage')::int AS send_messages,
  (SELECT count(DISTINCT mid) FROM calls c WHERE c.session_id = s.id AND c.name = 'mcp__harness__close_todo')::int AS msgs_close,
  (SELECT count(DISTINCT mid) FROM calls c WHERE c.session_id = s.id AND c.name = 'SendMessage')::int AS msgs_land_message,
  (SELECT count(DISTINCT mid) FROM calls c WHERE c.session_id = s.id AND c.name IN ('mcp__harness__ask_questions', 'AskUserQuestion'))::int AS msgs_ask,
  (SELECT count(DISTINCT mid) FROM calls c WHERE c.session_id = s.id AND c.name = 'mcp__harness__add_todo')::int AS msgs_add_todo
FROM s LEFT JOIN last_close lc ON lc.session_id = s.id
ORDER BY s.created_at`;
}

/**
 * A rule, as SQL expressions over one `SessionRow`'s columns, so the fold
 * runs in the statement and a day of sessions comes back as a handful of
 * cells rather than a row each.
 */
export interface Rule {
  key: string;
  /** The rule as an agent reads it, short. */
  says: string;
  /** "rate": share of applicable sessions that kept it; "count": mean per applicable session. */
  measure: "rate" | "count";
  /** The commit that added the rule; sessions split either side of its time. */
  since?: { commit: string; at: string; todo: string };
  /** The session met the rule's occasion: a close, an overlapping landing. */
  applies: string;
  /** Rate rules: it kept the rule. */
  kept?: string;
  /** Count rules: how many. */
  count?: string;
  /** Assistant messages the session spent on the rule's calls. */
  spent?: string;
}

export const RULES: Rule[] = [
  {
    key: "close-last",
    says: "`close_todo` is the last call",
    measure: "rate",
    since: { commit: "0e8ccfb4", at: "2026-08-28T15:29:59Z", todo: "TODO-140" },
    applies: "close_calls > 0",
    kept: "calls_after_close = 0",
    spent: "msgs_close",
  },
  {
    key: "message-before-land",
    says: "where `land` named overlaps, a `SendMessage` to each of those sessions before the confirming `land`",
    measure: "rate",
    since: { commit: "558e488f", at: "2026-10-19T13:43:00Z", todo: "AFK-1405" },
    applies: "overlap_lands > 0",
    kept: "overlap_lands_messaged = overlap_lands",
    spent: "msgs_land_message",
  },
  {
    key: "no-todo-file",
    says: "no Write/Edit of TODO.md or a `// TODO` line",
    measure: "rate",
    since: { commit: "370da4f7", at: "2026-09-03T08:06:38Z", todo: "AFK-89" },
    applies: "true",
    kept: "todo_writes = 0",
  },
  {
    key: "add-todo",
    says: "`add_todo` calls per closed session (TODO-135's metric)",
    measure: "count",
    since: { commit: "370da4f7", at: "2026-09-03T08:06:38Z", todo: "AFK-89" },
    applies: "close_calls > 0",
    count: "add_todos",
    spent: "msgs_add_todo",
  },
  {
    key: "ask-in-form",
    says: "questions through `ask_questions`, not in prose at a turn's end (TODO-146's count)",
    measure: "rate",
    since: { commit: "f59f4743", at: "2026-09-03T20:07:37Z", todo: "AFK-102" },
    applies: "form_questions + prose_questions > 0",
    kept: "prose_questions = 0",
    spent: "msgs_ask",
  },
  {
    key: "permission-denials",
    says: "`permission_denials` per session",
    measure: "count",
    applies: "true",
    count: "permission_denials",
  },
];

/** What one rule made of the sessions of one day, on one side of its commit. */
export interface Cell {
  rule: string;
  day: string;
  /** Started before the rule's commit; false for a rule with none. */
  before: boolean;
  sessions: number;
  /** Sessions the rule applied to. */
  applied: number;
  /** Rate rules: applied sessions that kept it. */
  kept: number;
  /** Count rules: summed count. */
  total: number;
  /** Messages spent on the rule's calls, and all messages, in applied sessions. */
  spent: number;
  messages: number;
  /** Session time in applied sessions, so spent/messages of it prices the rule. */
  duration_ms: number;
}

/**
 * Every rule's cells for the Do sessions started in [from, to), a row per
 * rule, day and side of the rule's commit. The rules are this module's own,
 * literals and all, so the statement pastes into `query_history` as it is.
 */
export function cellsSql(window: { from: string | Date; to: string | Date }, rules: Rule[] = RULES): string {
  const values = rules
    .map((r) => {
      const since = r.since ? `created_at < '${isoOf(r.since.at)}'` : "false";
      return `('${r.key}', ${since}, ${r.applies}, ${r.kept ?? "false"}, ${r.count ?? "0"}, ${r.spent ?? "0"})`;
    })
    .join(",\n    ");
  return `WITH rows AS (
${sessionRowsSql(window)}
)
SELECT v.rule, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, v.before,
  count(*)::int AS sessions,
  count(*) FILTER (WHERE v.applies)::int AS applied,
  count(*) FILTER (WHERE v.applies AND v.kept)::int AS kept,
  coalesce(sum(v.total) FILTER (WHERE v.applies), 0)::int AS total,
  coalesce(sum(v.spent) FILTER (WHERE v.applies), 0)::int AS spent,
  coalesce(sum(messages) FILTER (WHERE v.applies), 0)::int AS messages,
  coalesce(sum(duration_ms) FILTER (WHERE v.applies), 0)::bigint AS duration_ms
FROM rows CROSS JOIN LATERAL (VALUES
    ${values}
  ) v(rule, before, applies, kept, total, spent)
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3`;
}

export { weekOf };

type Tally = Omit<Cell, "rule" | "day" | "before">;

export interface RuleReport {
  rule: Rule;
  weeks: { week: string; tally: Tally }[];
  before?: Tally;
  after?: Tally;
}

const empty = (): Tally => ({ sessions: 0, applied: 0, kept: 0, total: 0, spent: 0, messages: 0, duration_ms: 0 });

function add(into: Tally, cell: Cell): void {
  for (const k of Object.keys(into) as (keyof Tally)[]) into[k] += Number(cell[k]);
}

/** Every rule's cells, folded per week and either side of its commit. */
export function report(cells: Cell[], rules: Rule[] = RULES): RuleReport[] {
  return rules.map((rule) => {
    const weeks = new Map<string, Tally>();
    const before = empty();
    const after = empty();
    for (const cell of cells) {
      if (cell.rule !== rule.key) continue;
      const week = weekOf(cell.day);
      if (!weeks.has(week)) weeks.set(week, empty());
      add(weeks.get(week)!, cell);
      add(cell.before ? before : after, cell);
    }
    return {
      rule,
      weeks: [...weeks].sort(([a], [b]) => a.localeCompare(b)).map(([week, tally]) => ({ week, tally })),
      ...(rule.since ? { before, after } : {}),
    };
  });
}

function value(rule: Rule, t: Tally): string {
  if (t.applied === 0) return "–";
  return rule.measure === "rate"
    ? `${Math.round((100 * t.kept) / t.applied)}% (${t.kept}/${t.applied})`
    : `${(t.total / t.applied).toFixed(2)} (${t.total}/${t.applied})`;
}

function cost(t: Tally): string {
  if (t.applied === 0 || t.messages === 0) return "–";
  const share = t.spent / t.messages;
  const seconds = (share * t.duration_ms) / 1000 / t.applied;
  return `${(t.spent / t.applied).toFixed(1)} msgs, ${(100 * share).toFixed(1)}%, ~${seconds.toFixed(0)}s`;
}

/** The report as markdown: a table per rule. */
export function formatReport(reports: RuleReport[]): string {
  const out: string[] = [];
  for (const { rule, weeks, before, after } of reports) {
    const priced = !!rule.spent;
    out.push(`## ${rule.key}: ${rule.says}`, "");
    if (rule.since && before && after) {
      out.push(
        `Added in ${rule.since.commit} (${rule.since.todo}, ${rule.since.at.slice(0, 10)}): before ${value(rule, before)}, after ${value(rule, after)}.`,
        "",
      );
    }
    out.push(`| week | sessions | ${rule.measure === "rate" ? "kept" : "per session"} |${priced ? " cost per session |" : ""}`);
    out.push(`| --- | --- | --- |${priced ? " --- |" : ""}`);
    for (const { week, tally } of weeks) {
      out.push(`| ${week} | ${tally.sessions} | ${value(rule, tally)} |${priced ? ` ${cost(tally)} |` : ""}`);
    }
    out.push("");
  }
  if (reports.some((r) => r.rule.spent)) {
    out.push(
      "Cost is per applicable session: assistant messages carrying the rule's calls, their share of all messages, and that share of session time.",
    );
  }
  return out.join("\n");
}
