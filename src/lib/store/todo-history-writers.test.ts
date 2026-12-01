import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { TRACKED_TODO_COLUMNS } from "./todo-history";

/**
 * Every write to a column the history keeps names who made it (AFK-7519):
 * an `UPDATE todos` under `src/lib` that assigns one carries `BY_SET` in the
 * same statement, so `todo_history_log` names its actor. The typecheck holds
 * only writers that already take a `TodoActor`, and `reopenHeldFinding` was
 * added without one, so this reads the statements themselves.
 *
 * A statement is the string literal holding `UPDATE todos`. Each `${…}` in
 * it is read as the module constant it names, as `BY_SET` itself, or as the
 * strings a conditional in it can give; anything else in its `SET` counts as
 * a tracked column, so the guard fails closed on what it can't read. The
 * `SET` list is split at its top-level commas, and an item assigns the
 * column its leading name.
 *
 * Exempt: `LEGACY_MIGRATIONS` in `migrations.ts`, held closed at version 137
 * (`migration-files.test.ts`), which every store runs before
 * `20261102100116_todo-history.sql` makes the trigger, so its writes can never
 * log. The file steps after that version run under the trigger and are read
 * as SQL, one statement to each `;`.
 */

const ROOT = path.resolve(__dirname, "../../..");
const LIB = path.join(ROOT, "src/lib");
const MIGRATIONS = path.join(LIB, "store/pg-migrations");
/** The step that makes the history's trigger: every step after it runs under it. */
const HISTORY_STEP = 20261102100116;
const TRACKED = new Set<string>(TRACKED_TODO_COLUMNS);
/** Stands for an interpolation the guard can't read: counted as a tracked column. */
const UNREAD = "\u0000unread\u0000";
const HAS_BY = "\u0000by\u0000";
/** What a data step puts in its statement to name the platform, as `BY_SET` would. */
const PLATFORM_BY = "set_config('afk.by', statement_timestamp()::text || chr(31) || 'platform' || repeat(chr(31), 4), true) IS NOT NULL";
const UPDATE_TODOS = /\bUPDATE\s+todos\b(?!_)/i;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.m?ts$/.test(name) && !/\.test\.m?ts$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** The tracked columns a statement's `SET` assigns, `UNREAD` among them for what can't be read. */
function trackedAssigned(sql: string): string[] {
  const start = UPDATE_TODOS.exec(sql);
  if (!start) return [];
  const rest = sql.slice(start.index + start[0].length);
  const set = /^\s+(?:AS\s+)?(?:\w+\s+)?SET\b/i.exec(rest);
  if (!set) return [];
  const body = rest.slice(set[0].length);
  // Walk to the end of the SET list: a top-level WHERE, FROM or RETURNING.
  const items: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  let end = body.length;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted) {
      if (c === "'") quoted = false;
      continue;
    }
    if (c === "'") quoted = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && c === ",") {
      items.push(body.slice(from, i));
      from = i + 1;
    } else if (depth === 0 && /\s/.test(c) && /^\s(WHERE|FROM|RETURNING)\b/i.test(body.slice(i))) {
      end = i;
      break;
    }
  }
  items.push(body.slice(from, end));
  const out: string[] = [];
  for (const item of items) {
    if (item.includes(UNREAD)) out.push(UNREAD);
    const col = /^\s*(?:\w+\.)?(\w+)\s*=/.exec(item)?.[1];
    if (col && TRACKED.has(col)) out.push(col);
  }
  return out;
}

/** The module's string constants, by name, for reading the `${NAME}` a statement interpolates. */
function constantsOf(file: ts.SourceFile): Map<string, ts.Expression> {
  const out = new Map<string, ts.Expression>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) out.set(n.name.text, n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

/** A literal's text with each interpolation read as well as it can be. */
function textOf(e: ts.Expression, consts: Map<string, ts.Expression>, seen = new Set<string>()): string {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isParenthesizedExpression(e)) return textOf(e.expression, consts, seen);
  if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((s) => spanText(s.expression, consts, seen) + s.literal.text).join("");
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return textOf(e.left, consts, seen) + textOf(e.right, consts, seen);
  return UNREAD;
}

function spanText(e: ts.Expression, consts: Map<string, ts.Expression>, seen: Set<string>): string {
  // BY_SET, or BY_SET rewritten for named parameters (`BY_SET.replace(…)`).
  const head = ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) ? e.expression.expression : e;
  if (ts.isIdentifier(head) && head.text === "BY_SET") return HAS_BY;
  if (ts.isIdentifier(e)) {
    const init = consts.get(e.text);
    if (!init || seen.has(e.text)) return UNREAD;
    return textOf(init, consts, new Set([...seen, e.text]));
  }
  // A conditional gives one of its strings: read them all, side by side.
  if (ts.isConditionalExpression(e)) return `${spanText(e.whenTrue, consts, seen)} , ${spanText(e.whenFalse, consts, seen)}`;
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e)) return textOf(e, consts, seen);
  return UNREAD;
}

