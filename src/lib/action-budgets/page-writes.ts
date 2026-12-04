import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ROOT, parseModule, resolveImport, runtimeImports } from "../guardrails/imports";
import { API_ROUTES } from "../route-manifest";

/**
 * The actions afk's pages call (AFK-3676): every POST, PATCH, PUT and DELETE
 * the browser's bundle sends, read from the code. The bundle is every
 * `"use client"` module and what it imports, as `client-imports.test.ts`
 * walks it. A module sends a write through `useWrite(method, url)`, a
 * `useWriter()` writer's `writer(method, url, scope)` (AFK-2771),
 * `mutate(url, { method })` (POST unless it names one) or `fetch(url,
 * { method })`. Each URL is matched against the route manifest, so an
 * action is a method and a manifest pattern.
 *
 * A URL is read where it is a literal, a template, or a `const` in the same
 * module holding one, and a template's holes match any segment. A call site
 * whose URL or method is worked out at run time can't be read: it is a
 * `Site` with `url: null`, and `page-writes.test.ts` says by hand which
 * actions it sends.
 */

export type Site = { file: string; line: number; method: string; url: string | null; text: string; owner: string };

/** The senders themselves, whose URL is their caller's. */
const SENDERS = new Set(["src/components/useWrite.ts", "src/lib/client-data.ts"]);

/** A hole in a URL: a template's `${…}`, matching any one segment or part of one. */
export const HOLE = "\u0000";

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts") && !/\.(test|guard)\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

function isClientModule(source: ts.SourceFile): boolean {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === "use client") return true;
  }
  return false;
}

/** Every module the browser loads, by path from the repo's root. */
export function browserModules(): string[] {
  const seen = new Set<string>();
  const queue = sourceFiles(path.join(ROOT, "src"))
    .filter((f) => isClientModule(parseModule(f)))
    .map((f) => path.relative(ROOT, f));
  for (const f of queue) seen.add(f);
  while (queue.length) {
    const file = queue.shift()!;
    for (const specifier of runtimeImports(parseModule(path.join(ROOT, file)))) {
      const target = resolveImport(specifier, path.join(ROOT, file));
      if (seen.has(target) || !target.startsWith("src/") || !existsSync(path.join(ROOT, target))) continue;
      seen.add(target);
      queue.push(target);
    }
  }
  return [...seen].sort();
}

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Each write a module sends, its URL read where it can be. */
export function writesIn(file: string, text: string): Site[] {
  return writeCalls(parse(file, text)).map((w) => w.site);
}

/** Each write a module sends, with the call that sends it and its owner. */
function writeCalls(source: ts.SourceFile): { site: Site; owner: Owner | null; call: ts.CallExpression }[] {
  const file = source.fileName;
  const consts = new Map<string, ts.Expression[]>();
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, [...(consts.get(n.name.text) ?? []), n.initializer]);
    ts.forEachChild(n, collect);
  };
  collect(source);
  /** One `const` of the name in the module, or nothing: two would be guessing. */
  const only = (name: string) => (consts.get(name)?.length === 1 ? consts.get(name)![0] : null);
  const url = (e: ts.Expression, depth = 0): string | null => {
    if (depth > 3) return null;
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) return url(e.expression, depth);
    if (ts.isIdentifier(e)) {
      const init = only(e.text);
      return init ? url(init, depth + 1) : null;
    }
    if (ts.isTemplateExpression(e)) {
      let s = e.head.text;
      for (const span of e.templateSpans) {
        // A hole holding a path of its own (`${base}/accept`) is read as one.
        const init = ts.isIdentifier(span.expression) ? only(span.expression.text) : null;
        const inner = init ? url(init, depth + 1) : null;
        s += (inner?.startsWith("/") ? inner : HOLE) + span.literal.text;
      }
      return s;
    }
    return null;
  };
  const methodOf = (init: ts.Expression | undefined, otherwise: string | null): string => {
    if (!init) return otherwise ?? "GET";
    if (!ts.isObjectLiteralExpression(init)) return "?";
    for (const p of init.properties) {
      if (ts.isSpreadAssignment(p)) return "?";
      if (p.name && ts.isIdentifier(p.name) && p.name.text === "method") {
        return ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer) ? p.initializer.text.toUpperCase() : "?";
      }
    }
    return otherwise ?? "GET";
  };
  const sites: { site: Site; owner: Owner | null; call: ts.CallExpression }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) && ["window", "globalThis"].includes(c.expression.getText()) ? c.name.text : "";
      let method: string | null = null;
      let target: ts.Expression | undefined;
      // `useWriter`'s writer, named `writer` wherever it is used, is read as `useWrite` is.
      if (name === "useWrite" || name === "writer") {
        method = ts.isStringLiteralLike(n.arguments[0]) ? n.arguments[0].text.toUpperCase() : "?";
        target = n.arguments[1];
      } else if (name === "mutate") {
        method = methodOf(n.arguments[1], "POST");
        target = n.arguments[0];
      } else if (name === "fetch") {
        method = methodOf(n.arguments[1], null);
        target = n.arguments[0];
      }
      if (method && target && method !== "GET" && method !== "HEAD") {
        const read = method === "?" ? null : url(target);
        const line = source.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        const owner = ownerOf(n);
        sites.push({ site: { file, line, method, url: read?.startsWith("/") ? read : null, text: target.getText().replace(/\s+/g, " "), owner: owner?.name ?? "(module)" }, owner, call: n });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return sites;
}

