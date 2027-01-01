import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { parseModule } from "./guardrails/imports";

/**
 * No server module keeps state once per bundle without saying why (rule 2.15
 * of the Verification standard, AFK-3100).
 *
 * Instrumentation (the clocks), the proxy and the route handlers are separate
 * bundles, each with its own copy of every module. So a module-level `let`, a
 * Map a module fills or a field a singleton writes holds one value in each, and
 * what one copy sets or clears the others never see: AFK-1946 kept the pace's
 * spend memo in a `let`, and each copy read the spend for itself (AFK-2978).
 * Shared state lives on `globalThis`, and a test loads its module twice under
 * `vi.resetModules` to show both copies read one value.
 *
 * So this refuses, in every server module (`held` below):
 * - a top-level `let` or `var`, a top-level IIFE's included;
 * - a top-level const the module, or another held module through its import,
 *   writes: any method of a Map, Set, WeakMap, WeakSet or array but the
 *   read-only ones, a member assignment, `++`, `--`, `delete` or
 *   `Object.assign`. A const made from `globalThis` is on `globalThis`, so its
 *   writes pass, and so does a table nothing writes;
 * - a field that the methods of a class declared in a held module write outside
 *   its constructor, where the module makes one at the top level, as
 *   `Class.field`;
 * - a top-level `new` of a class it can't read, beyond the built-ins below;
 * - a key a module puts on `globalThis`, unless a test file loads that module
 *   twice: in one function, an import of it, `vi.resetModules()`, and another
 *   import of it, as `twoCopies` in `pace-read.global.test.ts` does, or a
 *   static import of it and, after `vi.resetModules()`, a dynamic one. A key is
 *   a member of the type a `globalThis` cast names, a property read or written
 *   on `globalThis` (or a const holding it uncast), a `declare global` var, or
 *   `globalThis[K]` for K a string or `Symbol.for(...)`. A cast to a type it
 *   can't read, or a key it can't name, is refused as `globalThis[?]`.
 *
 * unless `module-state.baseline.json` names it, as `<file> <name>`, with why
 * each bundle's own copy is harmless, or that it moves. An entry that matches
 * nothing fails too, so the list only shrinks but where a change says why
 * (Verification standard 1.1.4, 2.2).
 *
 * Read from the syntax alone: a write through an alias (`const m = MEMO;
 * m.set(…)`), a method call on a collection held inside an object, or a key a
 * test loads twice only through a route that imports it, are out of its sight.
 */

// A plain copy of the compiler's exports: read through the module runner's import, each `ts.isX` the walks call millions of times cost about four times as much.
const TS: typeof ts = { ...ts };

const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "src");
const BASELINE = path.join(__dirname, "module-state.baseline.json");
const HOW =
  "Each bundle (the clocks, the proxy, each route) has its own copy of this module's state (Verification standard 2.15). Move it onto globalThis, with a test that loads the module twice under vi.resetModules (as pace-read.global.test.ts does), or add `<file> <name>` to src/lib/module-state.baseline.json with why each bundle's copy is harmless, and say why in the change's proof.";

const COLLECTIONS = new Set(["Map", "Set", "WeakMap", "WeakSet", "Array"]);
/** Built-ins a module may make at its top level: none keeps what a call writes, but for a RegExp's `lastIndex`. */
const BUILT_INS = new Set(["RegExp", "Date", "TextDecoder", "TextEncoder", "URL", "URLSearchParams", "Intl", "Error"]);
/** Methods that read a collection; any other method writes it, an unknown one included. */
const READS = new Set([
  "get", "has", "keys", "values", "entries", "forEach", "map", "filter", "find", "findIndex", "findLast", "findLastIndex",
  "includes", "indexOf", "lastIndexOf", "slice", "at", "join", "some", "every", "reduce", "reduceRight", "flat", "flatMap",
  "concat", "toString", "toLocaleString", "toSorted", "toReversed", "toSpliced", "with", "union", "intersection",
  "difference", "symmetricDifference", "isSubsetOf", "isSupersetOf", "isDisjointFrom",
]);

/**
 * Server code, as console-calls.guard.ts holds it, without its logger's and
 * kept files' exceptions: not a test, fixture or test helper, a component, a
 * page or a "use client" module. A module that imports vitest no bundle loads.
 */
export function held(rel: string, text: string): boolean {
  return heldPath(rel) && !/^\s*["']use client["']/.test(text) && !/from\s+["']vitest["']/.test(text);
}

/** Whether a file's path alone leaves it out: a test, fixture or helper, a component or a page. */
function heldPath(rel: string): boolean {
  if (/\.(test|fixture|guard)\.|(^|\/)test-[^/]+$|(^|\/)test-setup/.test(rel)) return false;
  return !(rel.startsWith("src/components/") || /^src\/app\/.*\/(page|layout|not-found|error|global-error|loading)\.tsx$/.test(rel));
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** A module specifier as a file under the root, or null for a package or a file not found. */
export function resolveSpecifier(from: string, spec: string, exists: (f: string) => boolean = existsSync): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (/\.(ts|tsx|mts)$/.test(candidate) && exists(candidate)) return candidate;
  }
  const stripped = base.replace(/\.(js|mjs)$/, "");
  return stripped !== base && exists(`${stripped}.ts`) ? `${stripped}.ts` : null;
}

const unwrap = (e: ts.Expression): ts.Expression => {
  for (;;) {
    if (TS.isParenthesizedExpression(e) || TS.isAsExpression(e) || TS.isSatisfiesExpression(e) || TS.isNonNullExpression(e) || TS.isTypeAssertionExpression(e)) e = e.expression;
    else return e;
  }
};

const isGlobalThis = (e: ts.Expression) => {
  const u = unwrap(e);
  return TS.isIdentifier(u) && u.text === "globalThis";
};

