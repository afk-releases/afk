/**
 * One SQL statement, checked before query_history wraps it (AFK-652).
 *
 * The wrapper puts the caller's text inside `(…) AS q` and caps each row and
 * the row count around it. Postgres's extended protocol already refuses a
 * second statement, but a balanced-looking text could still close the
 * wrapper's parenthesis early and add rows of its own past the caps. So the
 * text must stand alone: every string, quoted name, dollar quote and comment
 * closed, every parenthesis matched, and at most a trailing `;`.
 *
 * This is not a parser and grants nothing: the role's grants, the replica
 * and the read-only transaction are what refuse a write. It only keeps the
 * caps on the outside.
 */
export function oneStatement(text: string): string {
  let depth = 0;
  let end = -1; // where a `;` ended the statement
  let i = 0;
  const n = text.length;
  const fail = (why: string): never => {
    throw new Error(`query_history takes one SELECT: ${why}`);
  };

  while (i < n) {
    const c = text[i];
    const skipped = skip(text, i, fail);
    if (skipped.kind === "space") {
      i = skipped.end;
      continue;
    }
    if (end !== -1) fail("there is more after its `;`");
    if (skipped.kind !== "code") {
      i = skipped.end;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth < 0) fail("a `)` has no `(`");
    } else if (c === ";") {
      if (depth > 0) fail("a `;` inside parentheses");
      end = i;
    }
    i++;
  }
  if (depth > 0) fail("a `(` is not closed");
  const statement = (end === -1 ? text : text.slice(0, end)).trim();
  if (!statement) fail("the statement is empty");
  return statement;
}

const identChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

type Skipped =
  | { kind: "space" | "string"; end: number }
  | { kind: "name"; end: number; name: string }
  | { kind: "code" };

/**
 * What starts at `i`: a comment or whitespace, a string or dollar quote, a
 * quoted name, or code, with where the first three end.
 */
function skip(text: string, i: number, fail: (why: string) => never): Skipped {
  const n = text.length;
  const c = text[i];
  const next = text[i + 1];
  if (c === "-" && next === "-") {
    const nl = text.indexOf("\n", i);
    return { kind: "space", end: nl === -1 ? n : nl + 1 };
  }
  if (c === "/" && next === "*") {
    let nest = 1;
    i += 2;
    while (i < n && nest > 0) {
      if (text[i] === "/" && text[i + 1] === "*") (nest++, (i += 2));
      else if (text[i] === "*" && text[i + 1] === "/") (nest--, (i += 2));
      else i++;
    }
    if (nest > 0) fail("a /* comment is not closed");
    return { kind: "space", end: i };
  }
  if (/\s/.test(c)) return { kind: "space", end: i + 1 };
  if (c === "'") {
    // E'…' takes backslash escapes; every other string only ''.
    const escaped = /[eE]/.test(text[i - 1] ?? "") && !identChar(text[i - 2]);
    i++;
    for (;;) {
      if (i >= n) fail("a string is not closed");
      if (escaped && text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          i += 2;
          continue;
        }
        return { kind: "string", end: i + 1 };
      }
      i++;
    }
  }
  if (c === '"') {
    const from = i + 1;
    i++;
    for (;;) {
      if (i >= n) fail("a quoted name is not closed");
      if (text[i] === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        return { kind: "name", end: i + 1, name: text.slice(from, i).replaceAll('""', '"') };
      }
      i++;
    }
  }
  if (c === "$" && !identChar(text[i - 1])) {
    const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
    if (tag) {
      const close = text.indexOf(tag[0], i + tag[0].length);
      if (close === -1) fail(`a ${tag[0]} quote is not closed`);
      return { kind: "string", end: close + tag[0].length };
    }
  }
  return { kind: "code" };
}

/**
 * A statement's names and punctuation, outside its strings and comments
 * (AFK-3568): each bare word lower-cased, as Postgres folds it, a quoted
 * name as written, and every other character but whitespace on its own.
 * What query_history's errors read to find the tables a statement names.
 */
export function statementTokens(text: string): string[] {
  const tokens: string[] = [];
  const fail = (why: string): never => {
    throw new Error(`query_history takes one SELECT: ${why}`);
  };
  let i = 0;
  while (i < text.length) {
    const skipped = skip(text, i, fail);
    if (skipped.kind === "name") tokens.push(skipped.name);
    if (skipped.kind !== "code") {
      i = skipped.end;
      continue;
    }
    const word = /^[A-Za-z0-9_$]+/.exec(text.slice(i, i + 200))?.[0];
    if (word) {
      tokens.push(word.toLowerCase());
      i += word.length;
      continue;
    }
    tokens.push(text[i]);
    i++;
  }
  return tokens;
}
