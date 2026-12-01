import type { LandingGraphStep } from "./domain/chrome-status";

/**
 * Where a landing's page draws each of its repo's checks (AFK-4952, Part 2
 * of AFK-4930's plan): the dashed box's columns, set by needs. A sharded
 * check is one node, its shards its rows (AFK-4129). A check sits one column
 * right of the latest check it needs, and one that needs nothing sits in the
 * first column, where a check that others need comes first. With no needs at
 * all, the checks fill the columns in the file's order, top to bottom and
 * then across, five to a column at most. Pure, so a test holds the rules.
 */

/** One check in the box: a step, or a sharded check's shards. */
export interface BoxNode {
  /** `check:<name>`: the step's id, or its shards' group. */
  id: string;
  label: string;
  /** Its steps: the check alone, or its shards in order. */
  steps: LandingGraphStep[];
  /** The nodes it needs, by id. */
  needs: string[];
}

/** Five checks to a column, where nothing sets the columns. */
export const COLUMN_MOST = 5;

/** The box's checks as nodes, in the order the read gives them: the file's. */
export function boxNodes(steps: LandingGraphStep[]): BoxNode[] {
  const nodes: BoxNode[] = [];
  const byId = new Map<string, BoxNode>();
  const nodeOf = new Map<string, string>();
  for (const s of steps) {
    if (s.stage !== "checks") continue;
    const id = s.group ?? s.id;
    nodeOf.set(s.id, id);
    let node = byId.get(id);
    if (!node) {
      node = { id, label: s.group ? s.group.slice("check:".length) : s.label, steps: [], needs: [] };
      byId.set(id, node);
      nodes.push(node);
    }
    node.steps.push(s);
  }
  for (const node of nodes) {
    const needs = new Set(node.steps.flatMap((s) => s.needs.map((n) => nodeOf.get(n) ?? n)));
    needs.delete(node.id);
    node.needs = [...needs].filter((n) => byId.has(n));
  }
  return nodes;
}

