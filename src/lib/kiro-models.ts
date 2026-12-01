/**
 * How a Kiro seat names afk's models (AFK-6738), for the account's model map
 * and the dialog that fills it. Kiro writes a Claude model's version with a
 * dot where afk's first-party ID has a dash: afk's `claude-opus-5-5` runs as
 * Kiro's `claude-opus-5.5`, `claude-sonnet-4-6` as `claude-sonnet-4.6`. A
 * dated ID drops its date (`claude-haiku-4-5-20251001` is `claude-haiku-4.5`),
 * and a context-window tag stays on (`[1m]`). An alias (`opus`, `default`)
 * has no ID of its own: the map's newest entry of its family pins it.
 *
 * A Kiro account maps only to Claude's models (the plan's decision 17): its
 * GPT, Qwen and MiniMax models are left out until a replay has judged them.
 * Auto is the one exception (AFK-9120): two replays judged it, and Laurence
 * chose to offer it. It is a dial's value, never a map entry, and runs as
 * Kiro's own `auto`, which names no model behind it.
 */

/** Kiro's Auto, as the seat lists it and as a dial stores it (AFK-9120). */
export const KIRO_AUTO = "auto";

/** A model Kiro serves that a Kiro account may map to: Claude's only. */
export function isKiroClaude(id: string): boolean {
  return /^claude-/.test(id);
}

/** A model Kiro serves that a Kiro account may run: Claude's, and Auto (AFK-9120). */
export function isKiroRunnable(id: string): boolean {
  return isKiroClaude(id) || id === KIRO_AUTO;
}

/** The Kiro ID an afk model runs as by Kiro's naming, or null for an alias or an ID of another shape. */
export function kiroModelId(model: string): string | null {
  const tag = /\[[^\]]*\]$/.exec(model)?.[0] ?? "";
  const bare = tag ? model.slice(0, -tag.length) : model;
  const m = /^(claude-[a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(bare);
  if (!m) return null;
  return `${m[1]}-${m[2]}${m[3] !== undefined ? `.${m[3]}` : ""}${tag}`;
}

/** The family an alias names, `default` being the CLI's own Sonnet; null for an ID. */
export function aliasFamily(model: string): string | null {
  const bare = model.toLowerCase().replace(/\[[^\]]*\]$/, "");
  if (bare === "default") return "sonnet";
  return /^(opus|sonnet|haiku|fable)$/.test(bare) ? bare : null;
}

/** A Kiro ID's version as numbers, for ordering a family: `claude-opus-5.5` is [5, 5]. */
const versionOf = (id: string) => (/-(\d+(?:\.\d+)*)$/.exec(id)?.[1] ?? "0").split(".").map(Number);

/** Which of two Kiro IDs of a family is newer: above 0 where `a` is. */
function newer(a: string, b: string): number {
  const x = versionOf(a);
  const y = versionOf(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** A model ID without its context-window tag. */
const untagged = (id: string) => id.replace(/\[[^\]]*\]$/, "");

/**
 * What an alias would run as on a seat serving `ids` (Kiro's own): the
 * newest of its family. Null for an ID, or a family the seat doesn't serve.
 */
export function kiroAliasId(model: string, ids: readonly string[]): string | null {
  const family = aliasFamily(model);
  if (!family) return null;
  const of = ids.filter((id) => id.startsWith(`claude-${family}-`));
  of.sort((a, b) => newer(b, a));
  return of[0] ?? null;
}

/** An alias's family as a person reads it: `Sonnet` for `sonnet` and `default` alike. Null for an ID. */
export function aliasFamilyWords(model: string): string | null {
  const family = aliasFamily(model);
  return family ? family[0].toUpperCase() + family.slice(1) : null;
}

/** An alias afk moves up to the seat's newest of its family (AFK-7346). */
export interface AliasMove {
  model: string;
  from: string;
  to: string;
}

/**
 * The aliases in a Kiro account's map that the seat now serves a newer model
 * of their family for, each with that newest (AFK-7346): an alias follows the
 * seat's newest, as it does on a Claude subscription, unless a person pinned
 * it. Never down, never across a family, never an entry keyed by an ID, which
 * names its version, and never an empty one. A context-window tag on the
 * entry stays on.
 */
export function aliasMoves(modelMap: Record<string, string>, ids: readonly string[], pinned: Record<string, unknown> = {}): AliasMove[] {
  const moves: AliasMove[] = [];
  for (const [model, entry] of Object.entries(modelMap)) {
    const family = aliasFamily(model);
    const from = entry?.trim();
    if (!family || !from || pinned[model]) continue;
    if (!untagged(from).startsWith(`claude-${family}-`)) continue;
    const newest = kiroAliasId(model, ids);
    if (!newest || newer(untagged(newest), untagged(from)) <= 0) continue;
    const tag = from.slice(untagged(from).length);
    moves.push({ model, from, to: tag && untagged(newest) === newest ? `${newest}${tag}` : newest });
  }
  return moves;
}
