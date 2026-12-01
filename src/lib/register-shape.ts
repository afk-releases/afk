import { unreadTargetParts } from "./quality-targets";

/**
 * A Quality register's shape (AFK-3674, P1 of AFK-3656's plan), held on
 * every write to one, on every product: an opening, one table of six
 * columns, the `targets:` line and one line of pointers, and nothing else.
 * A row is a quality with a target a reading can be held against; how its
 * check works lives in the product's documents, and a rule, a gate or a
 * boundary in its own home, so a cell stays short and the text outside the
 * four parts stays empty.
 *
 * Decided from the text before a write and after it alone: a write may
 * leave a breach that stood before it, never add one or make one larger, so
 * a register that broke the shape before this check still takes amendments.
 * Breaches are keyed so a cell is its row's `#` and column; a renumbered row
 * reads as new, and its cells are held to the limit.
 */

export const REGISTER_COLUMNS = ["#", "Quality", "Target", "Held at landing by", "Read in production by", "Owner"] as const;

/**
 * The table of a register split from its Quality reference (AFK-7225): what
 * holds and reads each quality moved to the reference, so the signed table
 * keeps only the quality, its target and its owner. Either table passes.
 */
export const SPLIT_REGISTER_COLUMNS = ["#", "Quality", "Target", "Owner"] as const;

/** The Quality reference's one table (AFK-7225): a row per numbered quality of the register, naming no quality, target or owner of its own. */
export const REFERENCE_COLUMNS = ["#", "Held at landing by", "Read in production by"] as const;

const sameColumns = (header: string[], columns: readonly string[]) => header.length === columns.length && header.every((c, i) => c === columns[i]);

/** The longest a cell runs, in characters of its markdown. */
export const REGISTER_CELL_MAX = 200;
/** The longest the opening runs, before the table. */
export const REGISTER_OPENING_MAX = 600;

const POINTERS = /^\*\*Not rows here\b/;
const TARGETS = /^\s*`?targets:/i;
const HEADING = /^\s{0,3}#{1,6}\s/;

/** One way a register breaks its shape, keyed so before and after compare; `size` is what may not grow. */
export interface RegisterBreach {
  key: string;
  size: number;
  /** What it is, in words a refusal ends with. */
  what: string;
}

function cellsOf(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.trim());
}

const isTableLine = (line: string) => line.trim().startsWith("|");
const isSeparator = (line: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);

/** Every breach of the shape in a register's content. */
export function registerBreaches(content: string): RegisterBreach[] {
  const lines = content.split("\n");
  const breaches: RegisterBreach[] = [];
  const start = lines.findIndex((l, i) => isTableLine(l) && isSeparator(lines[i + 1] ?? ""));
  let end = start;
  if (start >= 0) while (end + 1 < lines.length && isTableLine(lines[end + 1])) end++;

  const outside: string[] = [];
  const opening: string[] = [];
  for (const line of lines.slice(0, start >= 0 ? start : lines.length)) {
    if (!line.trim()) continue;
    (HEADING.test(line) ? outside : opening).push(line.trim());
  }
  let targets = false;
  let pointers = false;
  for (const line of start >= 0 ? lines.slice(end + 1) : []) {
    if (!line.trim()) continue;
    if (!targets && TARGETS.test(line)) targets = true;
    else if (!pointers && POINTERS.test(line.trim())) pointers = true;
    else outside.push(line.trim());
  }

  const openingLength = opening.join(" ").length;
  if (openingLength > REGISTER_OPENING_MAX) {
    breaches.push({ key: "opening", size: openingLength, what: `the opening runs to ${openingLength} characters, past the ${REGISTER_OPENING_MAX} it holds` });
  }
  const outsideLength = outside.join("\n").length;
  if (outsideLength > 0) {
    const first = outside[0].length > 60 ? `${outside[0].slice(0, 60)}…` : outside[0];
    breaches.push({
      key: "outside",
      size: outsideLength,
      what: `${outsideLength} characters stand outside the opening, the table, the targets: line and the pointer line, starting "${first}"`,
    });
  }

  if (start < 0) {
    breaches.push({ key: "table", size: 1, what: `it has no table of ${REGISTER_COLUMNS.join(", ")}` });
  } else {
    const header = cellsOf(lines[start]);
    const split = sameColumns(header, SPLIT_REGISTER_COLUMNS);
    if (!split && !sameColumns(header, REGISTER_COLUMNS)) {
      breaches.push({ key: "table", size: 1, what: `the table's columns are not ${REGISTER_COLUMNS.join(", ")}, nor ${SPLIT_REGISTER_COLUMNS.join(", ")} once split from its Quality reference` });
    }
    const columns: readonly string[] = split ? SPLIT_REGISTER_COLUMNS : REGISTER_COLUMNS;
    lines.slice(start + 2, end + 1).forEach((line, i) => {
      const cells = cellsOf(line);
      const row = cells[0] || `row ${i + 1}`;
      if (cells.length > columns.length) {
        breaches.push({ key: `cells:${row}`, size: cells.length, what: `${row} has ${cells.length} cells, not ${columns.length}` });
      }
      columns.forEach((column, c) => {
        const cell = cells[c] ?? "";
        if (!cell) breaches.push({ key: `missing:${row}:${column}`, size: 1, what: `${row} has no ${column} cell` });
        else if (cell.length > REGISTER_CELL_MAX) {
          breaches.push({ key: `cell:${row}:${column}`, size: cell.length, what: `${row}'s ${column} cell runs to ${cell.length} characters, past the ${REGISTER_CELL_MAX} a cell holds` });
        }
      });
    });
  }

  const unread = unreadTargetParts(content);
  if (unread === null) breaches.push({ key: "targets", size: 1, what: "it has no targets: line" });
  else {
    for (const part of unread) {
      breaches.push({ key: `targets:${part}`, size: 1, what: `the targets: line's "${part}" sets no target any reading parses` });
    }
  }
  return breaches;
}

