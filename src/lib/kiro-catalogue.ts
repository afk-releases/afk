import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { providerModelId } from "./account-token";
import type { Account } from "./domain/clients";
import { EFFORT_LEVELS, type EffortLevel } from "./domain/effort";
import type { KiroListed, KiroModel } from "./kiro-management";
import { aliasFamilyWords, KIRO_AUTO, kiroAliasId } from "./kiro-models";
import { holdSeatIds } from "./kiro-seat-held";
import { rememberModels } from "./model-catalogue";

/**
 * The pickers' catalogue where a Kiro account leads All clients' pool
 * (AFK-8555): read from the seat's ListAvailableModels rather than from
 * Claude Code's handshake, which a Kiro seat never runs. It speaks afk's
 * names, since the dials store them and `mapModel` turns them into Kiro's at
 * spawn: one row per Claude family the seat serves, as Claude Code lists its
 * aliases, each running the seat's newest of its family (AFK-7346), with the
 * effort levels the seat lists for that model. Then Kiro's Auto where the
 * seat lists it (AFK-9120), which runs as Kiro's own `auto` and names no
 * model behind it.
 */

/** The families a row is offered for, in the order the pickers list them. */
const FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;

/** A seat's models as the pickers' rows: one per Claude family it serves, then Auto. */
export function kiroCatalogue(models: readonly KiroModel[]): ModelInfo[] {
  const ids = models.map((m) => m.id);
  const rows: ModelInfo[] = [];
  for (const family of FAMILIES) {
    const id = kiroAliasId(family, ids);
    if (!id) continue;
    const efforts = EFFORT_LEVELS.filter((level: EffortLevel) => models.find((m) => m.id === id)?.efforts.includes(level));
    rows.push({
      value: family,
      resolvedModel: id,
      displayName: aliasFamilyWords(family) ?? family,
      description: `Runs ${id} on Kiro now`,
      supportsEffort: efforts.length > 0,
      ...(efforts.length > 0 ? { supportedEffortLevels: efforts } : {}),
    });
  }
  if (ids.includes(KIRO_AUTO)) {
    rows.push({ value: KIRO_AUTO, displayName: "Auto", description: "Runs whichever model Kiro picks, and Kiro names none", supportsEffort: false });
  }
  return rows;
}

/**
 * Hold what a seat answered: its IDs, for an alias the map doesn't hold,
 * and its rows as the account's catalogue memo. The rows, where it serves
 * any Claude model.
 */
export function holdSeat(account: Pick<Account, "id">, models: readonly KiroModel[]): ModelInfo[] {
  holdSeatIds(account.id, models.map((m) => m.id));
  const rows = kiroCatalogue(models);
  rememberModels(account.id, rows);
  return rows;
}

/** Read what a Kiro account may run on its seat, Claude's models and Auto, with its key or sign-in, in its Region. */
export async function readSeatModels(account: Account): Promise<KiroModel[]> {
  const region = account.providerSettings.region?.trim();
  if (!region) throw new Error(`${account.name} has no Region`);
  const [{ afkOwnReady }, { kiroCredentialOf }, { readKiroModels }] = await Promise.all([import("./openbao"), import("./kiro-signin"), import("./kiro-management")]);
  await afkOwnReady();
  return await readKiroModels(await kiroCredentialOf(account), region);
}

/** Every model a Kiro seat lists, Auto and models that aren't Claude's included (AFK-8575): for a pinned todo's Runs on line alone. */
export async function readSeatListed(account: Account): Promise<KiroListed[]> {
  const region = account.providerSettings.region?.trim();
  if (!region) throw new Error(`${account.name} has no Region`);
  const [{ afkOwnReady }, { kiroCredentialOf }, { readKiroListed }] = await Promise.all([import("./openbao"), import("./kiro-signin"), import("./kiro-management")]);
  await afkOwnReady();
  return await readKiroListed(await kiroCredentialOf(account), region);
}

/**
 * What the pickers say of a Kiro catalogue (AFK-8555): whose seat it is,
 * and the family an unset dial runs now, the account's `default`. Null
 * where the catalogue's account isn't Kiro's.
 */
export interface KiroCatalogueNote {
  account: string;
  /** "Sonnet", or null where the account maps no default and the seat serves no Sonnet. */
  defaultFamily: string | null;
}

export function kiroCatalogueNote(account: Account): KiroCatalogueNote | null {
  if (account.provider !== "kiro") return null;
  const family = /^claude-([a-z]+)-/.exec(providerModelId(account, "default") ?? "")?.[1];
  return { account: account.name, defaultFamily: family ? family[0].toUpperCase() + family.slice(1) : null };
}