/** Every name a binding declares. */
function bindingNames(name: ts.BindingName, out: ts.Identifier[] = []): ts.Identifier[] {
  if (TS.isIdentifier(name)) out.push(name);
  else for (const el of name.elements) if (!TS.isOmittedExpression(el)) bindingNames(el.name, out);
  return out;
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  TS.isFunctionDeclaration(n) || TS.isFunctionExpression(n) || TS.isArrowFunction(n) || TS.isMethodDeclaration(n) || TS.isConstructorDeclaration(n) || TS.isGetAccessorDeclaration(n) || TS.isSetAccessorDeclaration(n);

/** The names a function declares for itself: its parameters, and every variable, function and catch binding inside it but in nested functions. */
function localNames(fn: ts.FunctionLikeDeclaration): Set<string> {
  const names = new Set<string>();
  for (const p of fn.parameters) for (const id of bindingNames(p.name)) names.add(id.text);
  const visit = (n: ts.Node) => {
    if (TS.isVariableDeclaration(n)) for (const id of bindingNames(n.name)) names.add(id.text);
    if (TS.isFunctionDeclaration(n) && n.name) names.add(n.name.text);
    if (TS.isClassDeclaration(n) && n.name) names.add(n.name.text);
    if (TS.isCatchClause(n) && n.variableDeclaration) for (const id of bindingNames(n.variableDeclaration.name)) names.add(id.text);
    if (isFunctionLike(n)) return;
    TS.forEachChild(n, visit);
  };
  if (fn.body) TS.forEachChild(fn.body, visit);
  return names;
}

/** The identifier at the root of `a.b[c].d`, with the first property after it. */
function rootOf(e: ts.Expression): { root: ts.Identifier; first: string | null } | null {
  let cur = unwrap(e);
  let first: string | null = null;
  while (TS.isPropertyAccessExpression(cur) || TS.isElementAccessExpression(cur)) {
    if (TS.isPropertyAccessExpression(cur)) first = cur.name.text;
    else first = TS.isStringLiteral(cur.argumentExpression) ? cur.argumentExpression.text : null;
    cur = unwrap(cur.expression);
  }
  return TS.isIdentifier(cur) ? { root: cur, first } : null;
}

const ASSIGNMENTS = new Set([
  TS.SyntaxKind.EqualsToken, TS.SyntaxKind.PlusEqualsToken, TS.SyntaxKind.MinusEqualsToken, TS.SyntaxKind.AsteriskEqualsToken,
  TS.SyntaxKind.SlashEqualsToken, TS.SyntaxKind.PercentEqualsToken, TS.SyntaxKind.AsteriskAsteriskEqualsToken,
  TS.SyntaxKind.LessThanLessThanEqualsToken, TS.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  TS.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, TS.SyntaxKind.AmpersandEqualsToken, TS.SyntaxKind.BarEqualsToken,
  TS.SyntaxKind.CaretEqualsToken, TS.SyntaxKind.BarBarEqualsToken, TS.SyntaxKind.AmpersandAmpersandEqualsToken,
  TS.SyntaxKind.QuestionQuestionEqualsToken,
]);

type Write = { target: ts.Expression; method: string | null };

/** Each write in a node: the expression written to, and for a call the method. */
function writesIn(node: ts.Node, visit: (w: Write, at: ts.Node) => void) {
  if (TS.isBinaryExpression(node) && ASSIGNMENTS.has(node.operatorToken.kind)) {
    const left = unwrap(node.left);
    if (TS.isPropertyAccessExpression(left) || TS.isElementAccessExpression(left)) visit({ target: left.expression, method: null }, node);
  }
  if ((TS.isPrefixUnaryExpression(node) || TS.isPostfixUnaryExpression(node)) && (node.operator === TS.SyntaxKind.PlusPlusToken || node.operator === TS.SyntaxKind.MinusMinusToken)) {
    const operand = unwrap(node.operand);
    if (TS.isPropertyAccessExpression(operand) || TS.isElementAccessExpression(operand)) visit({ target: operand.expression, method: null }, node);
  }
  if (TS.isDeleteExpression(node)) {
    const e = unwrap(node.expression);
    if (TS.isPropertyAccessExpression(e) || TS.isElementAccessExpression(e)) visit({ target: e.expression, method: null }, node);
  }
  if (TS.isCallExpression(node)) {
    const callee = unwrap(node.expression);
    if (TS.isPropertyAccessExpression(callee)) {
      const owner = unwrap(callee.expression);
      if (TS.isIdentifier(owner) && owner.text === "Object" && callee.name.text === "assign" && node.arguments[0]) visit({ target: node.arguments[0], method: null }, node);
      else visit({ target: callee.expression, method: callee.name.text }, node);
    }
  }
}

/** Whether a declaration's type or initialiser makes it a Map, Set, WeakMap, WeakSet or array. */
function isCollection(type: ts.TypeNode | undefined, init: ts.Expression | undefined): boolean {
  if (type) {
    if (TS.isArrayTypeNode(type)) return true;
    if (TS.isTypeReferenceNode(type) && TS.isIdentifier(type.typeName) && COLLECTIONS.has(type.typeName.text)) return true;
  }
  if (!init) return false;
  const u = unwrap(init);
  if (TS.isArrayLiteralExpression(u)) return true;
  if (TS.isNewExpression(u) && TS.isIdentifier(u.expression) && COLLECTIONS.has(u.expression.text)) return true;
  if (TS.isCallExpression(u)) {
    const c = unwrap(u.expression);
    if (TS.isIdentifier(c) && c.text === "Array") return true;
    if (TS.isPropertyAccessExpression(c) && TS.isIdentifier(c.expression) && c.expression.text === "Array") return true;
  }
  return false;
}

const mentions = (node: ts.Node, names: Set<string>): boolean => {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (TS.isIdentifier(n) && names.has(n.text)) found = true;
    else TS.forEachChild(n, visit);
  };
  visit(node);
  return found;
};

