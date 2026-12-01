import type { ModelInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { defaultAccount } from "./store/bound/accounts";
import type { Account } from "./domain/clients";
import { EFFORT_LEVELS, type EffortLevel } from "./domain/effort";
import type { PoolWorld } from "./pool-read";

/* Model catalogue. supportedModels() only exists on a Query, but its answer
   arrives in the CLI's init handshake — so a query that is never sent a
   prompt yields the catalogue for the cost of a process spawn (about a
   second, no tokens), which is exactly how the VSCode extension populates
   its picker. The answer is memoised in-process (on globalThis, surviving
   HMR) and refreshed behind the look once it is an hour old (`model-list.ts`
   fetches it and judges its age, AFK-4109): pickers stay instant, and a CLI
   upgrade's new models show up within about an hour of use. Nothing persists — the catalogue is a capability
   of the installed CLI, not state, and a persisted copy only invents ways
   to be stale (see TODO-42's bootstrap gap). */
/*
 * Memoised per Claude account (AFK-428), because two plans can offer
 * different models. The pickers have no client in hand, so they ask for the
 * default account's catalogue, and so does alias resolution at launch
 * (`defaultCatalogue()` below). A session refreshes its own account's entry
 * from its init handshake.
 */
const gm = globalThis as unknown as {
  __harnessModelsByAccount?: Map<string, { models: ModelInfo[]; fetchedAt: number }>;
};
const memos = (gm.__harnessModelsByAccount ??= new Map());

/** An account's memo as it stands, stale or not: `model-list.ts` judges its age. */
export function memoOf(accountId: string): { models: ModelInfo[]; fetchedAt: number } | undefined {
  return memos.get(accountId);
}

export function rememberModels(accountId: string, models: ModelInfo[]) {
  if (models.length > 0) memos.set(accountId, { models, fetchedAt: Date.now() });
}

/**
 * A live session's own handshake, held as its account's catalogue where it
 * speaks afk's names. Not on Kiro: kiro-cli lists Kiro's IDs, Auto and GPT's
 * among them, and a seat's catalogue is read from the seat (AFK-8555).
 */
export function rememberHandshake(account: Pick<Account, "id" | "provider">, models: ModelInfo[]) {
  if (account.provider !== "kiro") rememberModels(account.id, models);
}

/**
 * The account whose catalogue the pickers and alias resolution read: the
 * one the pick gives at All clients (AFK-2754), else the first of its pool.
 * `world` is a pool read the caller already holds, so a look builds one
 * (AFK-4109).
 */
export async function catalogueAccount(world?: PoolWorld): Promise<Account> {
  const { leadAccountAt } = await import("./session-pick");
  return (await leadAccountAt({ kind: "all" }, world)) ?? (await defaultAccount());
}

/**
 * All clients' account's last-known catalogue, stale or not, for the
 * synchronous resolvers. Empty until something has fetched it.
 */
export async function defaultCatalogue(world?: PoolWorld): Promise<ModelInfo[]> {
  try {
    return memos.get((await catalogueAccount(world)).id)?.models ?? [];
  } catch {
    return [];
  }
}

/* An input stream that never yields: the CLI boots, answers the handshake,
   and waits for a prompt that never comes until close() reaps it. */
export async function* noInput(): AsyncGenerator<SDKUserMessage> {
  await new Promise(() => {});
}

/**
 * The levels one model takes in a catalogue, weakest first — empty when it
 * takes none. `effortLevelsFor` over a catalogue already in hand, so the
 * dials can clamp without reading it again.
 */
export function levelsIn(catalogue: ModelInfo[], model: string | null): EffortLevel[] {
  if (catalogue.length === 0) return [...EFFORT_LEVELS];
  const info = catalogue.find((m) => m.value === model || m.resolvedModel === model);
  if (!info?.supportsEffort) return [];
  const offered = info.supportedEffortLevels;
  if (!offered) return [...EFFORT_LEVELS];
  return EFFORT_LEVELS.filter((level) => offered.includes(level));
}

/**
 * The levels one model takes, weakest first — empty when it takes none, which
 * is what hides the control rather than disabling it. Ordered by
 * `EFFORT_LEVELS` rather than by the catalogue's own array, because the
 * picker draws a track and a track's order is not a detail to inherit.
 *
 * **The empty-catalogue exemption is the same one `knownModel` makes, and for
 * the same reason**: no catalogue means the CLI could not be asked, not that
 * every model has lost its levels. All five are offered then, and a stored
 * one still runs — the CLI silently downgrades an effort a model cannot take,
 * so the cost of being wrong here is nothing, where refusing to send one
 * costs the setting.
 */
export async function effortLevelsFor(model: string | null): Promise<EffortLevel[]> {
  return levelsIn(await defaultCatalogue(), model);
}
