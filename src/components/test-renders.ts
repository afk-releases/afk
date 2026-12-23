/**
 * Which components each commit rendered (AFK-14902), read through a stand-in
 * for React DevTools' hook, as scripts/transcript-bench.mts reads them in a
 * page. Imported first in a test file, before anything loads react-dom,
 * which takes up the hook as it loads. The walk is DevTools': a subtree
 * whose child is its alternate's child bailed out and is skipped, and a
 * component counts where its fiber's PerformedWork flag (1) is set.
 */

type Fiber = {
  tag: number;
  type: { name?: string; displayName?: string; render?: { name?: string } } | null;
  flags: number;
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
};

/** Function, class, forwardRef and plain memo components; a memo with its own comparison counts as the function inside it. */
const COMPONENT = new Set([0, 1, 11, 15]);

const rendered: string[] = [];

function nameOf(f: Fiber): string {
  const t = f.type;
  return t?.displayName ?? t?.name ?? t?.render?.name ?? "?";
}

function walk(root: Fiber) {
  const stack = [root];
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (COMPONENT.has(f.tag) && (f.flags & 1) !== 0) rendered.push(nameOf(f));
    if (f.alternate && f.child === f.alternate.child) continue;
    for (let c = f.child; c; c = c.sibling) stack.push(c);
  }
}

let ids = 0;
(globalThis as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: unknown }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true,
  renderers: new Map(),
  inject: () => ++ids,
  onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root.current),
  onCommitFiberUnmount: () => {},
  onPostCommitFiberRoot: () => {},
  onScheduleFiberRoot: () => {},
  checkDCE: () => {},
};

/** The names of the components rendered while `act` ran, one entry a render. */
export function rendersDuring(act: () => void): string[] {
  const from = rendered.length;
  act();
  return rendered.slice(from);
}
