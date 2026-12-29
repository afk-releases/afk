import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { mapModel, providerModelId } from "./account-token";
import { withoutTag } from "./guardrails/cli-launch";
import { getClient } from "./store/bound/clients";
import { getProduct, getTodo } from "./store/bound/products";
import { deleteSetting, getSetting, getSettings, setSetting } from "./store/bound/settings";
import { type SessionEvent } from "./domain/chrome-status";
import { type Account } from "./domain/clients";
import { isEffortLevel, type EffortLevel } from "./domain/effort";
import { SESSION_JOBS, type SessionJob } from "./domain/jobs";
import { isRoleJob, type HarnessSession } from "./domain/sessions";
import { defaultCatalogue, effortLevelsFor, levelsIn } from "./model-catalogue";
import { readPools, type PoolWorld } from "./pool-read";
import { leadAccountAt } from "./session-pick";

/* ---------------------------------------------------------------------------
 * Which model a session runs on, and how hard it tries
 *
 * Deliberate settings, never a residue of what anyone last clicked. Keys in
 * the settings table per dial: a base, and one per job — the six a todo has
 * and the ones above it (AFK-149, AFK-336, AFK-348) — at each of three
 * levels: All clients, a client and a product (AFK-982). Nothing here writes
 * them but `PATCH /api/settings/models`, which is what stops the base
 * drifting under a fortnight of work (AFK-118). A mid-session switch is a
 * fact about one running CLI process; a pre-session pick starts one session.
 * Neither is stored.
 *
 * The chain is one function per dial and every start goes through it —
 * `launch`, `resume` (the job and owner off the session row, per adr/0006)
 * and Activity's drain. **Scope first, the narrowest level wins**: the
 * product's job, then its base, then the client's job and base, then All
 * clients' job and base, then the CLI's own default — or, for a standing
 * role, Fable (AFK-336), or where the scope's pool serves no Fable the
 * strongest model it does serve (AFK-7050). So setting a client's base moves everything on that
 * client, whatever All clients sets per job.
 *
 * A client's and a product's rungs hold only what the client's Claude account
 * can run (`providerModelId`, AFK-839): a model a paid account doesn't map is
 * skipped there, as a retired one is everywhere, and the next level answers.
 * All clients' rungs are judged as they always were, so a model a client's
 * account can't run reaches its spawn and is refused there, naming the
 * account, and Check reports it before then.
 *
 * Every level's keys are read in one statement and the chain walked in
 * memory (AFK-721), so a narrower scope costs a spawn no more statements.
 *
 * **Effort rides that chain unchanged and is otherwise independent of it**
 * (AFK-116): its own keys, resolved the same way, cleared the same way. The
 * two only meet at the last step, in `effortFor` — a model that reports no
 * effort levels is sent none, whatever is stored.
 * ------------------------------------------------------------------------- */
const DEFAULT_MODEL_KEY = "default_model";
const DEFAULT_EFFORT_KEY = "default_effort";

/** A level the dials are set at (AFK-982). */
export type ModelLevel =
  | { kind: "all" }
  | { kind: "client"; id: string }
  | { kind: "product"; id: string };

const ALL_LEVEL: ModelLevel = { kind: "all" };

/**
 * Whose dials a resolution reads beside All clients': a product's (and so
 * its client's), a client's, or neither. A product's client is read off the
 * product, so a caller with a product names only that.
 */
export interface ModelScope {
  productId?: string | null;
  clientId?: string | null;
}

/** All clients' keys are the keys as they always were; a narrower level hangs its id off them. */
function levelSuffix(level: ModelLevel): string {
  return level.kind === "all" ? "" : `@${level.kind}:${level.id}`;
}

/** The base's key, unchanged; a job hangs its own off it. */
function modelKey(job?: SessionJob | null, level: ModelLevel = ALL_LEVEL): string {
  return (job ? `${DEFAULT_MODEL_KEY}.${job}` : DEFAULT_MODEL_KEY) + levelSuffix(level);
}

/** The setting a level's base model is stored under, for a seed that writes one (AFK-5519, `hub-seed.mts`). */
export function baseModelKey(level: ModelLevel): string {
  return modelKey(null, level);
}

/** The same shape one dial along. */
function effortKey(job?: SessionJob | null, level: ModelLevel = ALL_LEVEL): string {
  return (job ? `${DEFAULT_EFFORT_KEY}.${job}` : DEFAULT_EFFORT_KEY) + levelSuffix(level);
}

