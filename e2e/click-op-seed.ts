/**
 * The click op journey AFK-10217 approves (AFK-10221): one click op on the
 * board's own stand-in platform (`src/app/stand-in/`, served by a board
 * with AFK_TIER=1), holding a todo of its own, whose driver, on the board's
 * scripted account, is told to open the stand-in's sign-in, opens it, waits
 * for the approver's sign-in on its screen, turns nightly builds on and
 * finishes. Click ops ship off: the journey's test turns them on as an Admin
 * would, at All clients' Settings, before it approves.
 */
import type { Product } from "../src/lib/domain/products";
import type { Store } from "../src/lib/store";

/** The click op's title, by which the journey's test finds it in the Inbox. */
export const CLICK_OP_TITLE = "Turn nightly builds on for the stand-in's fixture-admin";

type SeedStore = Pick<Store, "createTodo" | "fileHold">;

/**
 * The driver's steps, as its scripted account runs them: every press by a
 * role selector, as afk's judge names it. It calls `await_sign_in` before
 * its browser is up, as a model may (AFK-12824), so afk tells it to open the
 * sign-in page, and it does and calls again.
 */
function driverScript(origin: string): unknown[] {
  const browse = (tool: string, input: Record<string, unknown>) => ({ tool, server: "playwright", input });
  return [
    { tool: "await_sign_in", input: {} },
    browse("browser_navigate", { url: `${origin}/stand-in/sign-in` }),
    { tool: "await_sign_in", input: {} },
    browse("browser_navigate", { url: `${origin}/stand-in/settings` }),
    browse("browser_click", { element: "Nightly builds", target: 'role=checkbox[name="Nightly builds"]' }),
    browse("browser_click", { element: "Save settings", target: 'role=button[name="Save settings"]' }),
    { tool: "finish_click_op", input: { line: "Nightly builds now read on for fixture-admin.", done: true } },
  ];
}

/** File the click op on `product`, its stand-in at `origin`, the board's own. */
export async function seedClickOp(store: SeedStore, product: Pick<Product, "id">, origin: string): Promise<void> {
  const base = origin.replace(/\/+$/, "");
  const waiting = await store.createTodo(product.id, "Ship the nightly channel to fixture-admin", { creator: "human" });
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: CLICK_OP_TITLE,
    body: "The stand-in's settings page is the only way to turn nightly builds on, and no session holds its account.",
    action: null,
    check: null,
    steps: [
      { text: "Sign in to the stand-in as fixture-admin." },
      { text: `Open its settings, tick **Nightly builds** and press **Save settings**.\n\n\`\`\`afk-script\n${JSON.stringify(driverScript(base))}\n\`\`\`` },
    ],
    working: { wall: "not_invited", platform: "Stand-in", why: "the stand-in changes its settings only from its own page", tried: "the policy names no key for it, and it offers no machine identity" },
    clickOp: {
      effect: "Nightly builds are on for fixture-admin on the stand-in.",
      reach: "fixture-admin's settings on the stand-in",
      undo: "Untick Nightly builds on the stand-in's settings page",
      platform: "Stand-in",
      account: "fixture-admin",
      hosts: [new URL(base).hostname],
      signIn: { kind: "screen" },
      keeps: [],
      uses: [],
      approvers: "production",
      approved: null,
    },
    filedBy: { creator: "human" },
    forTodos: [waiting.ref],
  });
}