/** Every write the browser's bundle sends. */
export function pageWriteSites(): Site[] {
  return browserModules()
    .filter((f) => !SENDERS.has(f))
    .flatMap((f) => writesIn(f, ts.sys.readFile(path.join(ROOT, f)) ?? ""));
}

const segments = (p: string) => p.split(/[?#]/)[0].split("/").filter(Boolean);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether one segment of a page's URL may be one segment of a pattern. */
function segmentFits(url: string, pattern: string): boolean {
  if (pattern.startsWith("[")) return true;
  if (!url.includes(HOLE)) return url === pattern;
  return new RegExp(`^${url.split(HOLE).map(escape).join(".*")}$`).test(pattern);
}

/** The manifest patterns answering `method` that a page's URL may reach: one, unless a hole leaves it open. */
export function patternsFor(method: string, url: string, routes: Record<string, Partial<Record<string, unknown>>> = API_ROUTES): string[] {
  const u = segments(url);
  return Object.keys(routes).filter((pattern) => {
    if (!routes[pattern][method]) return false;
    const p = segments(pattern);
    const rest = p.findIndex((s) => s.includes("..."));
    if (rest >= 0) return u.length >= (p[rest].startsWith("[[") ? rest : rest + 1) && p.slice(0, rest).every((s, i) => segmentFits(u[i], s));
    return u.length === p.length && u.every((s, i) => segmentFits(s, p[i]));
  });
}

/** An action's key: its method and its manifest pattern, as `page-writes.test.ts` names it. */
export const actionKey = (method: string, pattern: string) => `${method} ${pattern}`;

/** A site that can't be read, as the hand list names it: its file, method and URL's code. */
export const siteKey = (s: Site) => `${s.file} ${s.method} ${s.text}`;

/** An action budget's key: a method, a path, and a `#shape` where it is measured more than one way. */
const ACTION_KEY = /^(POST|PATCH|PUT|DELETE) \/\S+$/;

/**
 * The actions an area's table budgets, read from its source rather than
 * imported, since a table's arranges reach the store and the session
 * manager: each property named like an action key.
 */
export function budgetedIn(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const keys: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && ts.isStringLiteralLike(n.name) && ACTION_KEY.test(n.name.text)) keys.push(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(source);
  return keys;
}

/**
 * What a press looks like while its write is out, and when it fails
 * (AFK-4644): the UX standard's *A press says what it is doing until afk
 * answers* and *A failure reads in afk's words, never the browser's*, read
 * from the code as the sites are. A site is judged in its owner, the nearest
 * component or hook around it (a function named `Like` or `useLike`), or
 * else the outermost function.
 *
 * - **Pending.** Each write the owner sends is preceded, in the function
 *   it sits in, by the setting of a state named for the act in flight
 *   (`busy`, `pending`, `pressed`, `out`, or a word in -ing, from
 *   `useState` or `useReducer`), or of any state to such a word
 *   (`setState("busy")`), or of a field so named to `true` in a copy handed
 *   to the owner's own parameter, where the owner draws that field
 *   (`onChange({ ...row, checking: true })`, `row.checking`); or else
 *   every call of that function is, as Place's `setBusy` precedes `send`,
 *   which writes. The state is read where the owner draws, in its JSX or
 *   in what a hook returns, directly or through a value worked out from it
 *   (`shown = pending ?? saved`), but never through a `disabled`,
 *   `aria-disabled` or `readOnly` attribute alone (AFK-9850, AFK-10591): a
 *   press that only greys out, or a switch only locked, shows nothing of
 *   the act. What else a state reaches in JSX counts,
 *   a `className` included, so a press that only dims itself still passes.
 *   Marking the press in todo-press's store (`pressTodo`), which every row
 *   drawing the todo reads, counts too. A handler handed to a component as
 *   a prop, inline (`onSend={(w) => send(w)}`) or by name (`onEnd={end}`),
 *   is that component's press: it is read there, in the module or in the
 *   one it is imported from, for the state it sets before calling the prop.
 *   Each write is read on its own (AFK-11187): a site of the owner's,
 *   held where every call of what it sends (the `mutate` or `fetch`
 *   itself, or the name a `useWrite` sender is given) has a pending state
 *   before it, and each sender the owner is handed, held the same way, so
 *   `page-writes.test.ts` can hold each write rather than the owner.
 * - **Words.** No text in the owner shows a reply's status bare: a template
 *   or a sum with `x.status` in it, or `?? x.status` and `|| x.status`
 *   standing in for an error, as *failed (504)* reads.
 *
 * A component or function handed a sender (a parameter typed `Sender`, as
 * a dialog's `send` is) is an owner too (AFK-7907), marked `wordsOnly`: its
 * pending state is read where it calls that sender, and `page-writes.test.ts`
 * judges it unless the entry of a caller that hands it the sender reads it
 * there by name (AFK-8776).
 *
 * It is a reading of names, so `page-writes.test.ts` says by hand where the
 * pending state is drawn somewhere the reading doesn't follow, which writes
 * are no press, and which owners still fall short, each by the todo that
 * brings it up.
 */
export type PressReading = {
  /** The owner's name, as `Site.owner` names it. */
  owner: string;
  /** The pending state it holds and draws, by name, or null. */
  pending: string | null;
  /** Each place it shows a status bare, by its code. */
  bare: string[];
  /** The lines of the writes it sends with no pending state before them. */
  unshown: number[];
  /** Each write it sends, and whether it draws a pending state for that write itself (AFK-11187). */
  writes: PressWrite[];
  /** Set where it sends only through a sender it is handed (AFK-7907): its pending state is judged unless a caller's entry reads it (AFK-8776). */
  wordsOnly?: true;
};

/** A write an owner sends: a site of its own, or a sender it is handed (AFK-7907), by the sender's name. */
export type PressWrite = ({ site: Site } | { handed: string }) & { shown: boolean };

/** The writes an owner sends itself: its sites, and the senders it is handed, each by the name it is called by. */
export type Own = { sites: { site: Site; call: ts.CallExpression }[]; senders: string[] };

/** A state named for the act in flight. */
const PENDING_NAME = /^out$|(busy|pending|pressed|inFlight|\wing)$/i;

/** The hooks whose first element is a state. */
export const STATE_HOOKS = new Set(["useState", "useReducer"]);

type Owner = { name: string; node: ts.Node };

/** The function a component or hook is, by its name. */
export function nameOf(n: ts.Node): string | null {
  if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
  if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
  if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
  if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isCallExpression(n.parent) && ts.isVariableDeclaration(n.parent.parent) && ts.isIdentifier(n.parent.parent.name)) {
    // `const X = memo(function …)` or `forwardRef(…)`.
    return n.parent.parent.name.text;
  }
  return null;
}

/** The nearest component or hook around a node, or else the outermost named function. */
export function ownerOf(node: ts.Node): Owner | null {
  let outer: Owner | null = null;
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    const name = nameOf(n);
    if (!name) continue;
    if (/^([A-Z]|use[A-Z])/.test(name)) return { name, node: n };
    outer = { name, node: n };
  }
  return outer;
}