/**
 * The breaches a write adds or makes larger, judged against the register as
 * it stood (null where it had none, as for a first draft or a rename onto
 * the register's title). Empty where the write keeps the shape.
 */
export function registerShapeWorsened(before: string | null, after: string): RegisterBreach[] {
  const was = new Map((before === null ? [] : registerBreaches(before)).map((b) => [b.key, b.size]));
  return registerBreaches(after).filter((b) => b.size > (was.get(b.key) ?? 0));
}

/**
 * Why a write to a Quality register is refused, or null where it keeps the
 * shape: the breaches it adds or grows, and where that text goes instead.
 */
export function registerShapeRefusal(before: string | null, after: string): string | null {
  const worse = registerShapeWorsened(before, after);
  if (worse.length === 0) return null;
  return (
    `the Quality register keeps its shape — an opening, one table, the targets: line and the pointer line — and this write breaks it, so nothing was written: ${worse.map((b) => b.what).join("; ")}. ` +
    "A row is a quality with a target a reading can be held against, and a cell names its check and that check's todo. How a check works goes in the product's documents; a rule a Verify holds goes in the Verification standard, the product's shape in the Architecture, safe acts in the Ops policy, security in the Security standard, and a constraint on the whole product in its goals."
  );
}

/** The first table in a document: its header's cells and each row's, or null where it has none. */
function tableOf(lines: string[], from = 0): { header: string[]; rows: string[][]; start: number; end: number } | null {
  const start = lines.findIndex((l, i) => i >= from && isTableLine(l) && isSeparator(lines[i + 1] ?? ""));
  if (start < 0) return null;
  let end = start + 1;
  while (end + 1 < lines.length && isTableLine(lines[end + 1])) end++;
  return { header: cellsOf(lines[start]), rows: lines.slice(start + 2, end + 1).map(cellsOf), start, end };
}

/** The numbers a register's table gives its qualities, as its `#` cells read. */
export function registerNumbers(content: string): string[] {
  return (tableOf(content.split("\n"))?.rows ?? []).map((cells) => cells[0]).filter((n) => n);
}

/**
 * Every breach of a Quality reference's shape (AFK-7225), against the
 * numbers its register gives (none where the product has no register): one
 * table of `REFERENCE_COLUMNS`, each row one of the register's numbers, once,
 * each cell filled and short. What stands outside the table is free, so the
 * reference may open with a line on what it is.
 */
export function referenceBreaches(content: string, numbers: readonly string[]): RegisterBreach[] {
  const lines = content.split("\n");
  const breaches: RegisterBreach[] = [];
  const table = tableOf(lines);
  if (!table) return [{ key: "table", size: 1, what: `it has no table of ${REFERENCE_COLUMNS.join(", ")}` }];
  if (!sameColumns(table.header, REFERENCE_COLUMNS)) {
    breaches.push({
      key: "table",
      size: 1,
      what: `the table's columns are not ${REFERENCE_COLUMNS.join(", ")}: a quality, its target and its owner are the register's, never the reference's`,
    });
  }
  if (tableOf(lines, table.end + 1)) breaches.push({ key: "tables", size: 1, what: "it has a second table, where the reference holds one" });
  const known = new Set(numbers);
  const seen = new Set<string>();
  table.rows.forEach((cells, i) => {
    const row = cells[0] || `row ${i + 1}`;
    if (!known.has(row)) breaches.push({ key: `unknown:${row}`, size: 1, what: `${row} is no row of the Quality register` });
    else if (seen.has(row)) breaches.push({ key: `twice:${row}`, size: 1, what: `${row} has two rows` });
    seen.add(row);
    if (cells.length > REFERENCE_COLUMNS.length) {
      breaches.push({ key: `cells:${row}`, size: cells.length, what: `${row} has ${cells.length} cells, not ${REFERENCE_COLUMNS.length}` });
    }
    REFERENCE_COLUMNS.forEach((column, c) => {
      const cell = cells[c] ?? "";
      if (!cell) breaches.push({ key: `missing:${row}:${column}`, size: 1, what: `${row} has no ${column} cell` });
      else if (cell.length > REGISTER_CELL_MAX) {
        breaches.push({ key: `cell:${row}:${column}`, size: cell.length, what: `${row}'s ${column} cell runs to ${cell.length} characters, past the ${REGISTER_CELL_MAX} a cell holds` });
      }
    });
  });
  return breaches;
}

/**
 * Why a write to a Quality reference is refused, or null where it keeps the
 * shape (AFK-7225): the breaches it adds or grows, judged as a register's
 * are, so a row the register has since dropped doesn't hold up an unrelated
 * write. `register` is the product's register as it stands, null where it
 * has none.
 */
export function qualityReferenceRefusal(before: string | null, after: string, register: string | null): string | null {
  const numbers = register === null ? [] : registerNumbers(register);
  const was = new Map((before === null ? [] : referenceBreaches(before, numbers)).map((b) => [b.key, b.size]));
  const worse = referenceBreaches(after, numbers).filter((b) => b.size > (was.get(b.key) ?? 0));
  if (worse.length === 0) return null;
  return (
    `the Quality reference keeps its shape — one table of ${REFERENCE_COLUMNS.join(", ")}, a row for each numbered quality of the Quality register — and this write breaks it, so nothing was written: ${worse.map((b) => b.what).join("; ")}. ` +
    "A quality, its target and its owner are the register's, changed only on the user's Accept: add the row to the register first, with file_trust, and its reference row once it is accepted."
  );
}
