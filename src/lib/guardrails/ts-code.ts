import ts from "typescript";

/**
 * TypeScript read as code for the guards that pin it (AFK-11020): a node as
 * the printer writes it with every comment left out, so a reworded comment,
 * a `/*turbopackIgnore: true*\/` or a reflowed line reads the same, and the
 * small walks those guards make over a function.
 */

const printer = ts.createPrinter({ removeComments: true });

export function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** A node as code: what TypeScript prints of it with every comment left out. */
export function printed(node: ts.Node, source: ts.SourceFile): string {
  return printer.printNode(ts.EmitHint.Unspecified, node, source);
}

export function topFunction(source: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  return source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
}

/** Every node under `root`, nested functions' included. */
export function allNodes(root: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    out.push(n);
    n.forEachChild(visit);
  };
  root.forEachChild(visit);
  return out;
}

/** The nodes under `root` that are its own: a nested function is one, but nothing inside it. */
export function ownNodes(root: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    out.push(n);
    if (!ts.isFunctionLike(n)) n.forEachChild(visit);
  };
  root.forEachChild(visit);
  return out;
}

/** What a node writes, where it is an assignment, `++` or `--`. */
function writtenBy(n: ts.Node): ts.Node | undefined {
  if (ts.isBinaryExpression(n)) return isAssignment(n.operatorToken.kind) ? n.left : undefined;
  if (ts.isPrefixUnaryExpression(n)) return [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator) ? n.operand : undefined;
  return ts.isPostfixUnaryExpression(n) ? n.operand : undefined;
}

function isAssignment(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

/** Every write under `root`: what it writes, as written, and the write as code. */
export function writes(root: ts.Node, source: ts.SourceFile): { target: string; text: string }[] {
  return allNodes(root).flatMap((n) => {
    const target = writtenBy(n);
    return target ? [{ target: target.getText(source), text: printed(n, source) }] : [];
  });
}

function namedImports(s: ts.ImportDeclaration): ts.ImportSpecifier[] {
  const bindings = s.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? [...bindings.elements] : [];
}

/** The local names a module takes, by value and under their own names, from `from`. */
export function importsFrom(source: ts.SourceFile, from: string): string[] {
  return source.statements
    .filter(ts.isImportDeclaration)
    .filter((s) => (s.moduleSpecifier as ts.StringLiteral).text === from)
    .flatMap(namedImports)
    .filter((e) => !e.isTypeOnly && !e.propertyName)
    .map((e) => e.name.text);
}

function importNames(s: ts.ImportDeclaration): string[] {
  const clause = s.importClause;
  const named = clause?.namedBindings;
  const own = clause?.name ? [clause.name.text] : [];
  if (named && ts.isNamespaceImport(named)) own.push(named.name.text);
  return [...own, ...namedImports(s).map((e) => e.name.text)];
}

function statementNames(s: ts.Statement): string[] {
  if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) return s.name ? [s.name.text] : [];
  if (ts.isVariableStatement(s)) return s.declarationList.declarations.map((d) => d.name.getText());
  return ts.isImportDeclaration(s) ? importNames(s) : [];
}

/** Every name a module declares or imports at its top level, once for each time it does. */
export function topLevelNames(source: ts.SourceFile): string[] {
  return source.statements.flatMap(statementNames);
}

/** How often an identifier of that name appears anywhere in the module. */
export function mentions(source: ts.SourceFile, name: string): number {
  return allNodes(source).filter((n) => ts.isIdentifier(n) && n.text === name).length;
}
