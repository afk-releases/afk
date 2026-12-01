import ts from "typescript";
import { nameOf } from "./page-writes";
import { drawsAnswer, inArgument, isFailureSetter, onFailure } from "./press-answers";
import { type Facts, unset } from "./press-facts";
import { around, calleeOf, inside } from "./press-sends";

/**
 * Whether a press's word lifts before its result shows, for `press-rules.ts`
 * (AFK-11750): under *A press says what it is doing until afk answers*, the
 * act's word stays until the region shows the result, drawn from afk's
 * answer or from a read the press itself starts, never a nudge or the poll.
 *
 * A pending state set before a write and cleared after it lifts the word
 * too soon where nothing between the write and the clear either awaits a
 * read (`await refresh()`, `await onChanged()`, `readAfter(send(…), read)`)
 * or hands afk's answer on (`onChanged(res.data.owner)`, `setTodo(res.data)`),
 * the latter also just after the clear, before any await, as one render.
 * An awaited second write or a timer is no read, and a failure's setter is
 * no answer drawn. A clear only on a failure's path, or in a `catch`, is no
 * break: the word gives way to the failure line. A word never cleared, as a
 * dialog that closes, lifts with its region.
 */

/** A pending state set before a write: the setter's call and the state. */
export type Pending = { state: string; at: ts.CallExpression };

/** A write's call, with the owner's facts and every call that sends one of the owner's writes. */
type Sent = { send: ts.CallExpression; facts: Facts; writes: Set<ts.CallExpression> };

/** Each pending state a write's call clears before its result shows. */
export function earlyWords(send: ts.CallExpression, pending: Pending[], facts: Facts, writes: Set<ts.CallExpression>): string[] {
  const sent: Sent = { send, facts, writes };
  const setters = new Map([...facts.byState].map(([setter, state]) => [state, setter]));
  const lifts = (p: Pending) => clears(p, setters.get(p.state)!, sent).some((clear) => !holds(p, clear, sent));
  return [...new Set(pending.filter(lifts).map((p) => p.state))];
}

/** The function that set a pending state, up to the first named one. */
const setterFn = (p: Pending, facts: Facts) => around(p.at, facts.owner).at(-1)!;

/** The calls clearing a pending state after the write, on any path but a failure's, in the function that set it. */
function clears(p: Pending, setter: string, sent: Sent): ts.CallExpression[] {
  const fn = setterFn(p, sent.facts);
  const from = anchor(p, sent.send, fn);
  return sent.facts.calls.filter((c) => calleeOf(c) === setter && unset(c.arguments[0]) && inside(c, fn) && c.getStart() > from && !onFailure(c, fn));
}

/** Where the write is sent from, as the function that set the state sees it: the call itself, or the set where the call is in another function. */
const anchor = (p: Pending, send: ts.CallExpression, fn: ts.Node) => (inside(send, fn) ? send.getEnd() : p.at.getEnd());

/** Whether a read is awaited, or afk's answer handed on, between the write and a clear of its word. */
function holds(p: Pending, clear: ts.CallExpression, sent: Sent): boolean {
  const { send, facts, writes } = sent;
  const fn = setterFn(p, facts);
  const from = anchor(p, send, fn);
  const before = (c: ts.Node) => c.getStart() > from && c.getEnd() <= clear.getStart();
  // React draws a clear and what follows it before the next await as one render, so an answer handed on just after the clear still holds.
  const sameRender = (c: ts.Node) => c.getStart() > clear.getEnd() && !facts.awaits.some((a) => a.getStart() > clear.getEnd() && a.getEnd() <= c.getStart());
  const handsOn = (c: ts.CallExpression) => (before(c) || sameRender(c)) && !onFailure(c, fn) && !inArgument(c) && drawsAnswer(c, send);
  const leads = leadsTo(send, facts);
  // Where the write is sent from a function the handler calls, a read that function awaits after it holds too.
  const sender = around(send, facts.owner).at(-1)!;
  const after = (c: ts.Node) => sender !== fn && inside(c, sender) && c.getStart() > send.getEnd();
  const reads = (c: ts.CallExpression) => ((before(c) && !leads.has(calleeOf(c))) || after(c)) && awaitedRead(c, writes);
  return wrapped(sent) || facts.calls.some(reads) || facts.calls.some(handsOn);
}

/** The functions a call of which sends the write, however deep (`await save()` where `save` sends it): none of them is a read. */
function leadsTo(send: ts.CallExpression, facts: Facts): Set<string> {
  const named = (n: ts.Node) => {
    const fn = around(n, facts.owner).at(-1)!;
    return fn !== facts.owner ? nameOf(fn) : null;
  };
  const names = new Set([named(send)].filter((n): n is string => !!n));
  for (const name of names) for (const c of facts.calls) if (calleeOf(c) === name && named(c)) names.add(named(c)!);
  return names;
}

/**
 * Whether the write's own expression reads after it: awaited through a call
 * handed a read (`readAfter(send(…), refresh)`, `send(…).then(() => refresh())`),
 * or handing the answer, once awaited, to a call (`onChanged(await send(…))`).
 */
function wrapped({ send, writes }: Sent): boolean {
  let awaited = false;
  for (let n: ts.Node = send; n.parent && !ts.isStatement(n.parent); n = n.parent) {
    awaited ||= ts.isAwaitExpression(n.parent);
    const outer = callOver(n);
    if (outer && readsOver(outer, n, awaited, writes)) return true;
  }
  return false;
}

/** The call a node is handed to as an argument, or whose method it is called by (`send(…).then(…)`), or null. */
function callOver(n: ts.Node): ts.CallExpression | null {
  const p = n.parent;
  if (ts.isCallExpression(p)) return p;
  if (!ts.isPropertyAccessExpression(p) || !ts.isCallExpression(p.parent)) return null;
  return p.parent.expression === p ? p.parent : null;
}

/** Whether a call over the write, itself no write, reads after it: handed a read with the write, or handed the answer once awaited. */
function readsOver(outer: ts.CallExpression, n: ts.Node, awaited: boolean, writes: Set<ts.CallExpression>): boolean {
  if (writes.has(outer)) return false;
  if (awaited) return outer.arguments.includes(n as ts.Expression) && !isFailureSetter(outer);
  return outer.arguments.some((a) => a !== n && isRead(a));
}

/** A read handed to a call: a function, or a name for one (`refresh`, `onChanged`, `props.reload`). */
const isRead = (a: ts.Expression) => ts.isFunctionLike(a) || ((ts.isIdentifier(a) || ts.isPropertyAccessExpression(a)) && /read|refresh|reload|changed|load/i.test(a.getText()));

/** Whether a call between the write and the clear awaits a read: neither a write nor a timer. */
function awaitedRead(c: ts.CallExpression, writes: Set<ts.CallExpression>): boolean {
  if (!ts.isAwaitExpression(c.parent) || writes.has(c)) return false;
  const sends = (n: ts.Node): boolean => (ts.isCallExpression(n) && writes.has(n)) || !!ts.forEachChild(n, (k) => sends(k) || undefined);
  return !sends(c) && !TIMER.test(calleeOf(c)) && !c.getText().includes("setTimeout");
}

/** A wait on the clock, which reads nothing. */
const TIMER = /^(sleep|delay|wait|pause|tick)$/i;