interface Statement {
  where: string;
  sql: string;
}

function tsStatements(abs: string): Statement[] {
  const rel = path.relative(ROOT, abs);
  const src = readFileSync(abs, "utf8");
  if (!UPDATE_TODOS.test(src)) return [];
  const file = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true);
  const consts = constantsOf(file);
  const out: Statement[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "LEGACY_MIGRATIONS") return;
    const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
    if (literal && !(ts.isTemplateExpression(n.parent) || ts.isTemplateSpan(n.parent))) {
      const sql = textOf(n as ts.Expression, consts);
      if (UPDATE_TODOS.test(sql)) {
        const at = n.getStart(file) + src.slice(n.getStart(file)).search(UPDATE_TODOS);
        out.push({ where: `${rel}:${file.getLineAndCharacterOfPosition(at).line + 1}`, sql });
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

function sqlStatements(abs: string): Statement[] {
  const rel = path.relative(ROOT, abs);
  const src = readFileSync(abs, "utf8");
  const out: Statement[] = [];
  let from = 0;
  for (const piece of src.split(";")) {
    if (UPDATE_TODOS.test(piece)) {
      const at = from + piece.search(UPDATE_TODOS);
      out.push({ where: `${rel}:${src.slice(0, at).split("\n").length}`, sql: piece });
    }
    from += piece.length + 1;
  }
  return out;
}

function allStatements(): Statement[] {
  const steps = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql") && Number(f.slice(0, 14)) > HISTORY_STEP);
  return [...sourceFiles(LIB).flatMap(tsStatements), ...steps.flatMap((f) => sqlStatements(path.join(MIGRATIONS, f)))];
}

const names = (s: string) => s.includes(HAS_BY) || s.includes("set_config('afk.by'");

describe("the writers of a todo's tracked columns", () => {
  it("each name their actor through BY_SET in the statement that writes", () => {
    const statements = allStatements();
    // The walk reaches the store's writers, or it proves nothing.
    expect(statements.filter((s) => s.where.startsWith("src/lib/store/products.ts:")).length).toBeGreaterThan(50);
    const unnamed = statements
      .filter((s) => !names(s.sql) && trackedAssigned(s.sql).length > 0)
      .map((s) => `${s.where} sets ${trackedAssigned(s.sql).map((c) => (c === UNREAD ? "an interpolation the guard can't read" : c)).join(", ")}`);
    expect(
      unnamed,
      "Each UPDATE todos that sets a column the history keeps puts ${BY_SET} in its WHERE with byParam(by) as its parameter, as setTodoState does. " +
        `A data step in pg-migrations names the platform with ${PLATFORM_BY}.`,
    ).toEqual([]);
  });

  it("reads a SET list's assignments, and fails closed on what it can't read", () => {
    expect(trackedAssigned("UPDATE todos SET body = ?, updated_at = now() WHERE id = ?")).toEqual(["body"]);
    expect(trackedAssigned("UPDATE todos t SET upkeep_position = o.n FROM o WHERE t.id = o.id")).toEqual(["upkeep_position"]);
    // A comparison inside a value assigns nothing.
    expect(trackedAssigned("UPDATE todos SET lands_code = CASE WHEN state = 'open' THEN true END WHERE id = ?")).toEqual([]);
    expect(trackedAssigned("UPDATE todos SET kind = ? WHERE state = 'open'")).toEqual([]);
    expect(trackedAssigned(`UPDATE todos SET readiness_woken_at = NULL, ${UNREAD} WHERE id = ?`)).toEqual([UNREAD]);
    expect(trackedAssigned("UPDATE todos_x SET body = ?")).toEqual([]);
  });

  it("finds an unnamed writer as the guard reads source", () => {
    const src = [
      'const NO_WAIT = "rest_at = NULL, wait_on = NULL";',
      "const a = `UPDATE todos SET ${NO_WAIT} WHERE id = ?`;",
      "const b = `UPDATE todos SET ${NO_WAIT} WHERE id = ? AND ${BY_SET}`;",
      "const c = `UPDATE todos SET kind = ?${due ? \", ask_due = ?\" : \"\"} WHERE id = ?`;",
      "const d = `UPDATE todos SET kind = ?, ${stamp} WHERE id = ?`;",
    ].join("\n");
    const file = ts.createSourceFile("x.ts", src, ts.ScriptTarget.Latest, true);
    const consts = constantsOf(file);
    const read = (name: string) => textOf((consts.get(name) as ts.Expression), consts);
    expect(trackedAssigned(read("a"))).toEqual(["wait_on"]);
    expect(names(read("b"))).toBe(true);
    expect(trackedAssigned(read("c"))).toEqual([]);
    expect(trackedAssigned(read("d"))).toEqual([UNREAD]);
  });
});
