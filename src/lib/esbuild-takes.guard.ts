import ts from "typescript";

// A plain copy of the compiler's exports, as module-state.test.ts reads them: through the module runner's import, each `ts.isX` a walk calls costs about four times as much.
const TS: typeof ts = { ...ts };

/**
 * What a bundle takes from esbuild, read from its syntax (AFK-14875), for
 * `esbuild-calls.guard.ts`'s read of the installed tsx's dist: named imports
 * and re-exports, a destructured `require()` or `import()`, and each member
 * read off a namespace bound to esbuild, minified or not. Anything else is
 * unread: `export *` from it, a namespace passed on whole, a computed member,
 * a load whose value goes somewhere the reading can't follow. A name the
 * namespace shares with another binding in the file reads as that
 * namespace's, so a minifier's reuse of a short name can only fail the
 * guard, never pass it.
 */

export const isEsbuild = (n: ts.Node | undefined): n is ts.StringLiteralLike => n !== undefined && TS.isStringLiteralLike(n) && /^esbuild($|\/)/.test(n.text);
const isLoader = (e: ts.Expression) => e.kind === TS.SyntaxKind.ImportKeyword || (TS.isIdentifier(e) && e.text === "require");
/** A `require()` or `import()` of esbuild. */
export const isLoad = (n: ts.Node): n is ts.CallExpression => TS.isCallExpression(n) && isLoader(n.expression) && isEsbuild(n.arguments[0]);
/** The module an `import x = require()` loads, where it names one. */
export const requiredBy = (n: ts.ImportEqualsDeclaration) => (TS.isExternalModuleReference(n.moduleReference) ? n.moduleReference.expression : undefined);
/** A name as a key's text: an identifier's or a string's. */
const keyText = (k: ts.Node) => (TS.isIdentifier(k) || TS.isStringLiteralLike(k) ? k.text : undefined);
/** A computed key's text, where it is a string. */
const literalText = (k: ts.Expression) => (TS.isStringLiteralLike(k) ? k.text : undefined);
const isAccess = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression => TS.isPropertyAccessExpression(n) || TS.isElementAccessExpression(n);
const isComma = (n: ts.Node): n is ts.BinaryExpression => TS.isBinaryExpression(n) && n.operatorToken.kind === TS.SyntaxKind.CommaToken;
const isAssignment = (n: ts.Node): n is ts.BinaryExpression => TS.isBinaryExpression(n) && n.operatorToken.kind === TS.SyntaxKind.EqualsToken;

/** A node whose value is its child's own: an `await`, parentheses, or a comma whose right operand it is. */
const passesOn = (at: ts.Node) => TS.isAwaitExpression(at.parent) || TS.isParenthesizedExpression(at.parent) || (isComma(at.parent) && at.parent.right === at);
/** A value nothing takes: a statement's, or a comma's left operand. */
const isDropped = (at: ts.Node) => TS.isExpressionStatement(at.parent) || (isComma(at.parent) && at.parent.left === at);

/** The parents whose child identifier is a name they bind, never a read of a binding. */
const BINDS = new Set([TS.SyntaxKind.ImportClause, TS.SyntaxKind.NamespaceImport, TS.SyntaxKind.ImportSpecifier, TS.SyntaxKind.ImportEqualsDeclaration, TS.SyntaxKind.LabeledStatement, TS.SyntaxKind.BreakStatement, TS.SyntaxKind.ContinueStatement]);
/** The parents whose `name` is a name they declare, or a property's name. */
const NAMES = new Set([
  TS.SyntaxKind.PropertyAccessExpression, TS.SyntaxKind.PropertyAssignment, TS.SyntaxKind.MethodDeclaration, TS.SyntaxKind.PropertyDeclaration, TS.SyntaxKind.GetAccessor, TS.SyntaxKind.SetAccessor,
  TS.SyntaxKind.VariableDeclaration, TS.SyntaxKind.Parameter, TS.SyntaxKind.BindingElement, TS.SyntaxKind.FunctionDeclaration, TS.SyntaxKind.FunctionExpression, TS.SyntaxKind.ClassDeclaration, TS.SyntaxKind.ClassExpression,
]);
const isNamed = (id: ts.Identifier) => NAMES.has(id.parent.kind) && (id.parent as { name?: ts.Node }).name === id;
const isKey = (id: ts.Identifier) => TS.isBindingElement(id.parent) && id.parent.propertyName === id;

/** Whether an identifier is a name being declared or assigned, or a property's name, rather than a read of a binding. */
const isNameOnly = (id: ts.Identifier) => BINDS.has(id.parent.kind) || isNamed(id) || isKey(id) || (isAssignment(id.parent) && id.parent.left === id);