const isStatus = (e: ts.Node): boolean => ts.isPropertyAccessExpression(e) && e.name.text === "status";

/**
 * Every owner of a write in a module, read for its pending state and its
 * words; and every owner handed a sender (AFK-7907), read for its words.
 */
export function pressesIn(file: string, text: string): PressReading[] {
  const source = parse(file, text);
  return [...ownersIn(source)].map(([owner, { node, handed, own: { sites, senders } }]) => ({
    owner,
    ...readOwner(node, [...handed], follower(source, 0), { own: { sites, senders: [...new Set(senders)] } }),
    ...(sites.length ? {} : { wordsOnly: true as const }),
  }));
}

/** A module parsed as `pressesIn` reads it. */
export const parsed = parse;

/** Every owner of a write in a module, by name: its node, the senders it is handed, and the writes it sends itself. */
export function ownersIn(source: ts.SourceFile): Map<string, { node: ts.Node; handed: Set<string>; own: Own }> {
  const owners = new Map<string, { node: ts.Node; handed: Set<string>; own: Own }>();
  const add = (owner: Owner | null, handed: string[], own: Partial<Own>) => {
    const name = owner?.name ?? "(module)";
    const entry = owners.get(name) ?? { node: owner?.node ?? source, handed: new Set<string>(), own: { sites: [], senders: [] } };
    for (const h of handed) entry.handed.add(h);
    entry.own.sites.push(...(own.sites ?? []));
    entry.own.senders.push(...(own.senders ?? []));
    owners.set(name, entry);
  };
  for (const { owner, site, call } of writeCalls(source)) add(owner, [], { sites: [{ site, call }] });
  for (const { fn, names, senders } of handedSenders(source)) add(ownerOf(fn.parameters[0]), names, { senders });
  return owners;
}

/**
 * The senders a module's functions are handed (AFK-7907): each parameter
 * typed `Sender`, or `ReturnType<typeof useWrite>`, by its name, and each
 * member of a parameter's type that is one, at any depth, by the member's
 * name (`{ send }: { send: Sender }`, `install?: { send: Sender | null }`).
 * A type is read through unions, parentheses, optional members and the
 * module's own aliases and interfaces. What it can't see: a props type
 * imported from another module, `Sender` imported under another name, and
 * a `Writer` whose writer isn't named `writer`.
 */