export type Finding = { file: string; line: number; name: string; what: string };

type ModuleRead = {
  file: string;
  source: ts.SourceFile;
  /** Top-level consts that could hold state, by name: whether a collection, and where. */
  consts: Map<string, { collection: boolean; node: ts.Node }>;
  /** Imports by local name: the file and the name it takes (`*` for a namespace). */
  imports: Map<string, { file: string; name: string }>;
  /** Top-level `new C()` of a class, by the const's name. */
  instances: { name: string; className: string; node: ts.Node }[];
  classes: Map<string, ts.ClassDeclaration>;
  /** The functions of top-level IIFEs, whose own declarations are top-level. */
  iifes: Set<ts.Node>;
  findings: Finding[];
};

const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

/** The statements a module runs at its top level: its own, and those of a top-level IIFE. */
function topStatements(source: ts.SourceFile, iifes = new Set<ts.Node>()): ts.Statement[] {
  const out: ts.Statement[] = [];
  const iifeBody = (e: ts.Expression): ts.Block | null => {
    let u = unwrap(e);
    if (TS.isVoidExpression(u) || TS.isAwaitExpression(u)) u = unwrap(u.expression);
    if (!TS.isCallExpression(u)) return null;
    const fn = unwrap(u.expression);
    if (!(TS.isFunctionExpression(fn) || TS.isArrowFunction(fn)) || !TS.isBlock(fn.body)) return null;
    iifes.add(fn);
    return fn.body;
  };
  const add = (statements: readonly ts.Statement[]) => {
    for (const s of statements) {
      out.push(s);
      const body = TS.isExpressionStatement(s) ? iifeBody(s.expression) : null;
      if (body) add(body.statements);
    }
  };
  add(source.statements);
  return out;
}

/** Whether a write to a const counts: any member write, and a method of a collection that isn't a read. */
const counts = (c: { collection: boolean }, method: string | null) => method === null || (c.collection && !READS.has(method));

/** What one module keeps at its top level, before writes are read. */
export function readModule(file: string, source: ts.SourceFile, exists?: (f: string) => boolean): ModuleRead {
  const rel = path.relative(ROOT, file);
  const read: ModuleRead = { file, source, consts: new Map(), imports: new Map(), instances: [], classes: new Map(), iifes: new Set(), findings: [] };
  const globals = new Set(["globalThis"]);
  for (const s of source.statements) {
    if (TS.isImportDeclaration(s) && TS.isStringLiteral(s.moduleSpecifier) && s.importClause && !s.importClause.isTypeOnly) {
      const target = resolveSpecifier(file, s.moduleSpecifier.text, exists);
      if (!target) continue;
      const clause = s.importClause;
      if (clause.name) read.imports.set(clause.name.text, { file: target, name: "default" });
      const b = clause.namedBindings;
      if (b && TS.isNamespaceImport(b)) read.imports.set(b.name.text, { file: target, name: "*" });
      if (b && TS.isNamedImports(b)) for (const el of b.elements) if (!el.isTypeOnly) read.imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
    }
    if (TS.isClassDeclaration(s) && s.name) read.classes.set(s.name.text, s);
  }
  for (const s of topStatements(source, read.iifes)) {
    if (!TS.isVariableStatement(s) || s.modifiers?.some((m) => m.kind === TS.SyntaxKind.DeclareKeyword)) continue;
    const isConst = (s.declarationList.flags & TS.NodeFlags.Const) !== 0;
    for (const d of s.declarationList.declarations) {
      if (!isConst) {
        for (const id of bindingNames(d.name)) read.findings.push({ file: rel, line: lineOf(source, id), name: id.text, what: "a module-level let" });
        continue;
      }
      if (!TS.isIdentifier(d.name) || !d.initializer) continue;
      const name = d.name.text;
      // Made from globalThis, or from a const that was: it sits on globalThis.
      if (mentions(d.initializer, globals)) {
        globals.add(name);
        continue;
      }
      const init = unwrap(d.initializer);
      if (TS.isNewExpression(init)) {
        const callee = unwrap(init.expression);
        const className = TS.isIdentifier(callee) ? callee.text : TS.isPropertyAccessExpression(callee) && TS.isIdentifier(callee.expression) ? callee.expression.text : null;
        if (className && COLLECTIONS.has(className)) read.consts.set(name, { collection: true, node: d.name });
        else if (className && BUILT_INS.has(className)) read.consts.set(name, { collection: false, node: d.name });
        else {
          read.consts.set(name, { collection: false, node: d.name });
          read.instances.push({ name, className: className ?? "?", node: d.name });
        }
        continue;
      }
      read.consts.set(name, { collection: isCollection(d.type, d.initializer), node: d.name });
    }
  }
  return read;
}