/**
 * Whether the catalogue offers a stored id.
 *
 * A nomination can outlive the model it names (the SDK retires an id).
 * Validated against the catalogue when the memo holds one (even stale —
 * retirement is rarer than the TTL); an unknown id resolves as nothing, so
 * the chain falls to the next rung rather than starting a session on a model
 * that cannot start.
 *
 * **The empty-catalogue exemption is load-bearing**: no catalogue means the
 * CLI could not be asked, not that every model is gone. Stored values are
 * trusted then, and still run.
 */
function offered(stored: string, catalogue: ModelInfo[]): boolean {
  // From 2.1.311 the CLI drops `[1m]` where it has no effect (AFK-15171).
  const id = withoutTag(stored);
  return catalogue.length === 0 || catalogue.some((m) => withoutTag(m.value) === id || (m.resolvedModel != null && withoutTag(m.resolvedModel) === id));
}


/** One level of a chain, narrowest first, and what a row says it is called. */
interface ChainLevel {
  level: ModelLevel;
  name: string;
}

/** Everything one scope's resolution reads, read once. */
export interface Chain {
  levels: ChainLevel[];
  /**
   * The account the scope's new work goes to now (AFK-2754: its pool's
   * pick), which a client's and a product's rungs must be able to run on.
   * Null at All clients alone.
   */
  account: Account | null;
  /**
   * Every member of the scope's pool, held or not, whose models a standing
   * role's default is judged over (AFK-7050): All clients' own at All clients
   * alone, so a board on a Kiro seat alone says the Opus its roles run
   * (AFK-8555).
   */
  pool: Account[];
  values: Record<string, string | null>;
  catalogue: ModelInfo[];
}

/**
 * What a caller already holds for a chain, so a look that reads several
 * builds each once (AFK-4109): the pool world, and the catalogue the chain
 * validates against, where the caller fetches it beside the chain. Either may
 * still be on its way. Without them the chain reads the pool world itself and
 * takes All clients' catalogue as the memo holds it.
 */
export interface ChainReads {
  world?: PoolWorld | Promise<PoolWorld>;
  catalogue?: ModelInfo[] | Promise<ModelInfo[]>;
}

/** The scope's levels, narrowest first, read off the product and its client. */
async function levelsOf(scope: ModelScope): Promise<ChainLevel[]> {
  const levels: ChainLevel[] = [];
  let clientId = scope.clientId ?? null;
  if (scope.productId) {
    const product = await getProduct(scope.productId);
    if (product) {
      levels.push({ level: { kind: "product", id: product.id }, name: product.name });
      clientId = product.clientId;
    }
  }
  if (clientId) {
    const client = await getClient(clientId);
    if (client) levels.push({ level: { kind: "client", id: client.id }, name: client.name });
  }
  levels.push({ level: ALL_LEVEL, name: "All clients" });
  return levels;
}

export async function readChain(scope: ModelScope = {}, given: ChainReads = {}): Promise<Chain> {
  // One pool world for the lead account and the catalogue's, read beside the levels.
  const [world, levels, fetched] = await Promise.all([given.world ?? readPools(), levelsOf(scope), given.catalogue]);
  const jobs: (SessionJob | null)[] = [null, ...SESSION_JOBS];
  const keys = levels.flatMap(({ level }) => jobs.flatMap((job) => [modelKey(job, level), effortKey(job, level)]));
  const here = levels[0].level;
  const [values, catalogue] = await Promise.all([getSettings(keys), fetched ?? defaultCatalogue(world)]);
  return {
    levels,
    account: here.kind === "all" ? null : await leadAccountAt(here, world),
    pool: world.poolOf(here).members.map((m) => m.account),
    values,
    catalogue,
  };
}

/** Where a dial's value came from: a rung of the chain, or a role's own default. */
export interface RungSource {
  level: ModelLevel["kind"] | "role";
  /** The level's name — a product's, a client's, or "All clients". */
  name: string;
  /** It came from that level's base rather than its job. */
  base: boolean;
}

interface ChainRung extends ChainLevel {
  job: SessionJob | null;
}

/** A job's rungs from the `from`th level outward: its own, then the base, at each. */
function rungsOf(chain: Chain, job: SessionJob | null, from = 0): ChainRung[] {
  return chain.levels
    .slice(from)
    .flatMap((l) => (job ? [{ ...l, job }, { ...l, job: null }] : [{ ...l, job: null }]));
}

const sourceOf = (rung: ChainRung): RungSource => ({ level: rung.level.kind, name: rung.name, base: rung.job === null });

/** A stored model a client's account can't run, at a level only that client's sessions read. */
function unrunnable(chain: Chain, rung: ChainRung, model: string): boolean {
  return rung.level.kind !== "all" && chain.account !== null && providerModelId(chain.account, model) === null;
}