function handedSenders(source: ts.SourceFile): { fn: ts.SignatureDeclaration; names: string[]; senders: string[] }[] {
  const declared = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if ((ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) && !declared.has(statement.name.text)) declared.set(statement.name.text, statement);
  }
  /** The module's own type a reference names: an alias's type, or an interface. */
  const local = (t: ts.TypeReferenceNode): ts.Node | undefined => {
    const d = ts.isIdentifier(t.typeName) ? declared.get(t.typeName.text) : undefined;
    return d && ts.isTypeAliasDeclaration(d) ? d.type : d;
  };
  const isSender = (t: ts.Node | undefined, depth = 0): boolean => {
    if (!t || depth > HANDS) return false;
    if (ts.isParenthesizedTypeNode(t)) return isSender(t.type, depth);
    if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.some((m) => isSender(m, depth));
    if (!ts.isTypeReferenceNode(t)) return false;
    const name = t.typeName.getText();
    if (name === "Sender") return true;
    const arg = t.typeArguments?.[0];
    if (name === "ReturnType" && arg && ts.isTypeQueryNode(arg) && arg.exprName.getText() === "useWrite") return true;
    return isSender(local(t), depth + 1);
  };
  const members = (t: ts.Node | undefined, depth = 0): ts.PropertySignature[] => {
    if (!t || depth > HANDS) return [];
    if (ts.isParenthesizedTypeNode(t)) return members(t.type, depth);
    if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.flatMap((m) => members(m, depth));
    if (ts.isTypeLiteralNode(t) || ts.isInterfaceDeclaration(t)) return t.members.filter(ts.isPropertySignature);
    if (ts.isTypeReferenceNode(t)) return members(local(t), depth + 1);
    return [];
  };
  const key = (m: ts.PropertySignature) => (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : null);
  /** The names of a type's members that are senders, nested ones included (`install.send`). */
  const named = (t: ts.Node | undefined, depth = 0): string[] =>
    depth > HANDS ? [] : members(t).flatMap((m) => [...(isSender(m.type) && key(m) ? [key(m)!] : []), ...named(m.type, depth + 1)]);
  const out: { fn: ts.SignatureDeclaration; names: string[]; senders: string[] }[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) && n.body) {
      const names: string[] = [];
      /** Each sender by the one name it is called by, as a write of the function's (AFK-11187). */
      const senders: string[] = [];
      for (const p of n.parameters) {
        if (ts.isIdentifier(p.name) && isSender(p.type)) names.push(p.name.text), senders.push(p.name.text);
        const taken = new Set<string>();
        if (ts.isObjectBindingPattern(p.name)) {
          const top = new Set(members(p.type).filter((m) => isSender(m.type)).map(key));
          // A sender renamed as it is taken (`{ send: post }`) is called by its new name.
          for (const e of p.name.elements) {
            const member = (e.propertyName ?? e.name).getText();
            if (top.has(member) && ts.isIdentifier(e.name)) names.push(e.name.text), senders.push(e.name.text), taken.add(member);
          }
        }
        // A member's sender is called as a method (`install.send()`), which the reading takes by the member's name.
        names.push(...named(p.type));
        senders.push(...named(p.type).filter((m) => !taken.has(m)));
      }
      if (names.length) out.push({ fn: n, names: [...new Set(names)], senders });
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

/** How deep a press may be handed on, component to component, before the reading stops following it. */
const HANDS = 3;

/**
 * A component a module draws, by its tag, read for the pending state it
 * holds around the prop it is handed: defined in the module, or imported
 * from another one under `src/`.
 */
type Follow = (tag: string, prop: string) => string | null;

function follower(source: ts.SourceFile, depth: number): Follow {
  return (tag, prop) => {
    if (depth >= HANDS) return null;
    const local = findNamed(source, tag);
    if (local) return handedPending(local, [prop], follower(source, depth + 1));
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause) continue;
      const clause = statement.importClause;
      const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements.find((e) => e.name.text === tag) : undefined;
      if (clause.name?.text !== tag && !named) continue;
      const file = resolveImport(statement.moduleSpecifier.text, path.resolve(ROOT, source.fileName));
      if (!file.startsWith("src/") || !existsSync(path.join(ROOT, file))) return null;
      const other = parse(file, readFileSync(path.join(ROOT, file), "utf8"));
      // A default import is named by the module's own default export.
      const node = named ? findNamed(other, (named.propertyName ?? named.name).text) : defaultExport(other);
      return node ? handedPending(node, [prop], follower(other, depth + 1)) : null;
    }
    return null;
  };
}

function findNamed(source: ts.SourceFile, name: string): ts.Node | null {
  let found: ts.Node | null = null;
  const find = (n: ts.Node) => {
    if (found) return;
    if (nameOf(n) === name) found = n;
    else ts.forEachChild(n, find);
  };
  find(source);
  return found;
}

function defaultExport(source: ts.SourceFile): ts.Node | null {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return statement;
  }
  return null;
}