/** Each write a module makes to a top-level const, its own or one it imports: as [file, name] pairs. */
export function writesOf(read: ModuleRead): { file: string; name: string; method: string | null; node: ts.Node }[] {
  const out: { file: string; name: string; method: string | null; node: ts.Node }[] = [];
  // The functions around the node being read, each one's own names worked out only once a write needs them.
  const enclosing: ts.FunctionLikeDeclaration[] = [];
  const names = new Map<ts.Node, Set<string>>();
  const shadowed = (name: string) =>
    enclosing.some((fn) => {
      let own = names.get(fn);
      if (!own) names.set(fn, (own = localNames(fn)));
      return own.has(name);
    });
  const consider = (w: Write, at: ts.Node) => {
    const r = rootOf(w.target);
    if (!r || !(read.consts.has(r.root.text) || read.imports.has(r.root.text)) || shadowed(r.root.text)) return;
    const direct = unwrap(w.target) === r.root;
    // A method counts only called on the binding itself, and only where the binding is a collection (`counts` below).
    if (w.method !== null && !direct && !(read.imports.get(r.root.text)?.name === "*")) return;
    if (read.consts.has(r.root.text)) {
      out.push({ file: read.file, name: r.root.text, method: w.method, node: at });
      return;
    }
    const imported = read.imports.get(r.root.text)!;
    if (imported.name !== "*") {
      out.push({ file: imported.file, name: imported.name, method: w.method, node: at });
      return;
    }
    // m.name.set(…) or m.name.x = …: the binding is the namespace's first property.
    const target = unwrap(w.target);
    if (w.method !== null) {
      if (TS.isPropertyAccessExpression(target) && unwrap(target.expression) === r.root) out.push({ file: imported.file, name: target.name.text, method: w.method, node: at });
    } else if (!direct && r.first) out.push({ file: imported.file, name: r.first, method: null, node: at });
  };
  const visit = (n: ts.Node) => {
    const fn = isFunctionLike(n) && !read.iifes.has(n);
    if (fn) enclosing.push(n);
    writesIn(n, consider);
    TS.forEachChild(n, visit);
    if (fn) enclosing.pop();
  };
  visit(read.source);
  return out;
}

/** The fields a class's methods write outside its constructor, static ones included, by name. */
export function writtenFields(cls: ts.ClassDeclaration): Map<string, ts.Node> {
  const declared = new Map<string, { node: ts.Node; collection: boolean }>();
  for (const m of cls.members) {
    if (TS.isPropertyDeclaration(m) && (TS.isIdentifier(m.name) || TS.isPrivateIdentifier(m.name))) {
      declared.set(m.name.text, { node: m.name, collection: isCollection(m.type, m.initializer) });
    }
  }
  const out = new Map<string, ts.Node>();
  const className = cls.name?.text;
  const field = (target: ts.Expression): string | null => {
    const t = unwrap(target);
    if (!TS.isPropertyAccessExpression(t)) return null;
    const owner = unwrap(t.expression);
    if (owner.kind === TS.SyntaxKind.ThisKeyword || (TS.isIdentifier(owner) && owner.text === className)) return t.name.text;
    return null;
  };
  const visitMember = (n: ts.Node) => {
    writesIn(n, (w) => {
      // this.f = …, this.f.x = …, this.f.set(…) for a collection f.
      let name: string | null = null;
      if (w.method === null) {
        const t = unwrap(w.target);
        name = t.kind === TS.SyntaxKind.ThisKeyword || (TS.isIdentifier(t) && t.text === className) ? null : field(w.target) ?? rootField(w.target);
      } else {
        const f = field(w.target);
        if (f && declared.get(f)?.collection && !READS.has(w.method)) name = f;
      }
      if (name) out.set(name, declared.get(name)?.node ?? cls);
    });
    // this.f = … is an assignment whose left is a property of `this` itself.
    if (TS.isBinaryExpression(n) && ASSIGNMENTS.has(n.operatorToken.kind)) {
      const f = field(n.left);
      if (f) out.set(f, declared.get(f)?.node ?? cls);
    }
    if ((TS.isPrefixUnaryExpression(n) || TS.isPostfixUnaryExpression(n)) && (n.operator === TS.SyntaxKind.PlusPlusToken || n.operator === TS.SyntaxKind.MinusMinusToken)) {
      const f = field(n.operand);
      if (f) out.set(f, declared.get(f)?.node ?? cls);
    }
    TS.forEachChild(n, visitMember);
  };
  const rootField = (target: ts.Expression): string | null => {
    let cur = unwrap(target);
    while (TS.isPropertyAccessExpression(cur) || TS.isElementAccessExpression(cur)) {
      const f = field(cur);
      if (f) return f;
      cur = unwrap(cur.expression);
    }
    return null;
  };
  for (const m of cls.members) {
    if (TS.isConstructorDeclaration(m)) continue;
    // A field's own initialiser runs as the constructor does; an arrow function in one runs later.
    if (TS.isPropertyDeclaration(m)) {
      if (m.initializer && (TS.isArrowFunction(m.initializer) || TS.isFunctionExpression(m.initializer))) visitMember(m.initializer);
      continue;
    }
    visitMember(m);
  }
  return out;
}

/** The type a cast names, as its members' names, or null where it can't be read. */
function castKeys(type: ts.TypeNode, aliases: Map<string, ts.TypeNode | ts.InterfaceDeclaration>, strings: Map<string, string> = new Map()): string[] | null {
  if (TS.isParenthesizedTypeNode(type)) return castKeys(type.type, aliases, strings);
  if (TS.isTypeLiteralNode(type) || TS.isInterfaceDeclaration(type)) {
    const names: string[] = [];
    for (const m of type.members) {
      if (TS.isIndexSignatureDeclaration(m)) return null;
      if (m.name && (TS.isIdentifier(m.name) || TS.isStringLiteral(m.name))) names.push(m.name.text);
      else if (m.name && TS.isComputedPropertyName(m.name) && TS.isIdentifier(m.name.expression) && strings.has(m.name.expression.text)) names.push(strings.get(m.name.expression.text)!);
      else return null;
    }
    return names;
  }
  if (TS.isIntersectionTypeNode(type)) {
    const names: string[] = [];
    for (const t of type.types) {
      if (TS.isTypeQueryNode(t)) continue; // typeof globalThis
      const part = castKeys(t, aliases, strings);
      if (!part) return null;
      names.push(...part);
    }
    return names;
  }
  if (TS.isTypeQueryNode(type)) return [];
  if (TS.isTypeReferenceNode(type) && TS.isIdentifier(type.typeName)) {
    const alias = aliases.get(type.typeName.text);
    if (alias) return castKeys(alias as ts.TypeNode, aliases, strings);
    if (type.typeName.text === "Record" || type.typeName.text === "Partial") return null;
  }
  // any, unknown, a type from elsewhere: read its members from what the module touches.
  if (type.kind === TS.SyntaxKind.AnyKeyword || type.kind === TS.SyntaxKind.UnknownKeyword) return [];
  return null;
}

