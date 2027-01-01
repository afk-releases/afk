import type { ModelInfo, Query } from "@anthropic-ai/claude-agent-sdk";
import { SCRIPTED_CLI } from "./account-token";
import { AFK_HOME as WORKSPACE_DIR } from "./repo-path";
import { isScriptedProvider, type Account } from "./domain/clients";
import { catalogueAccount, memoOf, noInput, rememberModels } from "./model-catalogue";
import { sessionLaunch } from "./session-launch";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { outsideReads } from "./store/reads";
import { PROBE_SESSION_NAME } from "./session-name";

/*
 * The pickers' fetch of the catalogue (`model-catalogue.ts` keeps the memo):
 * above it, since asking the CLI needs a session's launch, which reaches the
 * catalogue back through the model dials (AFK-6048). A Kiro account's is
 * read from its seat instead (`kiro-catalogue.ts`, AFK-8555).
 *
 * A look answers what is held, however old, and a catalogue past its hour
 * is fetched again behind the look, outside its request (AFK-4109; the
 * Verification standard's 2.14): only a look that finds nothing held waits
 * for the CLI. One fetch runs at a time for each account, and one that
 * fails is not tried again within `RETRY_MS`. Where every refresh has failed
 * for `GIVE_UP_MS` since the last good fetch, the pickers are told the CLI
 * can't be asked (an empty list) rather than shown a list nothing is
 * refreshing; the resolvers keep the memo (`defaultCatalogue`).
 */
const MODELS_TTL_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const GIVE_UP_MS = 2 * MODELS_TTL_MS;
const gm = globalThis as unknown as {
  __harnessModelsFetchByAccount?: Map<string, Promise<ModelInfo[]>>;
  __harnessModelsFailedAt?: Map<string, number>;
};
const fetches = (gm.__harnessModelsFetchByAccount ??= new Map());
const failedAt = (gm.__harnessModelsFailedAt ??= new Map());

/** The catalogue for pre-session pickers: what is held, else one shared fetch. All clients' account's unless told otherwise. */
export async function listModels(given?: Account): Promise<ModelInfo[]> {
  const account = given ?? (await catalogueAccount());
  const memo = memoOf(account.id);
  const now = Date.now();
  if (!memo) return recentlyFailed(account.id, now) ? [] : await refresh(account);
  if (now - memo.fetchedAt >= MODELS_TTL_MS && !recentlyFailed(account.id, now)) {
    // Behind the look: its statements, time and forks are no look's (AFK-1806).
    void outsideReads(() => outsideRequest(() => outsideCount(() => refresh(account))));
  }
  return now - memo.fetchedAt >= GIVE_UP_MS && failedAt.has(account.id) ? [] : memo.models;
}

/**
 * Warm All clients' catalogue once, off any look: a leader's first look
 * otherwise waits for the CLI (AFK-4109). `onAsked` is called once the CLI
 * has been asked, before it answers (AFK-15132): only for a fetch this call
 * starts. Where it joins a look's fetch, or asks no CLI, as for a Kiro
 * account or a catalogue already held, the caller has this promise's end.
 */
export async function warmModels(onAsked?: () => void): Promise<void> {
  const account = await catalogueAccount();
  if (!memoOf(account.id)) await refresh(account, onAsked);
}

function recentlyFailed(accountId: string, now: number): boolean {
  return now - (failedAt.get(accountId) ?? -Infinity) < RETRY_MS;
}

/** The account's one fetch in flight, started where none is. */
function refresh(account: Account, onAsked?: () => void): Promise<ModelInfo[]> {
  let pending = fetches.get(account.id);
  if (!pending) {
    pending = fetchModels(account, onAsked).finally(() => fetches.delete(account.id));
    fetches.set(account.id, pending);
  }
  return pending;
}

async function fetchModels(account: Account, onAsked?: () => void): Promise<ModelInfo[]> {
  const stale = () => memoOf(account.id)?.models ?? [];
  if (account.provider === "kiro") return await fetchSeat(account, stale);
  let q: Query;
  try {
    const { env, settings } = await sessionLaunch(account);
    // The SDK loads at the call, so a file that never makes one never loads it (AFK-2346).
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    q = query({
      prompt: noInput(),
      options: {
        cwd: WORKSPACE_DIR,
        env,
        settings,
        extraArgs: { name: PROBE_SESSION_NAME },
        // A scripted account's list is its scripted CLI's (AFK-1369): no login to boot on.
        ...(isScriptedProvider(account.provider) ? { pathToClaudeCodeExecutable: SCRIPTED_CLI } : {}),
      },
    });
  } catch {
    // The account's token could not be read, or the shell could not be
    // asked. The picker says the CLI could not be asked, which is true.
    failedAt.set(account.id, Date.now());
    return stale();
  }
  onAsked?.();
  try {
    const models = await q.supportedModels();
    if (models.length === 0) throw new Error("the CLI listed no models");
    rememberModels(account.id, models);
    failedAt.delete(account.id);
    return models;
  } catch {
    // Spawn failed or the handshake broke: a stale memo beats a dead picker.
    failedAt.set(account.id, Date.now());
    return stale();
  } finally {
    q.close();
  }
}

/**
 * A Kiro account's catalogue, from its seat (AFK-8555): a Kiro seat runs
 * kiro-cli, never Claude Code, so there is no handshake to read. The same
 * memo, retry and give-up as the CLI's.
 */
async function fetchSeat(account: Account, stale: () => ModelInfo[]): Promise<ModelInfo[]> {
  try {
    const { holdSeat, readSeatModels } = await import("./kiro-catalogue");
    const models = holdSeat(account, await readSeatModels(account));
    if (models.length === 0) throw new Error("the seat serves no Claude model");
    failedAt.delete(account.id);
    return models;
  } catch {
    // Kiro refused or didn't answer: a stale memo beats a dead picker.
    failedAt.set(account.id, Date.now());
    return stale();
  }
}
