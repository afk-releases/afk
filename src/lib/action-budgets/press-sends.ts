import ts from "typescript";
import { aliasesOf, asksOnly, nameOf, scopeOf, type Own, type Site } from "./page-writes";
import type { Facts } from "./press-facts";

/**
 * The calls that send each write an owner sends itself, for `press-rules.ts`
 * (AFK-11244): a site's `mutate` or `fetch`, each call of the name a
 * `useWrite` or `writer` sender is given, and each call of a sender the
 * owner is handed.
 */

/** A write, as `PressWrite` names it: a site, or a sender handed in by name. */
export type Written = { site: Site } | { handed: string };

/** Each write an owner sends itself, with the calls that send it. */
export function writesOf(own: Own, facts: Facts): { write: Written; sends: ts.CallExpression[] }[] {
  const sites = own.sites.filter(({ call }) => !asksOnly(call)).map(({ site, call }) => ({ write: { site }, sends: siteSends(call, facts) }));
  const handed = [...new Set(own.senders)].map((name) => ({ write: { handed: name }, sends: callsOf(name, facts, facts.owner) }));
  return [...sites, ...handed];
}

/** The calls that send a site's write: the `mutate` or `fetch` itself, or each call of the name its sender is given. */
function siteSends(call: ts.CallExpression, facts: Facts): ts.CallExpression[] {
  const isSender = ts.isIdentifier(call.expression) && ["useWrite", "writer"].includes(call.expression.text);
  if (!isSender) return [call];
  const name = boundName(call);
  if (name) return callsOf(name, facts, scopeOf(call, facts.owner));
  // A sender a function of the owner's makes (`sessionWrite = (route) => writer(…)`): each call of what it makes.
  const maker = makerOf(call);
  const made = maker ? facts.calls.filter((c) => calleeOf(c) === maker) : [];
  return made.flatMap((c) => (boundName(c) ? callsOf(boundName(c)!, facts, scopeOf(c, facts.owner)) : []));
}

/** The name a call's value is given, where it is given one. */
function boundName(call: ts.CallExpression): string | null {
  const decl = boundAs(call).parent;
  return ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) ? decl.name.text : null;
}

/** The named function a call's value is what returns, as an arrow's body or a return statement's. */
function makerOf(call: ts.CallExpression): string | null {
  const bound = boundAs(call);
  const fn = ts.isArrowFunction(bound.parent) ? bound.parent : ts.isReturnStatement(bound.parent) ? around(bound, bound.getSourceFile())[0] : null;
  return fn ? nameOf(fn) : null;
}

/** The expression a sender is given a name as: itself, or a choice it is one side of (`ready ? writer(…) : null`, `where && writer(…)`). */
function boundAs(n: ts.Expression): ts.Expression {
  const p = n.parent;
  const wraps = ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p);
  const branch = ts.isConditionalExpression(p) && p.condition !== n;
  const right = ts.isBinaryExpression(p) && p.right === n;
  return wraps || branch || right ? boundAs(p as ts.Expression) : n;
}

/** The calls of a sender, or of a name standing for it, within a scope (`install.send()` included). */
function callsOf(name: string, facts: Facts, scope: ts.Node): ts.CallExpression[] {
  const within = (n: ts.Node) => n.getStart() >= scope.getStart() && n.getEnd() <= scope.getEnd();
  const names = aliasesOf(name, facts.refs.filter(within));
  return facts.calls.filter((c) => within(c) && names.has(calleeOf(c)));
}

export function calleeOf(c: ts.CallExpression): string {
  const e = ts.isNonNullExpression(c.expression) ? c.expression.expression : c.expression;
  return ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "";
}


export const inside = (n: ts.Node, of: ts.Node) => n.getStart() >= of.getStart() && n.getEnd() <= of.getEnd();


/** The functions around a call, innermost first, up to the first named one (or the owner, where none is). */
export function around(n: ts.Node, owner: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  for (let p = n.parent; p && p !== owner; p = p.parent) {
    if (!ts.isFunctionLike(p)) continue;
    out.push(p);
    if (nameOf(p)) return out;
  }
  return out.length ? out : [owner];
}
