import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The CLI's own id of the tool call being served (AFK-10649): Claude Code
 * names it in each MCP call's `_meta` as `claudecode/toolUseId`, the id its
 * `tool_result` for the call carries. Held for the call's own work while it
 * runs, as `call-via.ts` holds a call's mark, so what the call tells is
 * heard once that result is stored. A call that names none (Kiro's, or one
 * through `afk-tool`) reads null, and its tells keep the time rule.
 */

const g = globalThis as unknown as { __afkCallIdV1?: AsyncLocalStorage<string | null> };
const ids = (g.__afkCallIdV1 ??= new AsyncLocalStorage<string | null>());

/** The shape of a tool use id the CLI names, read with a pattern and a bound (rule 2.5). */
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The tool use id an MCP call's params name in `_meta`, or null. */
export function callIdOf(params: Record<string, unknown> | undefined): string | null {
  const meta = params?._meta as Record<string, unknown> | undefined;
  const id = meta?.["claudecode/toolUseId"];
  return typeof id === "string" && TOOL_USE_ID.test(id) ? id : null;
}

/** Run `fn` as the call `id` names. */
export function withCallId<T>(id: string | null, fn: () => T): T {
  return ids.run(id, fn);
}

/** The tool use id of the call being served, or null outside one, or where it named none. */
export function servingCallId(): string | null {
  return ids.getStore() ?? null;
}