/**
 * The pending state a component holds around a call of its own, by name:
 * where `page-writes.test.ts` says another component draws an owner's
 * pending state, that component, sending through `calls` (the prop or the
 * helper it is handed) rather than a write of its own.
 */
export function pendingIn(file: string, text: string, owner: string, calls: string[]): string | null {
  const source = parse(file, text);
  const found = findNamed(source, owner);
  return found ? handedPending(found, calls, follower(source, 0)) : null;
}

function readOwner(owner: ts.Node, handed: string[] = [], follow: Follow = () => null, { onlyHanded = false, own = { sites: [], senders: [] } }: { onlyHanded?: boolean; own?: Own } = {}): OwnerReading {
  /** Each state's setter, by the state's name. */
  const setters = new Map<string, string>();
  /** What `useWrite` gave each name: a sender, whose call is a write. */
  const senders = new Set(["mutate", "fetch", ...handed]);
  const drawn = new Set<string>();
  /** Each field the owner draws off a name (`row.checking`). */
  const drawnFields = new Set<string>();
  /** What each name declared in the owner is worked out from, so a state drawn through one (`weight = pending ?? saved`) counts. */
  const from = new Map<string, Set<string>>();
  const bare: string[] = [];
  const callee = (n: ts.CallExpression) => {
    const c = ts.isNonNullExpression(n.expression) ? n.expression.expression : n.expression;
    // A method is a sender only where it was handed in (`install.send`): `ws.close()` is no local `close`.
    return ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) && handed.includes(c.name.text) ? c.name.text : "";
  };
  const visit = (n: ts.Node, drawing: boolean) => {
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(n.initializer)) {
      const hook = n.initializer.expression;
      const hookName = ts.isIdentifier(hook) ? hook.text : ts.isPropertyAccessExpression(hook) ? hook.name.text : "";
      if (STATE_HOOKS.has(hookName) && ts.isArrayBindingPattern(n.name)) {
        const [first, second] = n.name.elements;
        if (first && second && ts.isBindingElement(first) && ts.isIdentifier(first.name) && ts.isBindingElement(second) && ts.isIdentifier(second.name)) setters.set(first.name.text, second.name.text);
      }
      if ((hookName === "useWrite" || hookName === "writer") && ts.isIdentifier(n.name)) senders.add(n.name.text);
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const names = new Set<string>();
      const read = (c: ts.Node) => {
        if (ts.isIdentifier(c)) names.add(c.text);
        ts.forEachChild(c, read);
      };
      read(n.initializer);
      from.set(n.name.text, names);
    }
    if (drawing && ts.isIdentifier(n)) drawn.add(n.text);
    if (drawing && ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) drawnFields.add(`${n.expression.text}.${n.name.text}`);
    if (ts.isTemplateSpan(n) && isStatus(n.expression)) bare.push(n.parent.getText().replace(/\s+/g, " "));
    if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if ((k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken) && isStatus(n.right)) bare.push(n.getText().replace(/\s+/g, " "));
      if (k === ts.SyntaxKind.PlusToken && (isStatus(n.left) || isStatus(n.right))) bare.push(n.getText().replace(/\s+/g, " "));
    }
    // A component draws in its JSX; a hook draws what it returns, in the component that calls it.
    const draws = drawing || ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || (ts.isReturnStatement(n) && n.parent?.parent === owner);
    // A press only locked by its state shows nothing of the act (AFK-9850): `disabled={busy}` alone draws no word.
    ts.forEachChild(n, (c) => visit(c, draws && !isLock(c)));
  };
  visit(owner, false);
  // A state is the press's pending state where a function that sends a write sets it, to something, before it sends.
  const byState = new Map([...setters].map(([state, setter]) => [setter, state]));
  /**
   * The writes themselves: what `mutate`, `fetch`, a `useWrite` sender or a
   * handed prop sends. Read for what it is handed alone, an owner is judged
   * on those calls, not on writes of its own.
   */
  const primary = new Set(onlyHanded ? handed : senders);
  const sends = (c: ts.CallExpression) => primary.has(callee(c)) && (callee(c) !== "fetch" || isWriteFetch(c));
  const writes = (c: ts.CallExpression) => senders.has(callee(c)) && (callee(c) !== "fetch" || isWriteFetch(c));
  // A function of the owner's own that sends a write is a sender too, so a press calling it is judged.
  for (let grew = true; grew; ) {
    grew = false;
    const local = (n: ts.Node) => {
      const name = n !== owner ? nameOf(n) : null;
      if (name && !senders.has(name)) {
        let sends = false;
        const look = (c: ts.Node) => {
          if (ts.isCallExpression(c) && writes(c)) sends = true;
          if (!sends) ts.forEachChild(c, look);
        };
        ts.forEachChild(n, look);
        if (sends) {
          senders.add(name);
          grew = true;
        }
      }
      ts.forEachChild(n, local);
    };
    local(owner);
  }
  const queue = [...drawn];
  for (const name of queue) {
    for (const dep of from.get(name) ?? []) {
      if (drawn.has(dep)) continue;
      drawn.add(dep);
      queue.push(dep);
    }
  }
  // Every call in the owner, in order, and the named function each sits in.
  const calls: ts.CallExpression[] = [];
  const refs: ts.Identifier[] = [];
  const collect = (c: ts.Node) => {
    if (ts.isCallExpression(c)) calls.push(c);
    if (ts.isIdentifier(c)) refs.push(c);
    ts.forEachChild(c, collect);
  };
  collect(owner);
  /** The functions around a call, innermost first, up to the first named one (or the owner, where none is). */
  const around = (n: ts.Node): ts.Node[] => {
    const out: ts.Node[] = [];
    for (let p = n.parent; p && p !== owner; p = p.parent) {
      if (!ts.isFunctionLike(p)) continue;
      out.push(p);
      if (nameOf(p)) return out;
    }
    return out.length ? out : [owner];
  };
  /** The owner's own parameters, by name, a destructured one's members included. */
  const params = paramsOf(owner);
  /**
   * The field a call marks for the act (AFK-8776): a parameter of the owner's
   * handed a copy of `x` with a field named for the act set to `true` after
   * the copy (`onChange({ ...row, checking: true })`), where the owner draws
   * `x.checking`.
   */
  const marked = (c: ts.CallExpression): string | null => {
    const arg = c.arguments[0];
    if (!ts.isIdentifier(c.expression) || !params.has(c.expression.text) || !arg || !ts.isObjectLiteralExpression(arg)) return null;
    const spreads = arg.properties.map((p, i) => [p, i] as const).filter(([p]) => ts.isSpreadAssignment(p));
    const [last, at] = spreads.at(-1) ?? [];
    if (!last || !ts.isSpreadAssignment(last) || !ts.isIdentifier(last.expression)) return null;
    const copied = last.expression.text;
    for (const p of arg.properties.slice(at! + 1)) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name) || p.initializer.kind !== ts.SyntaxKind.TrueKeyword) continue;
      if (PENDING_NAME.test(p.name.text) && drawnFields.has(`${copied}.${p.name.text}`)) return p.name.text;
    }
    return null;
  };
  const unset = (arg: ts.Expression | undefined) => !arg || arg.kind === ts.SyntaxKind.FalseKeyword || arg.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(arg) && arg.text === "undefined");
  /** The pending state a call in `around` sets before `at`, drawn, or null. */
  const pendingBefore = (around: ts.Node, at: ts.Node): string | null => {
    for (const c of calls) {
      if (c.getStart() >= at.getStart() || c.getStart() < around.getStart() || c.getEnd() > around.getEnd()) continue;
      if (callee(c) === "pressTodo") return "pressTodo";
      const arg = c.arguments[0];
      const field = marked(c);
      if (field) return field;
      const state = byState.get(callee(c));
      if (!state || !drawn.has(state)) continue;
      // A state named for the act, or one set to a word for it (`setState("busy")`).
      if (!PENDING_NAME.test(state) && !(arg && ts.isStringLiteralLike(arg) && PENDING_NAME.test(arg.text))) continue;
      if (!unset(arg)) return state;
    }
    return null;
  };
  /**
   * The pending state a write, or a call of a function that sends one, shows
   * at once: one set before it in the function around it, or else in every
   * function that calls that one.
   */
  const covered = (at: ts.CallExpression, seen: Set<ts.Node>): string | null => {
    const fns = around(at);
    for (const fn of fns) {
      const here = pendingBefore(fn, at);
      if (here) return here;
    }
    // A handler drawn inline as a component's prop (`onSend={(w) => send(w)}`) is that component's press.
    for (const fn of fns) {
      const handedTo = propOf(fn);
      if (handedTo) return follow(handedTo.tag, handedTo.prop);
    }
    const named = fns.at(-1)!;
    const name = named !== owner ? nameOf(named) : null;
    if (!name || seen.has(named)) return null;
    seen.add(named);
    const inside = (n: ts.Node) => n.getStart() >= named.getStart() && n.getEnd() <= named.getEnd();
    const callers = calls.filter((c) => callee(c) === name && !inside(c));
    // Handed by name as a component's prop (`onEnd={end}`): judged in that component.
    const props = refs.filter((r) => r.text === name && !inside(r)).map(propOf).filter((h) => h !== null);
    if (!callers.length && !props.length) return null;
    let state: string | null = null;
    for (const c of callers) {
      const s = covered(c, seen);
      if (!s) return null;
      state ??= s;
    }
    for (const h of props) {
      const s = follow(h.tag, h.prop);
      if (!s) return null;
      state ??= s;
    }
    return state;
  };
  let pending: string | null = null;
  const unshown: number[] = [];
  for (const c of calls) {
    if (!sends(c)) continue;
    const s = covered(c, new Set());
    if (s) pending ??= s;
    else unshown.push(c.getSourceFile().getLineAndCharacterOfPosition(c.getStart()).line + 1);
  }
  if (unshown.length || !calls.some(sends)) pending = null;
  const shownBy = shownIn({ owner, calls, refs, callee, covered, follow });
  return { pending, bare, unshown, writes: ownWrites(own, { owner, direct: (c) => (sends(c) ? covered(c, new Set()) : null), senders, shownBy }), shownBy };
}