/** The first rung whose stored model will run, and where it was; a role's own default after them all. */
function pickModel(
  chain: Chain,
  rungs: ChainRung[],
  job: SessionJob | null,
): { model: string | null; from: RungSource | null } {
  for (const rung of rungs) {
    const stored = chain.values[modelKey(rung.job, rung.level)];
    if (stored && offered(stored, chain.catalogue) && !unrunnable(chain, rung, stored)) {
      return { model: stored, from: sourceOf(rung) };
    }
  }
  return job && isRoleJob(job)
    ? { model: roleDefault(chain), from: { level: "role", name: "a role's own", base: false } }
    : { model: null, from: null };
}

/**
 * The first rung with an effort stored. Validated against the vocabulary
 * rather than against a catalogue: an unrecognised string is a row this
 * version of the app cannot mean anything by, and reads as unset.
 */
function pickEffort(chain: Chain, rungs: ChainRung[]): { effort: EffortLevel | null; from: RungSource | null } {
  for (const rung of rungs) {
    const stored = chain.values[effortKey(rung.job, rung.level)];
    if (isEffortLevel(stored)) return { effort: stored, from: sourceOf(rung) };
  }
  return { effort: null, from: null };
}

/** What is stored for one rung, retired ids included — the Settings page's half. */
export async function storedModel(job?: SessionJob | null, level: ModelLevel = ALL_LEVEL): Promise<string | null> {
  return await getSetting(modelKey(job, level));
}

/**
 * A role's own default when nothing is stored (AFK-336) — the one model this
 * file ever names outside the catalogue. Every session start resolves before
 * the catalogue has necessarily been fetched (`listModels` spawns a CLI
 * process; nothing awaits it on this path), so the empty-catalogue
 * exemption `offered` applies to a *stored* id has to apply here too, to an
 * id nobody stored. The literal is Fable's id as of this writing; the
 * catalogue entry, when there is one, is preferred and keeps this correct
 * across an SDK upgrade that renames it.
 */
const FABLE_FALLBACK_ID = "claude-fable-5-1";

/**
 * A role's default, strongest first (AFK-7050): Fable, then by afk's
 * aliases. Each is the catalogue's entry where it has one, else the id or
 * alias here, which a provider with ids of its own maps through its pins.
 */
const ROLE_FAMILIES: [family: string, fallback: string][] = [
  ["fable", FABLE_FALLBACK_ID],
  ["opus", "opus"],
  ["sonnet", "sonnet"],
  ["haiku", "haiku"],
];

function familyIn(catalogue: ModelInfo[], family: string, fallback: string): string {
  const word = new RegExp(family, "i");
  const known =
    catalogue.find((m) => m.value.toLowerCase() === family || m.resolvedModel?.toLowerCase() === family) ??
    catalogue.find((m) => word.test(m.displayName ?? ""));
  return known?.value ?? fallback;
}