/** The box's columns, left to right, each top to bottom. */
export function boxColumns(nodes: BoxNode[]): BoxNode[][] {
  if (nodes.length === 0) return [];
  if (nodes.every((n) => n.needs.length === 0)) {
    const columns = Math.ceil(nodes.length / COLUMN_MOST);
    const rows = Math.ceil(nodes.length / columns);
    return Array.from({ length: columns }, (_, c) => nodes.slice(c * rows, (c + 1) * rows));
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const column = new Map<string, number>();
  const colOf = (n: BoxNode, seen: Set<string>): number => {
    const known = column.get(n.id);
    if (known !== undefined) return known;
    // A loop through needs can't run, but never hangs the page either.
    const before = n.needs.filter((id) => !seen.has(id)).map((id) => colOf(byId.get(id)!, new Set([...seen, n.id])));
    const c = before.length === 0 ? 0 : Math.max(...before) + 1;
    column.set(n.id, c);
    return c;
  };
  for (const n of nodes) colOf(n, new Set([n.id]));
  const needed = new Set(nodes.flatMap((n) => n.needs));
  const out: BoxNode[][] = [];
  for (const n of nodes) (out[column.get(n.id)!] ??= []).push(n);
  // In the first column a check that others need comes first, the rest after it, each in the file's order.
  out[0] = [...out[0].filter((n) => needed.has(n.id)), ...out[0].filter((n) => !needed.has(n.id))];
  return out.map((c) => c ?? []);
}

/**
 * One row of a landing's narrow layout (AFK-4953, Part 3 of AFK-4930's
 * plan): Activity's region and the page below `lg` draw the steps as a list.
 * A row is a step, or a group that folds others (*Every landing*, a sharded
 * check's shards) and opens on a press.
 */
export interface ListRow {
  /** A step's id, or a group's: `every`, `check:<name>`. */
  id: string;
  label: string;
  /** Its step, or its members, in order: more than one, or any with a group, makes it a group. */
  steps: LandingGraphStep[];
  /** How far it is indented: a check one level under the check it hangs from. */
  depth: number;
  /** For each level above its own, whether that level's wire runs on past it to a later row. */
  through: boolean[];
  /** Whether it is the last row under the check it hangs from, so its wire ends at it. */
  last: boolean;
  /** Whether a gap sets it apart from the row before: the repo's checks, then main's steps. */
  gap: boolean;
  /** The step a group's row stands for, where the group has one of its own: a pull request's checks on GitHub, and Review (AFK-10415). */
  head?: LandingGraphStep;
}

/**
 * A landing's steps as a list, top to bottom: Rebase onto main; *Every
 * landing*, folded; the repo's checks; then main's steps. Among the repo's
 * checks a check that others need comes first, with what needs it indented
 * under it on a wire, and the rest follow in the file's order. A check with
 * several needs hangs from its latest, the one the graph draws furthest
 * right, as the graph's columns are set; the graph alone draws its other
 * edges.
 */
export function listRows(steps: LandingGraphStep[]): ListRow[] {
  const row = (id: string, label: string, members: LandingGraphStep[], gap = false): ListRow => ({ id, label, steps: members, depth: 0, through: [], last: false, gap });
  const rows: ListRow[] = [];
  const rebase = steps.filter((s) => s.stage === "rebase");
  for (const s of rebase) rows.push(row(s.id, s.label, [s]));
  const every = steps.filter((s) => s.stage === "every");
  if (every.length > 0) rows.push(row("every", "Every landing", every));

  const nodes = boxNodes(steps);
  const column = new Map<string, number>();
  boxColumns(nodes).forEach((col, i) => col.forEach((n) => column.set(n.id, i)));
  const parentOf = new Map<string, string>();
  for (const n of nodes) {
    // Its latest need: the furthest right, the first of those in the file's order.
    const latest = n.needs.reduce<string | null>((best, id) => (best === null || (column.get(id) ?? 0) > (column.get(best) ?? 0) ? id : best), null);
    if (latest !== null) parentOf.set(n.id, latest);
  }
  const children = (id: string | null) => nodes.filter((n) => (parentOf.get(n.id) ?? null) === id);
  const placed = new Set<string>();
  const checks: ListRow[] = [];
  const walk = (list: BoxNode[], through: boolean[]) => {
    list.forEach((n, i) => {
      if (placed.has(n.id)) return;
      placed.add(n.id);
      const last = i === list.length - 1;
      checks.push({ ...row(n.id, n.label, n.steps), depth: through.length, through: through.slice(1), last });
      walk(children(n.id), [...through, !last]);
    });
  };
  const roots = children(null);
  const needed = new Set(nodes.flatMap((n) => n.needs));
  walk([...roots.filter((n) => needed.has(n.id)), ...roots.filter((n) => !needed.has(n.id))], []);
  // A loop through needs leaves its checks unreached from any root: list them after the rest.
  walk(nodes.filter((n) => !placed.has(n.id)), []);
  if (checks.length > 0) checks[0].gap = true;
  rows.push(...checks);

  steps.filter((s) => s.stage === "main").forEach((s, i) => rows.push(row(s.id, s.label, [s], i === 0)));
  // A pull request's (AFK-10415): its checks on GitHub and Review, each folding its rows under a step of its own, then the merge and afk's main.
  for (const id of ["github", "review"]) {
    const head = steps.find((s) => s.id === id);
    if (!head) continue;
    const members = steps.filter((s) => s.group === id);
    rows.push(members.length > 0 ? { ...row(id, head.label, members), head } : row(id, head.label, [head]));
  }
  steps.filter((s) => s.stage === "after").forEach((s) => rows.push(row(s.id, s.label, [s])));
  return rows;
}

/** Whether a row folds others, and so opens on a press. */
export const isGroup = (r: Pick<ListRow, "steps">) => r.steps.length > 1 || r.steps.some((s) => s.group !== null);