/** What `readOwner` reads of an owner, with how each of its senders shows a pending state. */
type OwnerReading = { pending: string | null; bare: string[]; unshown: number[]; writes: PressWrite[]; shownBy: ShownBy };

/** The pending state a sender shows wherever it goes, within a scope of the owner, or null. */
type ShownBy = (name: string, scope?: ts.Node) => string | null;

/** An owner's own parameters, by name, a destructured one's members included. */
function paramsOf(owner: ts.Node): Set<string> {
  return new Set(ts.isFunctionLike(owner) ? owner.parameters.flatMap(paramNames) : []);
}

/** The names a parameter binds: its own, or a destructured one's members. */
function paramNames(p: ts.ParameterDeclaration): string[] {
  if (ts.isIdentifier(p.name)) return [p.name.text];
  if (!ts.isObjectBindingPattern(p.name)) return [];
  return p.name.elements.flatMap((e) => (ts.isIdentifier(e.name) ? [e.name.text] : []));
}

/** Whether an expression stands for one of `names`: itself, or a choice with it on a side (`adding ? create : patch`, `open && send`). */
function standsFor(e: ts.Expression, names: Set<string>): boolean {
  const bare = unwrapped(e);
  return ts.isIdentifier(bare) ? names.has(bare.text) : sidesOf(bare).some((side) => standsFor(side, names));
}