/** The pick's own test of a model (`modelAsk`): the account maps it, within its residency. */
function serves(account: Account, model: string): boolean {
  try {
    mapModel(account, model);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fable where any member of the scope's pool serves it, else the strongest
 * model one does (AFK-7050): read over every member, as the pick reads
 * them, so a pool led by a Kiro seat with a Claude member behind it stays
 * on Fable. No pool, or one that serves none of them, keeps Fable, and the
 * spawn says why.
 */
function roleDefault(chain: Pick<Chain, "catalogue" | "pool">): string {
  const models = ROLE_FAMILIES.map(([family, fallback]) => familyIn(chain.catalogue, family, fallback));
  return models.find((m) => chain.pool.some((a) => serves(a, m))) ?? models[0];
}

/**
 * What a session doing this job, in this scope, starts on. Null and absent
 * job both mean the base alone, which is the Settings page's base rung — no
 * session asks it, since every one has a job. A standing role's chain falls
 * one step further, to Fable or the strongest model its pool serves
 * (AFK-7050), rather than to whatever the CLI happens to
 * default to (AFK-336): judgement over a document set is where the tier
 * pays, and nobody should have to pick a role's model by hand before it can
 * start at all. No scope is All clients alone.
 */
export async function resolveModel(job?: SessionJob | null, scope: ModelScope = {}): Promise<string | null> {
  return resolveDials(await readChain(scope), job ?? null).model;
}

/** Nominate a model for one rung, or clear it — the settings endpoint's half. */
export async function setStoredModel(
  job: SessionJob | null,
  model: string | null,
  level: ModelLevel = ALL_LEVEL,
): Promise<void> {
  await setDial("model", job, model, level);
}

/** What is stored for one effort rung, read as unset where it is no level. */
export async function storedEffort(job?: SessionJob | null, level: ModelLevel = ALL_LEVEL): Promise<EffortLevel | null> {
  const stored = await getSetting(effortKey(job, level));
  return isEffortLevel(stored) ? stored : null;
}

/**
 * How hard a session doing this job, in this scope, tries, before the model
 * has its say. The same rungs as the model's, each dial on its own: a
 * product's effort can stand on All clients' model and the other way round.
 * Null out of here means no effort parameter is sent at all and the CLI
 * picks.
 */
export async function resolveEffort(job?: SessionJob | null, scope: ModelScope = {}): Promise<EffortLevel | null> {
  const chain = await readChain(scope);
  return pickEffort(chain, rungsOf(chain, job ?? null)).effort;
}

/**
 * Whether a rung of this job's own, at any level of the scope, names an
 * effort (AFK-10942): where none does, a job with an effort of its own (the
 * go-ahead check's) runs at it rather than the base's.
 */
export async function ownEffortSet(job: SessionJob, scope: ModelScope = {}): Promise<boolean> {
  const chain = await readChain(scope);
  return pickEffort(chain, rungsOf(chain, job).filter((r) => r.job !== null)).effort !== null;
}

/** Nominate an effort for one rung, or clear it. */
export async function setStoredEffort(
  job: SessionJob | null,
  effort: EffortLevel | null,
  level: ModelLevel = ALL_LEVEL,
): Promise<void> {
  await setDial("effort", job, effort, level);
}

/**
 * One rung as Settings shows it: what is stored on it, what runs, and where
 * that comes from, for both dials — and what would run were this rung's own
 * value cleared, which is what its clear option says. So the page compares
 * strings and never re-implements the chain.
 */
export interface RungReport {
  stored: string | null;
  resolved: string | null;
  from: RungSource | null;
  inherited: string | null;
  inheritedFrom: RungSource | null;
  /** Stored here and offered by the CLI, but the client's account can't run it. */
  unrunnable: boolean;
  storedEffort: EffortLevel | null;
  resolvedEffort: EffortLevel | null;
  effortFrom: RungSource | null;
  inheritedEffort: EffortLevel | null;
  inheritedEffortFrom: RungSource | null;
}

/**
 * Every rung of one level, as the Models card at that level shows it: the
 * scope's own level is the narrowest of its chain, so a product's card reads
 * product, client, All clients; a client's, client and All clients.
 * `account` is the client's, which a narrower level's picker offers only
 * what it can run of; null at All clients.
 */
export async function modelRungs(scope: ModelScope = {}, given: ChainReads = {}): Promise<{
  base: RungReport;
  jobs: Record<SessionJob, RungReport>;
  account: Account | null;
}> {
  const chain = await readChain(scope, given);
  const here = chain.levels[0];
  const report = async (job: SessionJob | null): Promise<RungReport> => {
    const rungs = rungsOf(chain, job);
    const own = rungs[0];
    const stored = chain.values[modelKey(job, here.level)];
    const effort = chain.values[effortKey(job, here.level)];
    const model = pickModel(chain, rungs, job);
    const inherited = pickModel(chain, rungs.slice(1), job);
    const dial = pickEffort(chain, rungs);
    const inheritedEffort = pickEffort(chain, rungs.slice(1));
    return {
      stored,
      resolved: model.model,
      from: model.from,
      inherited: inherited.model,
      inheritedFrom: inherited.from,
      unrunnable: Boolean(stored && offered(stored, chain.catalogue) && unrunnable(chain, own, stored)),
      storedEffort: isEffortLevel(effort) ? effort : null,
      resolvedEffort: dial.effort,
      effortFrom: dial.from,
      inheritedEffort: inheritedEffort.effort,
      inheritedEffortFrom: inheritedEffort.from,
    };
  };
  return {
    base: await report(null),
    jobs: Object.fromEntries(
      await Promise.all(SESSION_JOBS.map(async (job) => [job, await report(job)])),
    ) as Record<SessionJob, RungReport>,
    account: here.level.kind === "all" ? null : chain.account,
  };
}

/**
 * The scope a session's chain is read for: the product a todo or product
 * session is on, or the client a client-wide session is on (adr/0006).
 */
export async function modelScopeOf(
  session: Pick<HarnessSession, "altitude" | "attachId"> | null | undefined,
): Promise<ModelScope> {
  if (!session) return {};
  if (session.altitude === "client") return { clientId: session.attachId };
  if (session.altitude === "product") return { productId: session.attachId };
  return { productId: (await getTodo(session.attachId))?.productId ?? null };
}

/** The effort actually sent: nothing, where the model has no levels to send it at. */
export async function effortFor(
  model: string | null | undefined,
  effort: EffortLevel | null,
): Promise<EffortLevel | undefined> {
  if (!effort) return undefined;
  return (await effortLevelsFor(model ?? null)).includes(effort) ? effort : undefined;
}

/** Both dials as one spawn takes them, and where each came from. */
export interface Dials {
  model: string | null;
  /** Clamped to the model: null where it takes no effort, whatever is stored. */
  effort: EffortLevel | null;
  /** The chain's effort before the clamp, which a composer seeds its dial with. */
  nominated: EffortLevel | null;
  from: { model: RungSource | null; effort: RungSource | null };
}

/**
 * What a session doing this job starts on, over a chain already read: the
 * model's rung, the effort's, and the effort clamped to what that model takes
 * in the chain's catalogue. Pure, so the chain's rules are tested over a
 * literal (AFK-1112).
 */
export function resolveDials(chain: Chain, job: SessionJob | null): Dials {
  const rungs = rungsOf(chain, job);
  const model = pickModel(chain, rungs, job);
  const effort = pickEffort(chain, rungs);
  return {
    model: model.model,
    effort: clampIn(chain, model.model, effort.effort),
    nominated: effort.effort,
    from: { model: model.from, effort: effort.from },
  };
}

function clampIn(chain: Chain, model: string | null, effort: EffortLevel | null): EffortLevel | null {
  return effort && levelsIn(chain.catalogue, model).includes(effort) ? effort : null;
}

/**
 * What one spawn is given (AFK-1112): the chain, read once, for this job in
 * this scope, under whatever this one start was asked for. An `asked` model
 * is this session's and goes no further — what a pre-session picker sends.
 * An `asked` effort of `undefined` means nothing was said, so the chain
 * answers; `null` is a human saying Auto on this one session. The effort is
 * clamped to the model either way. Launch passes what it was asked; revive
 * and an adoption with nothing recorded ask nothing (adr/0006).
 */
export async function dialsFor(
  job: SessionJob | null,
  scope: ModelScope = {},
  asked: { model?: string; effort?: EffortLevel | null } = {},
): Promise<{ model: string | null; effort: EffortLevel | null }> {
  const chain = await readChain(scope);
  const dials = resolveDials(chain, job);
  const model = asked.model ?? dials.model;
  const effort = asked.effort === undefined ? dials.nominated : asked.effort;
  return { model, effort: clampIn(chain, model, effort) };
}

/** The event each spawn records its dials on, which an adopting server reads back (AFK-1112). */
export const DIALS_EVENT = "dials";

/**
 * What a running CLI is on, from its session's own events: the `dials` its
 * spawn recorded, moved by every `model_changed` and `effort_changed` since.
 * Null where no spawn recorded any — a runner spawned before AFK-1112 —
 * and the caller falls back to the chain. adr/0006 keeps this in the log,
 * never on the session's row.
 */
export function runningDials(
  events: Pick<SessionEvent, "type" | "payload">[],
): { model: string | null; effort: EffortLevel | null } | null {
  type Running = { model: string | null; effort: EffortLevel | null };
  let dials = null as Running | null;
  for (const event of events) {
    const p = (event.payload ?? {}) as { model?: unknown; effort?: unknown };
    if (event.type === DIALS_EVENT) {
      dials = {
        model: typeof p.model === "string" ? p.model : null,
        effort: isEffortLevel(p.effort) ? p.effort : null,
      };
    } else if (dials && event.type === "model_changed" && typeof p.model === "string") {
      dials = { ...dials, model: p.model };
    } else if (dials && event.type === "effort_changed") {
      dials = { ...dials, effort: isEffortLevel(p.effort) ? p.effort : null };
    }
  }
  return dials;
}

/** Store or clear one dial on one rung — what `PATCH /api/settings/models` writes. */
export async function setDial(
  dial: "model",
  job: SessionJob | null,
  value: string | null,
  level?: ModelLevel,
): Promise<void>;
export async function setDial(
  dial: "effort",
  job: SessionJob | null,
  value: EffortLevel | null,
  level?: ModelLevel,
): Promise<void>;
export async function setDial(
  dial: "model" | "effort",
  job: SessionJob | null,
  value: string | null,
  level: ModelLevel = ALL_LEVEL,
): Promise<void> {
  const key = dial === "model" ? modelKey(job, level) : effortKey(job, level);
  if (value === null) await deleteSetting(key);
  else await setSetting(key, value);
}
