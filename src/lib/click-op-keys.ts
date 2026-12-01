import { HIDDEN_MARK } from "./playwright-inline";
import type { PageCdp } from "./screens";

/**
 * A key moved between a page and the Credentials card by afk's server
 * (AFK-10225, part 5 of the click ops plan, decisions 13 and 33): the
 * element a click op's driver names by its snapshot ref, found over the
 * driver's CDP pipe, read or typed into there, and marked so the runner's
 * redacting proxy and every still hide it from then on (`HIDDEN_MARK`).
 * Neither the value nor the credential passes through the driver's model or
 * its pod's files.
 *
 * Playwright stamps each element a snapshot names with its ref, in the
 * isolated world its own script runs in (`_ariaRef` on the element), so
 * afk's code reads the ref there, in the page's own frame alone. A target
 * named by its role and accessible name instead (`role=textbox[name="…"]`)
 * is found in the browser's accessibility tree, where exactly one element
 * must have both.
 *
 * Read on the server alone.
 */

/** The name each Playwright world its script runs in begins with. */
export const UTILITY_WORLD = "__playwright_utility_world_";

/** A ref the page's own frame names: `e12`, never a frame's `f1e3`. */
export const PAGE_REF = /^e\d+$/;

/** The expression that finds the one element a ref names, in Playwright's world, shadow roots included. */
export function refExpression(ref: string): string {
  return `(() => { const want = ${JSON.stringify(ref)}; const found = []; const walk = (root) => { for (const e of root.querySelectorAll("*")) { if (e._ariaRef && e._ariaRef.ref === want) found.push(e); if (e.shadowRoot) walk(e.shadowRoot); } }; walk(document); return found.length === 1 ? found[0] : null; })()`;
}

/** The page's own frame's Playwright worlds, by context id, as the page reports them once its runtime is enabled. */
async function utilityWorlds(cdp: PageCdp): Promise<number[]> {
  if (!cdp.on) return [];
  const tree = await cdp.call<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree");
  const main = tree.frameTree?.frame?.id;
  const worlds: number[] = [];
  const stop = cdp.on("Runtime.executionContextCreated", (params) => {
    const c = params.context as { id?: number; name?: string; auxData?: { frameId?: string } } | undefined;
    if (typeof c?.id === "number" && c.name?.startsWith(UTILITY_WORLD) && c.auxData?.frameId === main) worlds.push(c.id);
  });
  try {
    // Enabling it reports every context the page already has, before its answer.
    await cdp.call("Runtime.enable");
  } finally {
    stop();
    await cdp.call("Runtime.disable").catch(() => undefined);
  }
  return worlds;
}

/** The element a ref names, as a remote object afk's code can act on; null where no one element has it. */
export async function elementOfRef(cdp: PageCdp, ref: string): Promise<string | null> {
  if (!PAGE_REF.test(ref)) return null;
  for (const contextId of await utilityWorlds(cdp)) {
    const r = await cdp.call<{ result?: { objectId?: string } }>("Runtime.evaluate", { expression: refExpression(ref), contextId, returnByValue: false }).catch(() => null);
    if (r?.result?.objectId) return r.result.objectId;
  }
  return null;
}

/** The one element with this role and accessible name in the page's accessibility tree, as a remote object; null where none, or more than one. */
export async function elementOfRole(cdp: PageCdp, role: string, name: string): Promise<string | null> {
  const doc = await cdp.call<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 0 });
  if (doc.root?.nodeId === undefined) return null;
  const found = await cdp.call<{ nodes?: { backendDOMNodeId?: number; ignored?: boolean }[] }>("Accessibility.queryAXTree", { nodeId: doc.root.nodeId, accessibleName: name, role });
  const nodes = (found.nodes ?? []).filter((n) => !n.ignored && typeof n.backendDOMNodeId === "number");
  if (nodes.length !== 1) return null;
  const r = await cdp.call<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: nodes[0].backendDOMNodeId });
  return r.object?.objectId ?? null;
}

/** How a key tool names its element: by a snapshot ref, or by role and accessible name. */
export type KeyTarget = { ref: string } | { role: string; name: string };

/** The element a key tool names, as a remote object; null where no one element is it. */
async function elementOf(cdp: PageCdp, target: KeyTarget): Promise<string | null> {
  return "ref" in target ? await elementOfRef(cdp, target.ref) : await elementOfRole(cdp, target.role, target.name);
}

/** The page function that reads an element's value, a field's or else its text, and marks it hidden. */
const READ = `function (mark) { const v = this.tagName === "INPUT" || this.tagName === "TEXTAREA" ? this.value : this.textContent; this.setAttribute(mark, ""); return typeof v === "string" ? v : ""; }`;

/** The page function that marks a field hidden and focuses it, its text selected: false where it is no field a person types in. */
const FOCUS = `function (mark) { const t = this.tagName; const field = (t === "INPUT" && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(this.type)) || t === "TEXTAREA" || this.isContentEditable; if (!field || this.disabled || this.readOnly) return false; this.setAttribute(mark, ""); this.focus(); if (typeof this.select === "function") this.select(); const d = this.ownerDocument; return d.activeElement === this || this.contains(d.activeElement); }`;

/** The page function that reads how long a field's value is now. */
const LENGTH = `function () { const v = "value" in this ? this.value : this.textContent; return typeof v === "string" ? v.length : -1; }`;

async function onElement<T>(cdp: PageCdp, objectId: string, fn: string, args: unknown[] = []): Promise<T | undefined> {
  const r = await cdp.call<{ result?: { value?: unknown } }>("Runtime.callFunctionOn", { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true });
  return r.result?.value as T | undefined;
}

/** An element's value, read by afk's code and marked hidden; null where the target names none. */
export async function readFrom(cdp: PageCdp, target: KeyTarget): Promise<string | null> {
  const el = await elementOf(cdp, target);
  if (!el) return null;
  try {
    const v = await onElement<string>(cdp, el, READ, [HIDDEN_MARK]);
    return typeof v === "string" ? v : "";
  } finally {
    await cdp.call("Runtime.releaseObject", { objectId: el }).catch(() => undefined);
  }
}

/** Why afk typed nothing, or that it typed the value whole into the field a target names, marked hidden before the first keystroke. */
export async function typeInto(cdp: PageCdp, target: KeyTarget, value: string): Promise<{ typed: true } | { refused: string }> {
  const el = await elementOf(cdp, target);
  if (!el) return { refused: "no one element on the page is it" };
  try {
    if ((await onElement<boolean>(cdp, el, FOCUS, [HIDDEN_MARK])) !== true) return { refused: "it is no field afk can type in" };
    await cdp.call("Input.insertText", { text: value });
    const length = await onElement<number>(cdp, el, LENGTH);
    return length === value.length ? { typed: true } : { refused: "the field didn't take the whole value" };
  } finally {
    await cdp.call("Runtime.releaseObject", { objectId: el }).catch(() => undefined);
  }
}
