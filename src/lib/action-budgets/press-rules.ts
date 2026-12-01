import ts from "typescript";
import { isLock, nameOf, ownersIn, parsed } from "./page-writes";
import { climb, factsOf, isDeclared, namesIn, unset, type Facts } from "./press-facts";
import { unroledAfter } from "./press-failures";
import { around, calleeOf, inside, writesOf, type Written } from "./press-sends";
import { earlyWords } from "./press-lifts";

/**
 * What a press shows of the UX standard's two press rules under *Nothing a
 * person starts waits in silence* (AFK-11244), read from the code as
 * `page-writes.ts` reads its pending state, each write an owner sends on
 * its own (AFK-11187):
 *
 * - **Result.** For *A press afk only records draws its result at once*: a
 *   state set before the write from the value the write sends, never to
 *   `true`, `false` or a word, and drawn in place of the stored value,
 *   through `??`, a conditional's branch, or as a control's value or label,
 *   never beside it (`{busy && "Saving…"}`), by name.
 * - **Lock.** A state set before the write to anything but that result,
 *   reaching a `disabled`, `aria-disabled` or `readOnly` attribute: the
 *   press greys its own control while its write is out.
 * - **errorAlert.** A call that sends the write passes `errorAlert`, so a
 *   failure raises the browser's `alert()` rather than reading in the
 *   region.
 * - **Unroled.** A state named for a failure (`error`, `failed`,
 *   `refused`…), set after the write in the function that sends it, and
 *   drawn as an element's content with no `role="alert"` on it or on the
 *   elements around it, up to the first component.
 * - **Word.** For *A press says what it is doing until afk answers*: a
 *   pending state set before the write and cleared after it with neither
 *   an awaited read nor afk's answer handed on between, so the act's word
 *   lifts before the region shows the result (`press-lifts.ts`, AFK-11750).
 *
 * `page-writes.test.ts` holds each press to its kind's rule with these.
 */
export type PressRules = {
  /** The owner's name, as `PressReading.owner` names it. */
  owner: string;
  write: Written;
  /** The state drawn as the press's result, or null. */
  result: string | null;
  /** The states locking the press's own control while its write is out. */
  locks: string[];
  /** The lines of the `errorAlert`s its calls pass. */
  errorAlert: number[];
  /** The failure states drawn with no `role="alert"`. */
  unroled: string[];
  /** The states set before the write, a result's included, as the reading finds them. */
  pending: string[];
  /** The pending states cleared before the result shows. */
  early: string[];
};

/** Every press in a module, read against the two press rules. */
export function pressRulesIn(file: string, text: string): PressRules[] {
  const source = parsed(file, text);
  return [...ownersIn(source)].flatMap(([owner, { node, own }]) => {
    const facts = factsOf(node);
    const writes = writesOf(own, facts);
    const sent = new Set(writes.flatMap((w) => w.sends));
    return writes.map(({ write, sends }) => ({ owner, write, ...rulesOf(sends, facts, sent) }));
  });
}

/** What a write's calls show of the two rules. */
function rulesOf(sends: ts.CallExpression[], facts: Facts, sent: Set<ts.CallExpression>): Omit<PressRules, "owner" | "write"> {
  const set = sends.flatMap((c) => setsBefore(c, facts, new Set()).map((s) => ({ ...s, send: c })));
  const results = set.filter((s) => isResult(s, facts));
  const resultStates = new Set(results.map((s) => s.state));
  const locks = set.filter((s) => !resultStates.has(s.state) && !unset(s.arg) && facts.locked.has(s.state)).map((s) => s.state);
  return {
    result: results[0]?.state ?? null,
    locks: [...new Set(locks)],
    errorAlert: [...new Set(sends.flatMap(errorAlertsOf))],
    unroled: [...new Set(sends.flatMap((c) => unroledAfter(c, facts)))],
    pending: [...new Set(set.filter((s) => !unset(s.arg)).map((s) => s.state))],
    early: [...new Set(sends.flatMap((c) => earlyWords(c, set.filter((s) => s.send === c && !unset(s.arg)), facts, sent)))],
  };
}

type SetState = { state: string; arg: ts.Expression | undefined; at: ts.CallExpression };

/** The states set before a call, in the functions around it, or else in every call of the function it sits in. */
function setsBefore(at: ts.CallExpression, facts: Facts, seen: Set<ts.Node>): SetState[] {
  const fns = around(at, facts.owner);
  const here = fns.flatMap((fn) => setsIn(fn, at, facts));
  if (here.length) return here;
  const named = fns.at(-1)!;
  const name = named !== facts.owner ? nameOf(named) : null;
  if (!name || seen.has(named)) return [];
  seen.add(named);
  const callers = facts.calls.filter((c) => calleeOf(c) === name && !inside(c, named));
  return callers.flatMap((c) => setsBefore(c, facts, seen));
}

/** The states a function sets before a call in it. */
function setsIn(fn: ts.Node, at: ts.Node, facts: Facts): SetState[] {
  return facts.calls
    .filter((c) => inside(c, fn) && c.getStart() < at.getStart() && facts.byState.has(calleeOf(c)))
    .map((c) => ({ state: facts.byState.get(calleeOf(c))!, arg: c.arguments[0], at: c }));
}

/** A word or a flag, which says the act rather than its result. */
const isWordOrFlag = (arg: ts.Expression) => ts.isStringLiteralLike(arg) || ts.isTemplateExpression(arg) || arg.kind === ts.SyntaxKind.TrueKeyword;

/** A state set from the value the write sends, and drawn in place of the stored value. */
function isResult(s: SetState & { send: ts.CallExpression }, facts: Facts): boolean {
  if (unset(s.arg) || isWordOrFlag(s.arg!)) return false;
  const sent = new Set(s.send.arguments.flatMap((a) => [...namesIn(a)]));
  const fromSent = [...valueNames(s.arg!)].some((n) => sent.has(n));
  return fromSent && drawnInPlace(s.state, facts);
}

/** The names a value is worked out from, an updater's own parameters left out (`(p) => ({ ...p, days: next })`). */
function valueNames(arg: ts.Expression): Set<string> {
  const names = namesIn(arg);
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) for (const p of arg.parameters) names.delete(p.name.getText());
  return names;
}

/** Whether a state is drawn in place of what it stands for: where the value it is part of is drawn, never as a test beside it. */
function drawnInPlace(state: string, facts: Facts): boolean {
  return facts.refs.some((r) => r.text === state && !isDeclared(r) && placeDrawn(climb(r), facts));
}

/** Whether a value stands where it is drawn: a JSX expression, a drawn name's whole value, or what a hook returns. */
function placeDrawn(e: ts.Node, facts: Facts): boolean {
  const p = e.parent;
  if (ts.isJsxExpression(p)) return !ts.isJsxAttribute(p.parent) || !isLock(p.parent);
  if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return facts.drawn.has(p.name.text);
  return isReturned(p, facts.owner);
}

/** Whether a node is a member of the object a hook returns (`return { shown, send }`). */
function isReturned(p: ts.Node, owner: ts.Node): boolean {
  const member = ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p);
  const returned = member && ts.isReturnStatement(p.parent.parent);
  return returned && p.parent.parent.parent?.parent === owner;
}

/** The lines of the `errorAlert`s a call that sends a write passes. */
function errorAlertsOf(c: ts.CallExpression): number[] {
  const props = c.arguments.flatMap((a) => (ts.isObjectLiteralExpression(a) ? a.properties.filter((p) => p.name?.getText() === "errorAlert") : []));
  return props.map((p) => p.getSourceFile().getLineAndCharacterOfPosition(p.getStart()).line + 1);
}