/** What wraps an expression without changing its value: parentheses, `!`, `as`. */
const WRAPS = [ts.isParenthesizedExpression, ts.isNonNullExpression, ts.isAsExpression];
const isWrap = (n: ts.Node): n is ts.ParenthesizedExpression | ts.NonNullExpression | ts.AsExpression => WRAPS.some((is) => is(n));
const unwrapped = (e: ts.Expression): ts.Expression => (isWrap(e) ? unwrapped(e.expression) : e);

/** The operators whose value may be either side. */
const EITHER = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);

/** The sides a choice's value may be: a conditional's branches, either side of `??` or `||`, the right of `&&`. */
function sidesOf(e: ts.Node): ts.Expression[] {
  if (ts.isConditionalExpression(e)) return [e.whenTrue, e.whenFalse];
  if (!ts.isBinaryExpression(e)) return [];
  if (EITHER.has(e.operatorToken.kind)) return [e.left, e.right];
  return e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [e.right] : [];
}

/** A sender's name and each name declared within reach that stands for it (`send = adding ? create : patch`). */
export function aliasesOf(name: string, refs: ts.Identifier[]): Set<string> {
  const names = new Set([name]);
  const declares = (r: ts.Identifier) => ts.isVariableDeclaration(r.parent) && r.parent.name === r && !!r.parent.initializer && standsFor(r.parent.initializer, names);
  for (let grew = true; grew; ) {
    const more = refs.filter((r) => !names.has(r.text) && declares(r));
    for (const r of more) names.add(r.text);
    grew = more.length > 0;
  }
  return names;
}

/**
 * How each sender of an owner shows a pending state wherever it goes: each
 * call of it with one before it, and each component it is handed to as a
 * prop (`send={give}`) holding one around its calls of that prop. The first
 * such state, or null; a sender neither called nor handed on to a
 * component shows nothing here.
 */
function shownIn(read: { owner: ts.Node; calls: ts.CallExpression[]; refs: ts.Identifier[]; callee: (c: ts.CallExpression) => string; covered: (c: ts.CallExpression, seen: Set<ts.Node>) => string | null; follow: Follow }): ShownBy {
  return (name, scope = read.owner) => {
    const within = (n: ts.Node) => n.getStart() >= scope.getStart() && n.getEnd() <= scope.getEnd();
    const names = aliasesOf(name, read.refs.filter(within));
    const of = read.calls.filter((c) => within(c) && names.has(read.callee(c)));
    const props = read.refs.filter((r) => within(r) && names.has(r.text)).map((r) => propOf(handedOn(r))).filter((h) => h !== null);
    const states = [...of.map((c) => read.covered(c, new Set())), ...props.map((h) => read.follow(h.tag, h.prop))];
    return states.length && states.every((s) => s !== null) ? states[0] : null;
  };
}

/** The name a `useWrite` or `writer` site's sender is given, where it is given one. */
const senderName = (call: ts.CallExpression) => (ts.isVariableDeclaration(call.parent) && ts.isIdentifier(call.parent.name) ? call.parent.name.text : null);

/** Where that name is read: the function or block it is declared in, since five presses may each name theirs `send`. */
export function scopeOf(call: ts.CallExpression, owner: ts.Node): ts.Node {
  for (let p: ts.Node | undefined = call.parent; p && p !== owner; p = p.parent) if (ts.isBlock(p) || ts.isFunctionLike(p)) return p;
  return owner;
}