/** What a file takes from esbuild: each member by name, and each use it can't read as one, in words. */
export type Takes = { members: string[]; unread: string[] };

class Reading {
  readonly members = new Set<string>();
  readonly unread: string[] = [];
  readonly whole = new Set<string>();
  constructor(private readonly source: ts.SourceFile) {}

  say(n: ts.Node, what: string): void {
    this.unread.push(`${what}: ${n.getText(this.source).slice(0, 80)}`);
  }

  bind(name: ts.BindingName): void {
    if (TS.isIdentifier(name)) this.whole.add(name.text);
    else for (const e of name.elements) if (!TS.isOmittedExpression(e)) this.element(e);
  }

  element(e: ts.BindingElement): void {
    const key = e.dotDotDotToken ? undefined : keyText(e.propertyName ?? e.name);
    if (key === undefined) this.say(e, "a binding it can't name");
    else this.members.add(key);
  }

  member(n: ts.PropertyAccessExpression | ts.ElementAccessExpression): void {
    const key = TS.isPropertyAccessExpression(n) ? keyText(n.name) : literalText(n.argumentExpression);
    // A `.then` on a load is a promise's, whose callback the reading doesn't follow.
    if (key === undefined || key === "then") this.say(n, "a member it can't name");
    else this.members.add(key);
  }

  imported(n: ts.ImportDeclaration): void {
    const clause = isEsbuild(n.moduleSpecifier) ? n.importClause : undefined;
    if (clause === undefined || clause.isTypeOnly) return;
    if (clause.name) this.whole.add(clause.name.text);
    if (clause.namedBindings) this.importedNames(clause.namedBindings);
  }

  importedNames(named: ts.NamedImportBindings): void {
    if (TS.isNamespaceImport(named)) this.whole.add(named.name.text);
    else for (const e of named.elements) if (!e.isTypeOnly) this.members.add((e.propertyName ?? e.name).text);
  }

  reexported(n: ts.ExportDeclaration): void {
    if (!isEsbuild(n.moduleSpecifier) || n.isTypeOnly) return;
    const clause = n.exportClause;
    if (clause && TS.isNamedExports(clause)) for (const e of clause.elements) this.members.add((e.propertyName ?? e.name).text);
    else this.say(n, "esbuild re-exported whole");
  }

  requiredEquals(n: ts.ImportEqualsDeclaration): void {
    if (isEsbuild(requiredBy(n))) this.whole.add(n.name.text);
  }

  loaded(n: ts.CallExpression): void {
    let at: ts.Node = n;
    while (passesOn(at)) at = at.parent;
    const p = at.parent;
    if (isDropped(at)) return;
    if (TS.isVariableDeclaration(p)) this.bind(p.name);
    else if (isAssignment(p) && TS.isIdentifier(p.left)) this.whole.add(p.left.text);
    else if (isAccess(p)) this.member(p);
    else this.say(at, "a load whose value it can't follow");
  }

  /** Whether an identifier reads a namespace bound to esbuild. */
  readsWhole(n: ts.Node): n is ts.Identifier {
    return TS.isIdentifier(n) && this.whole.has(n.text) && !isNameOnly(n);
  }

  used(id: ts.Identifier): void {
    const p = id.parent;
    if (isAccess(p) && p.expression === id) this.member(p);
    else this.say(p, `esbuild's namespace ${id.text} passed on whole`);
  }
}

/** Each place a file binds or loads esbuild, read into `reading`. */
function readLoads(reading: Reading, n: ts.Node): void {
  if (TS.isImportDeclaration(n)) reading.imported(n);
  else if (TS.isExportDeclaration(n)) reading.reexported(n);
  else if (TS.isImportEqualsDeclaration(n)) reading.requiredEquals(n);
  else if (isLoad(n)) reading.loaded(n);
  TS.forEachChild(n, (c) => readLoads(reading, c));
}

/** Each read of a namespace bound to esbuild, read into `reading`. */
function readUses(reading: Reading, n: ts.Node): void {
  if (reading.readsWhole(n)) reading.used(n);
  TS.forEachChild(n, (c) => readUses(reading, c));
}

/** What a file takes from esbuild, read from its syntax. */
export function esbuildTakes(file: string, text: string): Takes {
  const source = TS.createSourceFile(file, text, TS.ScriptTarget.Latest, true);
  const reading = new Reading(source);
  readLoads(reading, source);
  if (reading.whole.size > 0) readUses(reading, source);
  return { members: [...reading.members].sort(), unread: reading.unread };
}