/** Each key a module puts on globalThis, with where; `globalThis[?]` for one it can't name. */
export function globalKeys(source: ts.SourceFile): { key: string; node: ts.Node }[] {
  const out: { key: string; node: ts.Node }[] = [];
  const aliases = new Map<string, ts.TypeNode | ts.InterfaceDeclaration>();
  const strings = new Map<string, string>();
  for (const s of source.statements) {
    if (TS.isTypeAliasDeclaration(s)) aliases.set(s.name.text, s.type);
    if (TS.isInterfaceDeclaration(s)) aliases.set(s.name.text, s);
    if (TS.isVariableStatement(s) && s.declarationList.flags & TS.NodeFlags.Const) {
      for (const d of s.declarationList.declarations) {
        if (!TS.isIdentifier(d.name) || !d.initializer) continue;
        const init = unwrap(d.initializer);
        if (TS.isStringLiteralLike(init)) strings.set(d.name.text, init.text);
        if (TS.isCallExpression(init) && init.expression.getText(source) === "Symbol.for" && init.arguments[0] && TS.isStringLiteralLike(init.arguments[0])) strings.set(d.name.text, `Symbol.for(${init.arguments[0].text})`);
      }
    }
  }
  /** Consts bound to globalThis itself, cast to nothing readable: what they touch are keys. */
  const bare = new Set<string>();
  const keyOfElement = (arg: ts.Expression): string | null => {
    const a = unwrap(arg);
    if (TS.isStringLiteralLike(a)) return a.text;
    if (TS.isIdentifier(a)) return strings.get(a.text) ?? null;
    return null;
  };
  /** The cast nearest globalThis in an expression, if any. */
  const castOf = (e: ts.Expression): ts.AsExpression | ts.TypeAssertion | ts.SatisfiesExpression | null => {
    let cur = e;
    for (;;) {
      if (TS.isAsExpression(cur) || TS.isTypeAssertionExpression(cur) || TS.isSatisfiesExpression(cur)) return cur;
      if (TS.isParenthesizedExpression(cur) || TS.isNonNullExpression(cur)) cur = cur.expression;
      else return null;
    }
  };
  const castNames = (e: ts.Expression): string[] | null => {
    const cast = castOf(e);
    return cast ? castKeys(cast.type, aliases, strings) : [];
  };
  /** What an assignment, `++`, `--` or `delete` writes, marked as its parent is read, before the child. */
  const written = new Set<ts.Node>();
  const visit = (n: ts.Node) => {
    if (TS.isBinaryExpression(n) && ASSIGNMENTS.has(n.operatorToken.kind)) written.add(unwrap(n.left));
    else if ((TS.isPrefixUnaryExpression(n) || TS.isPostfixUnaryExpression(n)) && (n.operator === TS.SyntaxKind.PlusPlusToken || n.operator === TS.SyntaxKind.MinusMinusToken)) written.add(unwrap(n.operand));
    else if (TS.isDeleteExpression(n)) written.add(unwrap(n.expression));
    if (TS.isModuleDeclaration(n) && n.name.getText(source) === "global" && n.body && TS.isModuleBlock(n.body)) {
      for (const s of n.body.statements) {
        if (TS.isVariableStatement(s)) for (const d of s.declarationList.declarations) for (const id of bindingNames(d.name)) out.push({ key: id.text, node: id });
      }
      return;
    }
    if (TS.isPropertyAccessExpression(n) || TS.isElementAccessExpression(n)) {
      const owner = n.expression;
      const ownerIsBare = TS.isIdentifier(unwrap(owner)) && bare.has((unwrap(owner) as ts.Identifier).text);
      if (isGlobalThis(owner) || ownerIsBare) {
        const named = ownerIsBare ? [] : castNames(owner);
        if (TS.isElementAccessExpression(n)) {
          out.push({ key: keyOfElement(n.argumentExpression) ?? "globalThis[?]", node: n });
          visit(n.argumentExpression);
        } else if (named && named.length) {
          for (const key of named) out.push({ key, node: n });
        } else if (n.name.text.startsWith("__") || written.has(n) || named === null) {
          // A built-in read is no key; one written is (2.15's process-wide hook), and so is any `__` name.
          out.push({ key: n.name.text, node: n });
        }
        return;
      }
    }
    if (TS.isVariableDeclaration(n) && TS.isIdentifier(n.name) && n.initializer && isGlobalThis(n.initializer)) {
      const named = n.type ? castKeys(n.type, aliases, strings) : castNames(n.initializer);
      if (named === null) out.push({ key: "globalThis[?]", node: n });
      else if (named.length === 0) bare.add(n.name.text);
      else for (const key of named) out.push({ key, node: n });
      return;
    }
    if ((TS.isAsExpression(n) || TS.isTypeAssertionExpression(n) || TS.isSatisfiesExpression(n)) && isGlobalThis(n.expression)) {
      // Cast and handed on whole: the outermost cast names the type, `globalThis as unknown as {…}`.
      const keys = castKeys(n.type, aliases, strings);
      if (keys === null) out.push({ key: "globalThis[?]", node: n });
      else for (const key of keys) out.push({ key, node: n });
      return;
    }
    TS.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

/**
 * The modules a test file loads twice: in one function, an import of a module,
 * `vi.resetModules()`, and another import of it; or a static import of it and,
 * after `vi.resetModules()` in a function, a dynamic one.
 */
export function twoCopies(file: string, source: ts.SourceFile, resolve: (from: string, spec: string) => string | null = resolveSpecifier): Set<string> {
  const out = new Set<string>();
  const statics = new Set<string>();
  for (const s of source.statements) {
    if (TS.isImportDeclaration(s) && TS.isStringLiteral(s.moduleSpecifier) && !s.importClause?.isTypeOnly) {
      const target = resolve(file, s.moduleSpecifier.text);
      if (target) statics.add(target);
    }
  }
  const isReset = (n: ts.Node) =>
    TS.isCallExpression(n) && TS.isPropertyAccessExpression(n.expression) && n.expression.name.text === "resetModules" && TS.isIdentifier(n.expression.expression) && n.expression.expression.text === "vi";
  const importOf = (n: ts.Node): string | null =>
    TS.isCallExpression(n) && n.expression.kind === TS.SyntaxKind.ImportKeyword && n.arguments[0] && TS.isStringLiteralLike(n.arguments[0]) ? resolve(file, n.arguments[0].text) : null;
  const isLoop = (n: ts.Node) => TS.isForStatement(n) || TS.isForOfStatement(n) || TS.isForInStatement(n) || TS.isWhileStatement(n) || TS.isDoStatement(n);
  const readFunction = (body: ts.Node) => {
    let resets = 0;
    const seen = new Map<string, Set<number>>(); // module → the reset counts it was imported at
    const walk = (n: ts.Node, loopResets: number | null) => {
      if (isFunctionLike(n)) return;
      if (isReset(n)) resets++;
      const target = importOf(n);
      if (target) {
        const at = seen.get(target) ?? new Set<number>();
        at.add(resets);
        seen.set(target, at);
        // Inside a loop that resets before it: each turn is another copy.
        if (loopResets !== null && resets > loopResets) at.add(-1);
        if (resets > 0 && statics.has(target)) out.add(target);
      }
      const nextLoop = isLoop(n) ? resets : loopResets;
      TS.forEachChild(n, (c) => walk(c, nextLoop));
    };
    TS.forEachChild(body, (c) => walk(c, null));
    for (const [target, at] of seen) if (at.size > 1) out.add(target);
  };
  const visit = (n: ts.Node) => {
    if (isFunctionLike(n) && n.body) readFunction(n.body);
    TS.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

/** Every finding in the tree: module-level state, singleton fields, unread instances, and keys no test loads twice. */
export function findings(files: string[], tests: string[]): Finding[] {
  const reads = new Map<string, ModuleRead>();
  const listed = new Set(files);
  const exists = (f: string) => listed.has(f);
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    if (!heldPath(rel)) continue;
    const source = parseModule(file);
    if (held(rel, source.text)) reads.set(file, readModule(file, source, exists));
  }
  const written = new Map<string, ts.Node>(); // "file name" → a write
  for (const read of reads.values()) {
    for (const w of writesOf(read)) {
      const c = reads.get(w.file)?.consts.get(w.name);
      if (c && counts(c, w.method)) written.set(`${w.file} ${w.name}`, w.node);
    }
  }
  const loadedTwice = new Set<string>();
  for (const test of tests) {
    if (!readFileSync(test, "utf8").includes("resetModules")) continue;
    for (const m of twoCopies(test, parseModule(test), (from, spec) => resolveSpecifier(from, spec, exists))) loadedTwice.add(m);
  }
  const out: Finding[] = [];
  const fieldsSeen = new Set<string>();
  for (const read of reads.values()) {
    const rel = path.relative(ROOT, read.file);
    out.push(...read.findings);
    for (const [name, c] of read.consts) {
      if (written.has(`${read.file} ${name}`)) out.push({ file: rel, line: lineOf(read.source, c.node), name, what: "a module-level const its module, or one importing it, writes" });
    }
    for (const inst of read.instances) {
      let cls = read.classes.get(inst.className);
      let clsFile = read.file;
      const imported = read.imports.get(inst.className);
      if (!cls && imported && imported.name !== "*" && reads.has(imported.file)) {
        cls = reads.get(imported.file)!.classes.get(imported.name);
        clsFile = imported.file;
      }
      if (!cls) {
        out.push({ file: rel, line: lineOf(read.source, inst.node), name: inst.name, what: `a module-level instance of ${inst.className}, a class this guard can't read` });
        continue;
      }
      const clsRead = reads.get(clsFile)!;
      for (const [field, node] of writtenFields(cls)) {
        const key = `${clsFile} ${cls.name!.text}.${field}`;
        if (fieldsSeen.has(key)) continue;
        fieldsSeen.add(key);
        out.push({ file: path.relative(ROOT, clsFile), line: lineOf(clsRead.source, node), name: `${cls.name!.text}.${field}`, what: `a field its methods write, on the module-level ${inst.name}` });
      }
    }
    const keysSeen = new Set<string>();
    for (const { key, node } of globalKeys(read.source)) {
      if (keysSeen.has(key) || (key !== "globalThis[?]" && loadedTwice.has(read.file))) continue;
      keysSeen.add(key);
      out.push({
        file: rel,
        line: lineOf(read.source, node),
        name: key,
        what: key === "globalThis[?]" ? "a globalThis key this guard can't name" : "a globalThis key no test loads its module twice for",
      });
    }
  }
  return out.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}

/** What the baseline lacks, and what it holds that matches nothing. */
export function baselineFaults(found: Finding[], baseline: Record<string, string>): string[] {
  const faults: string[] = [];
  const keys = new Set<string>();
  for (const f of found) {
    const key = `${f.file} ${f.name}`;
    keys.add(key);
    if (!baseline[key]?.trim()) faults.push(`${f.file}:${f.line} ${f.name}: ${f.what}`);
  }
  for (const key of Object.keys(baseline)) if (!keys.has(key)) faults.push(`${key} is in module-state.baseline.json, but the guard no longer finds it: take it out`);
  return faults;
}

const fixture = (text: string, file = path.join(SRC, "lib/fixture-module.ts")) => ({ file, source: TS.createSourceFile(file, text, TS.ScriptTarget.Latest, false, TS.ScriptKind.TS) });
const fixtureFindings = (text: string) => {
  const { file, source } = fixture(text);
  const read = readModule(file, source);
  const out = [...read.findings];
  const written = new Set(writesOf(read).filter((w) => w.file === file && counts(read.consts.get(w.name)!, w.method)).map((w) => w.name));
  for (const [name] of read.consts) if (written.has(name)) out.push({ file: "", line: 0, name, what: "written" });
  for (const inst of read.instances) {
    const cls = read.classes.get(inst.className);
    if (!cls) out.push({ file: "", line: 0, name: inst.name, what: "unread" });
    else for (const [field] of writtenFields(cls)) out.push({ file: "", line: 0, name: `${inst.className}.${field}`, what: "field" });
  }
  for (const { key } of globalKeys(source)) out.push({ file: "", line: 0, name: key, what: "key" });
  return out.map((f) => `${f.what === "a module-level let" ? "let" : f.what} ${f.name}`);
};

describe("module-level state in server code (rule 2.15)", () => {
  const files = sourceFiles(SRC);
  const tests = files.filter((f) => /\.test\.(ts|tsx|mts)$/.test(f));
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, string>;

  // The tree is parsed here, outside every case, so no case pays for it under
  // the 15 s testTimeout (AFK-15324). The limit is tree-guards.test.ts's: on
  // 2 CPUs beside a cold typecheck, route-budgets.test.ts and 8 busy loops
  // the parse took about 21 s, near the 30 s hookTimeout, and it grows with
  // the tree.
  let found: Finding[];
  beforeAll(() => {
    found = findings(files, tests);
  }, 120_000);

  it("is on globalThis with a two-copies test, or listed with why each bundle's copy is harmless", () => {
    expect(baselineFaults(found, baseline), HOW).toEqual([]);
  });

  it("keeps the list sorted, one entry a line, so a change to it is a one-line diff", () => {
    const keys = Object.keys(baseline);
    expect(keys).toEqual([...keys].sort());
    expect(readFileSync(BASELINE, "utf8")).toBe(`${JSON.stringify(baseline, null, 2)}\n`);
  });

  it("refuses the pace's spend memo as AFK-1946 kept it, and passes it as AFK-2978 moved it", () => {
    // pace-read.ts at 5260f49d, cut to its memo.
    const before = `
      let spendMemo: { at: number; spend: Map<string, number> } | null = null;
      export function invalidatePaceSpend() { spendMemo = null; }
      export async function readPaces(now: number) {
        if (!spendMemo || now - spendMemo.at > 30_000) spendMemo = { at: now, spend: new Map() };
        return spendMemo.spend;
      }`;
    // And at 0966dd2.
    const after = `
      type Kept = { memo: { at: number; spend: Map<string, number> } | null };
      const kept = ((globalThis as unknown as { __afkPaceSpend?: Kept }).__afkPaceSpend ??= { memo: null });
      export function invalidatePaceSpend() { kept.memo = null; }
      export async function readPaces(now: number) {
        if (!kept.memo || now - kept.memo.at > 30_000) kept.memo = { at: now, spend: new Map() };
        return kept.memo.spend;
      }`;
    expect(fixtureFindings(before)).toEqual(["let spendMemo"]);
    // On globalThis it is a key, which a two-copies test (pace-read.global.test.ts) credits.
    expect(fixtureFindings(after)).toEqual(["key __afkPaceSpend"]);
  });

  it("tells a written collection from a table nothing writes", () => {
    const text = `
      const TABLE = new Map([["a", 1]]);
      const LIST = ["x", "y"];
      const seen = new Set<string>();
      const queue: string[] = [];
      const memo = { at: 0 };
      const counts = new Map<string, number>();
      const hooks = new Map<string, () => void>();
      export const look = (k: string) => TABLE.get(k) ?? LIST.includes(k);
      export function note(k: string) { seen.add(k); queue.push(k); memo.at = Date.now(); counts.set(k, (counts.get(k) ?? 0) + 1); }
      export function fire() { hooks.forEach((f) => f()); }
      export function shadowed(seen: Set<string>) { const TABLE = new Map(); TABLE.set("a", 1); seen.add("x"); }
      export function obj() { const LIST: string[] = []; LIST.push("z"); }
      export function cleared() { Object.assign(memo, { at: 1 }); }
      const handlers = new Map<string, number>();
      export function unknownMethod() { handlers.upsert("a", 1); }`;
    expect(fixtureFindings(text).sort()).toEqual(["written counts", "written handlers", "written memo", "written queue", "written seen"]);
  });

  it("counts a top-level IIFE's own state, a var, and a destructured let", () => {
    const text = `
      var hits = 0;
      let { a, b } = { a: 1, b: 2 };
      (() => { let inner = 0; const bag = new Set(); bag.add(1); })();`;
    expect(fixtureFindings(text).sort()).toEqual(["let a", "let b", "let hits", "let inner", "written bag"]);
  });

  it("reads a singleton's fields, and refuses an instance of a class it can't read", () => {
    const text = `
      import { AsyncLocalStorage } from "node:async_hooks";
      class Wakes {
        private refused = new Set<string>();
        private count = 0;
        private readonly fixed: string[];
        static made = 0;
        constructor() { this.fixed = []; Wakes.made++; }
        refuse(k: string) { this.refused.add(k); this.count++; }
        look() { return this.fixed.includes("a"); }
        bump = () => { Wakes.made += 1; };
      }
      export const wakes = new Wakes();
      export const store = new AsyncLocalStorage();
      export const pattern = new RegExp("a");`;
    expect(fixtureFindings(text).sort()).toEqual(["field Wakes.count", "field Wakes.made", "field Wakes.refused", "unread store"]);
  });

  it("names a module's writes to another module's const through its import", () => {
    const { file, source } = fixture(`
      import { watched } from "./held-answers";
      import * as held from "./held-answers";
      export function forget(k: object) { watched.delete(k); held.other.set(k, 1); }`);
    const read = readModule(file, source);
    read.imports.set("watched", { file: "/x/held-answers.ts", name: "watched" });
    read.imports.set("held", { file: "/x/held-answers.ts", name: "*" });
    expect(writesOf(read).map((w) => `${w.file} ${w.name} ${w.method}`)).toEqual(["/x/held-answers.ts watched delete", "/x/held-answers.ts other set"]);
  });

  it("names every form of key a module puts on globalThis", () => {
    const text = `
      declare global { var __afkDeclared: number | undefined; }
      type G = { __afkAliased?: number };
      const KEY = Symbol.for("afk.kiro");
      const NAME = "__afkNamed";
      const g = globalThis as unknown as { __afkCast?: number; __afkTwo?: string };
      const h = globalThis as unknown as G;
      const t = globalThis as typeof globalThis & { __afkJoined?: number };
      (globalThis as any).__afkAny = 1;
      (globalThis as Record<symbol, unknown>)[KEY] = 2;
      (globalThis as Record<string, unknown>)[NAME] = 3;
      globalThis.fetch = (() => null) as never;
      const read = globalThis.setTimeout;
      const bare = globalThis as any;
      bare.__afkBare = 1;
      (globalThis as unknown as Elsewhere).x = 1;
      (globalThis as any)[String(Math.random())] = 4;
      const CHECKS = Symbol.for("afk.checks");
      type Global = typeof globalThis & { [CHECKS]?: Map<string, number> };
      export const checks = () => ((globalThis as Global)[CHECKS] ??= new Map());`;
    expect([...new Set(fixtureFindings(text))].sort()).toEqual(
      [
        "key Symbol.for(afk.checks)", "key Symbol.for(afk.kiro)", "key __afkAliased", "key __afkAny", "key __afkBare", "key __afkCast", "key __afkDeclared",
        "key __afkJoined", "key __afkNamed", "key __afkTwo", "key fetch", "key x", "key globalThis[?]",
      ].sort(),
    );
  });

  it("credits a key only to a module a test loads twice, never to one it only names", () => {
    const resolve = (_from: string, spec: string) => `/m/${spec.replace("./", "")}.ts`;
    const test = (text: string) => twoCopies("/m/x.test.ts", TS.createSourceFile("/m/x.test.ts", text, TS.ScriptTarget.Latest, false, TS.ScriptKind.TS), resolve);
    expect(
      test(`
        import { vi } from "vitest";
        async function twoCopies() {
          vi.resetModules();
          const sweep = await import("./pace-read");
          vi.resetModules();
          const route = await import("./pace-read");
          return { sweep, route };
        }`),
    ).toEqual(new Set(["/m/pace-read.ts"]));
    // Named, reset for isolation, loaded once: no credit.
    expect(
      test(`
        import { vi, beforeEach } from "vitest";
        beforeEach(() => { delete (globalThis as { __afkInbox?: unknown }).__afkInbox; vi.resetModules(); });
        it("x", async () => { const inbox = await import("./inbox"); });`),
    ).toEqual(new Set());
    // A static import, then a second copy after a reset.
    expect(
      test(`
        import { vi } from "vitest";
        import { read } from "./git-of-record";
        it("x", async () => { vi.resetModules(); const other = await import("./git-of-record"); });`),
    ).toEqual(new Set(["/m/git-of-record.ts"]));
    // Each turn of a loop that resets first.
    expect(test(`import { vi } from "vitest"; async function copies() { const out = []; for (let i = 0; i < 2; i++) { vi.resetModules(); out.push(await import("./room-line")); } return out; }`)).toEqual(
      new Set(["/m/room-line.ts"]),
    );
  });

  it("fails a new key with no two-copies test, and passes it once one loads its module twice", () => {
    const mod = path.join(SRC, "lib/new-memo.ts");
    const { source } = fixture(`const kept = ((globalThis as unknown as { __afkNewMemo?: { n: number } }).__afkNewMemo ??= { n: 0 }); export const bump = () => kept.n++;`, mod);
      const keys = globalKeys(source).map((k) => k.key);
    expect(keys).toEqual(["__afkNewMemo"]);
    const resolve = (from: string, spec: string) => path.resolve(path.dirname(from), `${spec}.ts`);
    const testFile = path.join(SRC, "lib/new-memo.global.test.ts");
    const credited = (text: string) => twoCopies(testFile, TS.createSourceFile(testFile, text, TS.ScriptTarget.Latest, false, TS.ScriptKind.TS), resolve).has(mod);
    const found = (loaded: boolean): Finding[] => (loaded ? [] : [{ file: "src/lib/new-memo.ts", line: 1, name: "__afkNewMemo", what: "a globalThis key no test loads its module twice for" }]);
    expect(baselineFaults(found(credited(`it("names __afkNewMemo", () => { vi.resetModules(); });`)), {})).toEqual([
      "src/lib/new-memo.ts:1 __afkNewMemo: a globalThis key no test loads its module twice for",
    ]);
    expect(baselineFaults(found(credited(`async function two() { vi.resetModules(); const a = await import("./new-memo"); vi.resetModules(); const b = await import("./new-memo"); }`)), {})).toEqual([]);
  });

  it("fails a listed entry the guard no longer finds", () => {
    expect(baselineFaults([], { "src/lib/gone.ts memo": "a cache" })).toEqual(["src/lib/gone.ts memo is in module-state.baseline.json, but the guard no longer finds it: take it out"]);
  });
});
