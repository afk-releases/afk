import ts from "typescript";
import { STATE_HOOKS, isLock } from "./page-writes";

/**
 * What an owner of a page's writes holds, read once for `press-rules.ts`
 * (AFK-11244): its states, the names it draws and locks with, its calls and
 * its names, and how a name stands for the value it is part of.
 */

/** What an owner holds, read once: its states, the names it draws and locks with, its calls and its names. */
export type Facts = {
  owner: ts.Node;
  /** Each state's name, by its setter's. */
  byState: Map<string, string>;
  drawn: Set<string>;
  locked: Set<string>;
  calls: ts.CallExpression[];
  /** Each `await` in the owner. */
  awaits: ts.AwaitExpression[];
  refs: ts.Identifier[];
  /** Each name in the owner standing for a value worked out from other names. */
  from: Map<string, Set<string>>;
};

export function factsOf(owner: ts.Node): Facts {
  const facts: Facts = { owner, byState: new Map(), drawn: new Set(), locked: new Set(), calls: [], awaits: [], refs: [], from: new Map() };
  const visit = (n: ts.Node, drawing: boolean, locking: boolean) => {
    note(n, facts);
    if (ts.isIdentifier(n) && drawing) facts.drawn.add(n.text);
    if (ts.isIdentifier(n) && locking) facts.locked.add(n.text);
    const draws = drawing || isDrawing(n, owner);
    ts.forEachChild(n, (c) => visit(c, draws && !isLock(c), locking || (draws && isLock(c))));
  };
  visit(owner, false, false);
  spread(facts.drawn, facts.from);
  spread(facts.locked, facts.from);
  return facts;
}

/** Where a node starts what an owner draws: its JSX, or what a hook returns. */
const isDrawing = (n: ts.Node, owner: ts.Node) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || (ts.isReturnStatement(n) && n.parent?.parent === owner);

/** Records a node's part in the facts: a call, a name, a state, a value worked out. */
function note(n: ts.Node, facts: Facts) {
  if (ts.isCallExpression(n)) facts.calls.push(n);
  if (ts.isAwaitExpression(n)) facts.awaits.push(n);
  if (ts.isIdentifier(n)) facts.refs.push(n);
  if (!ts.isVariableDeclaration(n) || !n.initializer) return;
  const state = stateOf(n);
  if (state) facts.byState.set(state[1], state[0]);
  if (ts.isIdentifier(n.name)) facts.from.set(n.name.text, namesIn(n.initializer));
}

/** A `useState` or `useReducer` pair, as its state and setter's names. */
function stateOf(n: ts.VariableDeclaration): [string, string] | null {
  if (!STATE_HOOKS.has(hookOf(n.initializer)) || !ts.isArrayBindingPattern(n.name)) return null;
  const [first, second] = n.name.elements.map((e) => (ts.isBindingElement(e) && ts.isIdentifier(e.name) ? e.name.text : null));
  return first && second ? [first, second] : null;
}

/** The hook a value is the call of, by name (`useState`, `React.useState`), or "". */
function hookOf(e: ts.Expression | undefined): string {
  const hook = e && ts.isCallExpression(e) ? e.expression : null;
  if (!hook) return "";
  return ts.isIdentifier(hook) ? hook.text : ts.isPropertyAccessExpression(hook) ? hook.name.text : "";
}

export function namesIn(n: ts.Node): Set<string> {
  const names = new Set<string>();
  const read = (c: ts.Node) => {
    if (ts.isIdentifier(c)) names.add(c.text);
    ts.forEachChild(c, read);
  };
  read(n);
  return names;
}

/** Grows a set of names by every name a value in it is worked out from. */
function spread(names: Set<string>, from: Map<string, Set<string>>) {
  const queue = [...names];
  for (const name of queue) {
    for (const dep of from.get(name) ?? []) {
      if (names.has(dep)) continue;
      names.add(dep);
      queue.push(dep);
    }
  }
}

export const unset = (arg: ts.Expression | undefined) => !arg || [ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(arg.kind) || (ts.isIdentifier(arg) && arg.text === "undefined");


export const isDeclared = (r: ts.Identifier) => ts.isBindingElement(r.parent) || ts.isParameter(r.parent) || (ts.isVariableDeclaration(r.parent) && r.parent.name === r);


/** The expression a name is the value of: through a property, `??`'s left, a conditional's branch or a wrap. */
export function climb(n: ts.Node): ts.Node {
  return carries(n.parent, n) ? climb(n.parent) : n;
}

/** What carries a value on as its own: a property of it, a wrap, `??` on its left, a conditional's branch. */
const CARRIES: ((p: ts.Node, n: ts.Node) => boolean)[] = [
  ts.isPropertyAccessExpression,
  ts.isParenthesizedExpression,
  ts.isNonNullExpression,
  ts.isAsExpression,
  (p, n) => ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && p.left === n,
  (p, n) => ts.isConditionalExpression(p) && p.condition !== n,
];

const carries = (p: ts.Node, n: ts.Node) => CARRIES.some((is) => is(p, n));