/**
 * Each write an owner sends itself, read on its own (AFK-11187): a `mutate`
 * or `fetch` by the pending state before it (`direct`), a `useWrite` or
 * `writer` sender by where its name goes, and a sender it is handed the same
 * way. A sender asked for only to learn whether the person may send is none.
 */
function ownWrites(own: Own, { owner, direct, senders, shownBy }: { owner: ts.Node; direct: (c: ts.CallExpression) => string | null; senders: Set<string>; shownBy: ShownBy }): PressWrite[] {
  const siteShown = (call: ts.CallExpression) => {
    const name = senderName(call);
    if (direct(call)) return true;
    return name !== null && senders.has(name) && shownBy(name, scopeOf(call, owner)) !== null;
  };
  return [
    ...own.sites.filter(({ call }) => !asksOnly(call)).map(({ site, call }) => ({ site, shown: siteShown(call) })),
    ...own.senders.map((name) => ({ handed: name, shown: shownBy(name) !== null })),
  ];
}

/**
 * The pending state a component holds around the props it is handed, read
 * where it calls them or hands them on to a component that does
 * (`send={install}`). A prop renamed as it is taken (`{ give: send }`) is
 * read by its new name.
 */
function handedPending(node: ts.Node, props: string[], follow: Follow): string | null {
  const handed = props.map((p) => boundAs(node, p));
  const r = readOwner(node, handed, follow, { onlyHanded: true });
  if (r.pending) return r.pending;
  const states = handed.filter((h) => usedIn(node, h)).map((h) => r.shownBy(h));
  return states.length && states.every((s) => s !== null) ? states[0] : null;
}

/** Whether a node reads a name, rather than declaring it. */
function readsAs(n: ts.Node, name: string): boolean {
  if (!ts.isIdentifier(n) || n.text !== name) return false;
  return !(ts.isBindingElement(n.parent) || ts.isParameter(n.parent));
}

/** Whether a name is read in a function anywhere but where it is declared. */
function usedIn(node: ts.Node, name: string): boolean {
  let used = false;
  const look = (n: ts.Node) => {
    if (readsAs(n, name)) used = true;
    if (!used) ts.forEachChild(n, look);
  };
  ts.forEachChild(node, look);
  return used;
}

/** The attributes that lock a control and show nothing of why: what a state reaches through them isn't drawn (AFK-9850, a switch's `readOnly` AFK-10591). */
const LOCKS = new Set(["disabled", "aria-disabled", "readOnly"]);

export const isLock = (n: ts.Node): boolean => ts.isJsxAttribute(n) && ts.isIdentifier(n.name) && LOCKS.has(n.name.text);

/** The name a component's first parameter takes a prop by: its own, unless it is renamed as it is taken. */
function boundAs(owner: ts.Node, prop: string): string {
  const first = ts.isFunctionLike(owner) ? owner.parameters[0] : undefined;
  if (!first || !ts.isObjectBindingPattern(first.name)) return prop;
  const e = first.name.elements.find((e) => (e.propertyName ?? e.name).getText() === prop);
  return e && ts.isIdentifier(e.name) ? e.name.text : prop;
}

/** The expression a name is handed on as: itself, or a choice it is one side of (`ready ? send : null`, `ready && send`). */
function handedOn(n: ts.Node): ts.Node {
  const p = n.parent;
  if (!p) return n;
  return isWrap(p) || sidesOf(p).includes(n as ts.Expression) ? handedOn(p) : n;
}

/** A sender asked for only to learn whether the person may send (`writer(…) !== null`, `!useWrite(…)`): no write. */
export function asksOnly(call: ts.CallExpression): boolean {
  let n: ts.Node = call;
  while (ts.isParenthesizedExpression(n.parent) || ts.isNonNullExpression(n.parent)) n = n.parent;
  const p = n.parent;
  if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
  return ts.isBinaryExpression(p) && [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(p.operatorToken.kind);
}

/** The component and prop a node is handed to, where it is a JSX attribute's whole value. */
function propOf(n: ts.Node): { tag: string; prop: string } | null {
  const expression = n.parent;
  if (!expression || !ts.isJsxExpression(expression)) return null;
  const attribute = expression.parent;
  if (!ts.isJsxAttribute(attribute) || !ts.isIdentifier(attribute.name)) return null;
  const element = attribute.parent.parent;
  if (!ts.isJsxOpeningElement(element) && !ts.isJsxSelfClosingElement(element)) return null;
  const tag = element.tagName.getText();
  return /^[A-Z]/.test(tag) ? { tag, prop: attribute.name.text } : null;
}

/** A `fetch` that names a method other than GET or HEAD. */
function isWriteFetch(c: ts.CallExpression): boolean {
  const init = c.arguments[1];
  if (!init || !ts.isObjectLiteralExpression(init)) return false;
  return init.properties.some((p) => p.name && ts.isIdentifier(p.name) && p.name.text === "method" && !(ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer) && /^(GET|HEAD)$/i.test(p.initializer.text)));
}
