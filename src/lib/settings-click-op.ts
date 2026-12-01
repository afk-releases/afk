import { localCell, LOCAL_CELL_ID, pauseWords } from "./capacity";
import { CREDENTIAL_JOB_LABEL, isCredentialJob, type Credential, type CredentialJob } from "./domain/credentials";
import { isSessionJob, type SessionJob } from "./domain/jobs";
import { EFFORT_LABEL, isEffortLevel, NO_EFFORT_LABEL } from "./domain/effort";
import { isLiveStatus } from "./domain/sessions";
import { productOfRow } from "./session-rows";
import { SETTINGS_WRITES, type SettingsWords, type SettingsWrite } from "./domain/click-ops";
import { getAccount, listAccounts } from "./store/bound/accounts";
import { getCell, listCells } from "./store/bound/cells";
import { getClient } from "./store/bound/clients";
import { getCredential, listClientCredentials, listCredentials } from "./store/bound/credentials";
import { getProduct, getTodo, todosByIds } from "./store/bound/products";
import { getSession, getSessionByRef } from "./store/bound/sessions";
import type { Cell } from "./cells/types";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Account } from "./domain/clients";
import { providerModelId } from "./account-token";
import { catalogueAccount, levelsIn } from "./model-catalogue";
import { modelRungs, storedEffort, storedModel, type ModelLevel, type RungReport } from "./model-dials";
import { dialRow, dialSourceTail, JOB_WHO, MODELS_ROW_LABEL, type DialSource } from "./model-dial-words";
import { listModels } from "./model-list";
import { readPools } from "./pool-read";
import { paceMade, paceWords, readPaceWrite } from "./settings-pace";


/**
 * A click op on afk's own Settings, on the server's side (AFK-10224, part 9
 * of the click ops plan, decision 14). Three things, each from the write
 * the click op carries and the store as it stands, never from the filer's
 * words:
 *
 * - `readSettingsWrite`: the write the ops manager hands `file_ask`, by
 *   names it knows (a key's variable, an account's or a cell's name, a
 *   session's ref, a job's dial at a level), resolved to ids on its own
 *   product and client;
 * - `settingsWords`: what the pane says it does, who or what it reaches
 *   before and after, where on Settings it changes, its undo and its one
 *   step, read afresh at each look, so a key changed since filing shows as
 *   it is now;
 * - `settingsWriteMade`: whether the store now holds what the write writes,
 *   which closes the click op done once the approver's browser has sent it.
 *
 * The server never sends the write: only the approver's browser does
 * (`settings-call.ts`).
 */

/** The write as `file_ask` takes it: names the ops manager knows, not ids. */
export interface SettingsWriteInput {
  write: (typeof SETTINGS_WRITES)[number];
  key?: string;
  scope?: "product" | "client";
  todos?: string[];
  jobs?: string[];
  cell?: string | null;
  account?: string;
  models?: Record<string, string>;
  session?: string;
  dial?: "model" | "effort";
  job?: string;
  level?: "all" | "client" | "product";
  value?: string | null;
  pace?: number | null;
  product?: string;
}

/** A Settings click op's chip names afk's own Settings as its platform. */
export const SETTINGS_PLATFORM = "afk Settings";

function need<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(what);
  return value;
}

async function keyOf(input: SettingsWriteInput, productId: string, clientId: string): Promise<{ credential: Credential; scope: "product" | "client"; ownerId: string }> {
  const name = need(input.key, `${input.write} names the key by its variable, as key`).trim();
  const scope = input.scope ?? "product";
  const ownerId = scope === "product" ? productId : clientId;
  const list = scope === "product" ? await listCredentials(productId) : await listClientCredentials(clientId);
  // A live row before a retired one of the same variable (AFK-11740), which the list orders first where it is older.
  const named = list.filter((c) => c.envVar === name);
  const credential = named.find((c) => !c.retiredAt) ?? named[0];
  if (!credential) throw new Error(`no key ${name} on ${scope === "product" ? "this product's" : "the client's"} Credentials card`);
  return { credential, scope, ownerId };
}

/** Resolve the write `file_ask` was handed, on the ops manager's own product and client, or refuse it. */
export async function readSettingsWrite(input: SettingsWriteInput, productId: string): Promise<SettingsWrite> {
  if (!SETTINGS_WRITES.includes(input.write)) throw new Error(`a Settings write is one of ${SETTINGS_WRITES.join(", ")}`);
  const product = need(await getProduct(productId), "no such product");
  const clientId = product.clientId;
  switch (input.write) {
    case "key_reach": {
      if (input.scope === "client") throw new Error("a client's key has no todos: key_reach takes a key on this product's card");
      const { credential } = await keyOf(input, productId, clientId);
      const refs: string[] = [];
      for (const raw of need(input.todos, "key_reach names the todos whose Dos alone the key reaches, as todos (empty for every session of its jobs)")) {
        const todo = await getTodo(raw.trim());
        if (!todo || todo.productId !== productId) throw new Error(`no todo ${raw} on this product`);
        if (!refs.includes(todo.ref)) refs.push(todo.ref);
      }
      return { write: "key_reach", productId, credentialId: credential.id, envVar: credential.envVar, todos: refs };
    }
    case "key_jobs": {
      const { credential, scope, ownerId } = await keyOf(input, productId, clientId);
      const jobs = need(input.jobs, "key_jobs names the jobs the key reaches, as jobs");
      const bad = jobs.find((j) => !isCredentialJob(j));
      if (bad !== undefined || jobs.length === 0) throw new Error(`key_jobs takes at least one job, each a Credentials card's job, not "${bad ?? ""}"`);
      return { write: "key_jobs", scope, ownerId, credentialId: credential.id, envVar: credential.envVar, jobs: [...new Set(jobs)] as CredentialJob[] };
    }
    case "key_removal": {
      const { credential, scope, ownerId } = await keyOf(input, productId, clientId);
      return { write: "key_removal", scope, ownerId, credentialId: credential.id, envVar: credential.envVar };
    }
    case "client_cell": {
      if (input.cell === undefined) throw new Error("client_cell names the cell by name, as cell, or null for none");
      if (input.cell === null) return { write: "client_cell", clientId, cellId: null };
      const cell = (await listCells()).find((c) => c.name === input.cell!.trim() || c.id === input.cell);
      if (!cell) throw new Error(`no cell ${input.cell} joined to this AFK`);
      return { write: "client_cell", clientId, cellId: cell.id };
    }
    case "account_models": {
      const name = need(input.account, "account_models names the account by name, as account").trim();
      const account = (await listAccounts()).find((a) => a.name === name && !a.removedAt);
      if (!account) throw new Error(`no account ${name}`);
      const models = need(input.models, "account_models gives the model map it sets, as models");
      if (Object.values(models).some((v) => typeof v !== "string" || !v.trim())) throw new Error("each model in models maps to a provider's model id");
      return { write: "account_models", accountId: account.id, modelMap: models };
    }
    case "cell_resume": {
      const name = need(input.cell, "cell_resume names the cell by name, as cell").trim();
      const cells = [...(await listCells()), ...(await localCells())];
      const cell = cells.find((c) => c.name === name || c.id === name);
      if (!cell) throw new Error(`no cell ${name}`);
      return { write: "cell_resume", cellId: cell.id };
    }
    case "session_end": {
      const key = need(input.session, "session_end names the session by its id or ref, as session").trim();
      const session = (await getSession(key)) ?? (await getSessionByRef(key));
      // Only a session on this product: one elsewhere, another client's included, is never named here.
      if (!session || (await productOfRow(session)) !== productId) throw new Error(`no session ${key} on this product`);
      return { write: "session_end", sessionId: session.id };
    }
    case "job_dial":
      return await readJobDial(input, productId, clientId);
    case "product_pace":
      return await readPaceWrite(input, productId);
  }
}

async function localCells(): Promise<Cell[]> {
  const local = await localCell();
  return local ? [local] : [];
}

async function cellById(id: string): Promise<Cell | null> {
  return id === LOCAL_CELL_ID ? await localCell() : await getCell(id);
}

/** A job as a sentence names who can use a key: "the ops manager", "every Do". */
function jobWords(job: CredentialJob): string {
  return isSessionJob(job) ? JOB_WHO[job] : CREDENTIAL_JOB_LABEL[job];
}

/** Who can use a key, as rows: its todos by ref where it names any, its jobs otherwise. */
async function usersOf(jobs: readonly CredentialJob[], todoRefs: readonly string[]): Promise<string[]> {
  return todoRefs.length > 0 ? [...todoRefs] : jobs.map(jobWords);
}

/** A key's todos by ref, read in one statement. */
async function refsOf(credential: Credential): Promise<string[]> {
  const todos = await todosByIds(credential.todos);
  return credential.todos.map((id) => todos.get(id)?.ref ?? id);
}

function diff(before: readonly string[], after: readonly string[]): SettingsWords["rows"] {
  return [
    ...before.map((text) => ({ text, change: after.includes(text) ? ("kept" as const) : ("removed" as const) })),
    ...after.filter((t) => !before.includes(t)).map((text) => ({ text, change: "added" as const })),
  ];
}

/** "A", "A and B", "A, B and C". */
function and(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const REF = /^[A-Z][A-Z0-9]*-\d+$/;

function dosOn(refs: readonly string[]): string {
  return `The ${refs.length === 1 ? "Do" : "Dos"} on ${and(refs)}`;
}

const STEP = "Press Approve on this click op: your browser makes the change on afk's Settings.";

const GONE = (what: string): SettingsWords => ({
  effect: `Nothing: ${what} is no longer on afk's Settings.`,
  diffLabel: what,
  rows: [],
  changes: "nothing",
  undo: "Nothing to undo",
  step: STEP,
});

/** What the pane says a write does, from the write and the store as it stands now; `from`, the click op's own product, names a paced product's client where it isn't the same. */
export async function settingsWords(w: SettingsWrite, from?: string): Promise<SettingsWords> {
  switch (w.write) {
    case "product_pace":
      return (await paceWords(w, from, STEP)) ?? GONE("the product");
    case "key_reach":
    case "key_jobs": {
      const credential = await getCredential(w.credentialId);
      if (!credential) return GONE(w.envVar);
      const beforeRefs = await refsOf(credential);
      const before = await usersOf(credential.jobs, beforeRefs);
      const after = w.write === "key_reach" ? await usersOf(w.todos.length > 0 ? ["do"] : credential.jobs, w.todos) : await usersOf(w.jobs, []);
      const added = after.filter((t) => !before.includes(t));
      const removed = before.filter((t) => !after.includes(t));
      const kept = before.filter((t) => after.includes(t));
      // A key naming todos reaches their Dos, by ref; one naming none reaches its jobs, in words.
      const reachWords = (who: string[]) => (who.every((t) => REF.test(t)) ? dosOn(who) : and(who).replace(/^./, (c) => c.toUpperCase()));
      const lines: string[] = [];
      if (added.length > 0) lines.push(`${reachWords(added)} can use ${w.envVar} from afk's Credentials${kept.length > 0 ? `, as ${and(kept)} already can` : ""}.`);
      if (removed.length > 0) lines.push(`${reachWords(removed)} can no longer use ${added.length > 0 ? "it" : w.envVar}.`);
      const where = credential.clientId ? "the client's Credentials" : "Credentials";
      return {
        effect: lines.length > 0 ? lines.join(" ") : `Nothing changes: ${w.envVar} already reaches exactly these.`,
        diffLabel: `Who can use ${w.envVar}`,
        rows: diff(before, after),
        changes: `afk's Settings › ${where} › ${w.envVar}`,
        undo:
          removed.length === 0 && added.length > 0
            ? `Take ${and(added)} off the key's reach`
            : `Set the key's reach back to ${and(before)}`,
        step: STEP,
      };
    }
    case "key_removal": {
      const credential = await getCredential(w.credentialId);
      if (!credential) return GONE(w.envVar);
      const before = await usersOf(credential.jobs, await refsOf(credential));
      return {
        effect: `${w.envVar} leaves afk's Credentials and its file is deleted: no session started from now on gets it, though one already running keeps its copy until it ends.`,
        diffLabel: `Who can use ${w.envVar}`,
        rows: diff(before, []),
        changes: `afk's Settings › ${credential.clientId ? "the client's Credentials" : "Credentials"} › ${w.envVar}`,
        undo: "afk keeps no copy: paste the key again on the Credentials card, from where it was made",
        step: STEP,
      };
    }
    case "client_cell": {
      const client = await getClient(w.clientId);
      if (!client) return GONE("the client");
      const name = async (id: string | null) => (id === null ? "No cell" : ((await getCell(id))?.name ?? id));
      const [from, to] = [await name(client.cellId), await name(w.cellId)];
      return {
        effect:
          client.cellId === w.cellId
            ? `Nothing changes: ${client.name} is already in ${to}.`
            : w.cellId === null
              ? `${client.name} is in no cell: none of its sessions start until it is given one.`
              : `${client.name}'s sessions start in ${to} from now on, not ${from}; its sessions already running stay where they are.`,
        diffLabel: `The cell that runs ${client.name}'s sessions`,
        rows: diff([from], [to]),
        changes: `afk's Settings › ${client.name} › Cell`,
        undo: `Move ${client.name} back to ${from}`,
        step: STEP,
      };
    }
    case "account_models": {
      const account = await getAccount(w.accountId);
      if (!account || account.removedAt) return GONE("the account");
      const line = ([from, to]: [string, string]) => `${from} → ${to}`;
      const before = Object.entries(account.modelMap).map(line);
      const after = Object.entries(w.modelMap).map(line);
      return {
        effect: `Sessions that start on ${account.name} from now on run the models below; a session already running keeps its model.`,
        diffLabel: `The models ${account.name} runs`,
        rows: diff(before, after),
        changes: `afk's Settings › Accounts › ${account.name}`,
        undo: before.length > 0 ? `Set ${account.name}'s models back to ${before.join(", ")}` : `Clear ${account.name}'s models again`,
        step: STEP,
      };
    }
    case "cell_resume": {
      const cell = await cellById(w.cellId);
      if (!cell) return GONE("the cell");
      const paused = cell.pause ? `Paused ${pauseWords(cell.pause.strength)}${cell.pause.by ? `, by ${cell.pause.by}` : ""}` : "Running";
      return {
        effect: cell.pause ? `${cell.name} starts sessions again, and the work waiting for it starts as room allows.` : `Nothing changes: ${cell.name} isn't paused.`,
        diffLabel: cell.name,
        rows: diff([paused], ["Running"]),
        changes: `afk's Settings › Cells › ${cell.name}`,
        undo: `Pause ${cell.name} again from Settings › Cells`,
        step: STEP,
      };
    }
    case "job_dial":
      return await jobDialWords(w);
    case "session_end": {
      const session = await getSession(w.sessionId);
      if (!session) return GONE("the session");
      const live = isLiveStatus(session.status);
      return {
        effect: live
          ? `${session.title} ends now: its turn stops and it lets go of its todo. Its transcript stays.`
          : `Nothing changes: ${session.title} has already ended.`,
        diffLabel: session.title,
        rows: diff([live ? "Running" : "Ended"], ["Ended"]),
        changes: `afk's session ${session.title}`,
        undo: "A message to it on its page starts the same conversation again",
        step: STEP,
      };
    }
  }
}

/** Whether the store now holds what the write writes: the end state that closes its click op done. */
export async function settingsWriteMade(w: SettingsWrite): Promise<boolean> {
  switch (w.write) {
    case "key_reach": {
      const credential = await getCredential(w.credentialId);
      if (!credential) return false;
      const refs = await refsOf(credential);
      return refs.length === w.todos.length && w.todos.every((r) => refs.includes(r));
    }
    case "key_jobs": {
      const credential = await getCredential(w.credentialId);
      return credential !== null && credential.jobs.length === w.jobs.length && w.jobs.every((j) => credential.jobs.includes(j));
    }
    case "key_removal":
      return (await getCredential(w.credentialId)) === null;
    case "client_cell":
      return (await getClient(w.clientId))?.cellId === w.cellId;
    case "account_models": {
      const map = (await getAccount(w.accountId))?.modelMap;
      if (!map) return false;
      const want = Object.entries(w.modelMap);
      return Object.keys(map).length === want.length && want.every(([k, v]) => map[k] === v);
    }
    case "cell_resume": {
      const cell = await cellById(w.cellId);
      return cell !== null && cell.pause === null;
    }
    case "session_end": {
      const session = await getSession(w.sessionId);
      return session !== null && !isLiveStatus(session.status);
    }
    case "job_dial":
      return await jobDialMade(w);
    case "product_pace":
      return await paceMade(w);
  }
}

/* ---------------------------------------------------------------------------
 * One job's dial on Settings › Models (AFK-12463): filed only with a value
 * the Models card at that level offers the job, and worded in the UX
 * manager's words, the job's value before and after with where each comes
 * from, as the card says it (`model-dial-words.ts`).
 * ------------------------------------------------------------------------- */

type JobDial = Extract<SettingsWrite, { write: "job_dial" }>;

/** What an unset model dial runs, as the Models card says it. */
const NO_MODEL = "Claude Code's default";

/** The level `file_ask` names, on the ops manager's own client and product. */
function levelOf(at: SettingsWriteInput["level"], productId: string, clientId: string): ModelLevel {
  if (at === "all") return { kind: "all" };
  return at === "client" ? { kind: "client", id: clientId } : { kind: "product", id: productId };
}

async function readJobDial(input: SettingsWriteInput, productId: string, clientId: string): Promise<JobDial> {
  const dial = input.dial;
  if (dial !== "model" && dial !== "effort") throw new Error("job_dial names the dial, model or effort, as dial");
  const job = input.job?.trim();
  if (!isSessionJob(job)) throw new Error(`job_dial names a job with a row on Settings › Models, as job, not "${job ?? ""}"`);
  if (input.value === undefined) throw new Error("job_dial gives the value it sets, as value, or null to clear the dial so the level inherits again");
  const level = levelOf(input.level, productId, clientId);
  const value = input.value === null ? null : input.value.trim();
  // A clear is always on offer: only a value is checked.
  if (value !== null) offered({ dial, job, value }, await dialAt(level, job));
  return { write: "job_dial", dial, job, level, value };
}

/** A level's row for one job, as the Models card at that level reads it: the rung, the level's account and the catalogue. */
async function dialAt(level: ModelLevel, job: SessionJob): Promise<{ rung: RungReport; account: Account | null; catalogue: ModelInfo[] }> {
  const world = await readPools();
  const catalogue = await listModels(await catalogueAccount(world));
  const scope = level.kind === "all" ? {} : level.kind === "client" ? { clientId: level.id } : { productId: level.id };
  const { jobs, account } = await modelRungs(scope, { world, catalogue });
  return { rung: jobs[job], account, catalogue };
}

function modelName(catalogue: ModelInfo[], id: string): string {
  return catalogue.find((m) => m.value === id || m.resolvedModel === id)?.displayName ?? id;
}

/** Refuse a value the Models card wouldn't offer the job at that level. */
function offered(w: Pick<JobDial, "dial" | "job"> & { value: string }, at: Awaited<ReturnType<typeof dialAt>>): void {
  if (w.dial === "effort") effortOffered(w.job, w.value, at);
  else modelOffered(w.value, at);
}

/** The levels the model the job runs there takes. */
function effortOffered(job: SessionJob, value: string, { rung, catalogue }: Awaited<ReturnType<typeof dialAt>>): void {
  const levels = levelsIn(catalogue, rung.resolved);
  if (isEffortLevel(value) && levels.includes(value)) return;
  const row = MODELS_ROW_LABEL[job];
  if (levels.length > 0) throw new Error(`Settings › Models offers ${row} an effort of ${levels.join(", ")} there, not "${value}"`);
  throw new Error(`${row} runs ${rung.resolved === null ? NO_MODEL : modelName(catalogue, rung.resolved)} there, which takes no effort level`);
}

/** A model in the catalogue, and at a client or a product one the level's account runs. */
function modelOffered(value: string, { account, catalogue }: Awaited<ReturnType<typeof dialAt>>): void {
  if (catalogue.length === 0) throw new Error("afk can't read the model catalogue just now, so it can't tell whether Settings › Models offers that model: file it again later");
  const known = catalogue.find((m) => m.value === value || m.resolvedModel === value);
  if (!known) throw new Error(`Settings › Models offers no model ${value}: it offers ${catalogue.map((m) => m.value).join(", ")}`);
  if (account && providerModelId(account, known.value) === null) throw new Error(`${account.name} can't run ${value}, so Settings › Models doesn't offer it there`);
}

async function jobDialMade(w: JobDial): Promise<boolean> {
  const stored = w.dial === "effort" ? await storedEffort(w.job, w.level) : await storedModel(w.job, w.level);
  return (stored ?? null) === w.value;
}

/** A value and where it comes from. */
interface Sourced {
  value: string | null;
  from: DialSource | null;
}

/** Everything one look at a `job_dial` reads, once. */
interface DialLook {
  w: JobDial;
  levelName: string;
  rung: RungReport;
  catalogue: ModelInfo[];
}

const upper = (text: string) => text.replace(/^./, (c) => c.toUpperCase());

/** "on afk", or nothing at All clients. */
const onLevel = (l: DialLook) => (l.w.level.kind === "all" ? "" : ` on ${l.levelName}`);

/** A value as a row names it: "High", "Auto", "Opus 5.5", "Claude Code's default". */
function valueName(l: DialLook, id: string | null): string {
  if (l.w.dial === "effort") return isEffortLevel(id) ? EFFORT_LABEL[id] : NO_EFFORT_LABEL;
  return id === null ? NO_MODEL : modelName(l.catalogue, id);
}

/** A value in a sentence: "High effort", "Opus 5.5", or the CLI's own pick. */
function valueSaid(l: DialLook, id: string | null): string {
  if (id === null) return l.w.dial === "effort" ? "the effort the Claude Code CLI picks" : NO_MODEL;
  return l.w.dial === "effort" ? `${valueName(l, id)} effort` : valueName(l, id);
}

/** "starts at High effort", "starts on Opus 5.5". */
function startsOn(l: DialLook, id: string | null): string {
  return `starts ${l.w.dial === "effort" ? "at" : "on"} ${valueSaid(l, id)}`;
}

function storedHere(l: DialLook): string | null {
  return l.w.dial === "effort" ? l.rung.storedEffort : l.rung.stored;
}

/** What runs now, its source unsaid where it is the level's own value for the job. */
function before(l: DialLook): Sourced {
  const was = l.w.dial === "effort" ? { value: l.rung.resolvedEffort, from: l.rung.effortFrom } : { value: l.rung.resolved, from: l.rung.from };
  const own = was.from?.level === l.w.level.kind && !was.from.base;
  return own ? { value: was.value, from: null } : was;
}

/** The value written, or for a clear what the level inherits. */
function after(l: DialLook): Sourced {
  if (l.w.value !== null) return { value: l.w.value, from: null };
  return l.w.dial === "effort" ? { value: l.rung.inheritedEffort, from: l.rung.inheritedEffortFrom } : { value: l.rung.inherited, from: l.rung.inheritedFrom };
}

/** What the job takes where it inherits: "takes Max effort from All clients", or the CLI's own pick. */
function takes(l: DialLook, v: Sourced): string {
  return v.value === null ? startsOn(l, null) : `takes ${valueSaid(l, v.value)}${dialSourceTail(v.from, l.w.level.kind)}`;
}

function rowOf(l: DialLook, v: Sourced): string {
  return dialRow(valueName(l, v.value), v.from, l.w.level.kind);
}

function undoOf(l: DialLook): string {
  const whose = `${JOB_WHO[l.w.job]}'s ${l.w.dial}${onLevel(l)}`;
  const stored = storedHere(l);
  if (stored !== null) return `Set ${whose} back to ${valueName(l, stored)}`;
  const was = before(l);
  return `Clear ${whose}, back to ${was.value === null ? valueSaid(l, null) : `${valueName(l, was.value)}${dialSourceTail(was.from, l.w.level.kind)}`}`;
}

/** Where a model write lands on a model that won't take the effort that applies. */
function effortNote(l: DialLook): string {
  const model = l.w.dial === "model" ? l.w.value : null;
  if (model === null || l.catalogue.length === 0) return "";
  const name = valueName(l, model);
  const levels = levelsIn(l.catalogue, model);
  if (levels.length === 0) return `, with no effort level, since ${name} takes none`;
  const applies = l.rung.resolvedEffort;
  return applies && !levels.includes(applies) ? `, at the effort the Claude Code CLI picks, since ${name} takes no ${EFFORT_LABEL[applies]}` : "";
}

/** Nothing changes: the level already stores the value, or already stores none. */
function alreadyEffect(l: DialLook): string {
  const now = l.w.value !== null ? startsOn(l, l.w.value) : takes(l, before(l));
  return `Nothing changes: ${JOB_WHO[l.w.job]}${onLevel(l)} already ${now}.`;
}

/** The value runs already, from a wider level or the level's base. */
function inheritedEffect(l: DialLook): string {
  const { from } = before(l);
  const role = from?.level === "role";
  const tail = `${role ? "" : ","}${dialSourceTail(from, l.w.level.kind)}`;
  const wider = role || !from ? "All clients" : from.name;
  return `${upper(JOB_WHO[l.w.job])}${onLevel(l)} already ${startsOn(l, l.w.value)}${tail}; set${onLevel(l)}, ${valueName(l, l.w.value)} holds there whatever ${wider} sets later.`;
}

const EXCEPT: Record<ModelLevel["kind"], string> = {
  all: ", except where a client or product sets one",
  client: ", except where a product sets one",
  product: "",
};

/** The value changes: set here, or cleared to what the level inherits. */
function changeEffect(l: DialLook): string {
  const was = before(l).value;
  const to = after(l);
  const now = l.w.value !== null ? `${startsOn(l, l.w.value)}${l.w.level.kind === "all" ? " everywhere" : ""}` : takes(l, to);
  const comma = l.w.value === null && to.from?.level === "role" ? "," : "";
  const not = was === null ? valueSaid(l, null) : valueName(l, was);
  return `${upper(JOB_WHO[l.w.job])}${onLevel(l)} ${now}${comma} from now on, not ${not}${EXCEPT[l.w.level.kind]}${effortNote(l)}; a session already running keeps its ${l.w.dial}.`;
}

function effectOf(l: DialLook): string {
  if (storedHere(l) === l.w.value) return alreadyEffect(l);
  if (l.w.value !== null && before(l).value === l.w.value) return inheritedEffect(l);
  return changeEffect(l);
}

async function levelNameOf(level: ModelLevel): Promise<string | undefined> {
  if (level.kind === "all") return "All clients";
  return level.kind === "client" ? (await getClient(level.id))?.name : (await getProduct(level.id))?.name;
}

async function jobDialWords(w: JobDial): Promise<SettingsWords> {
  const levelName = await levelNameOf(w.level);
  if (!levelName) return GONE(w.level.kind === "client" ? "the client" : "the product");
  const { rung, catalogue } = await dialAt(w.level, w.job);
  const l: DialLook = { w, levelName, rung, catalogue };
  const already = storedHere(l) === w.value;
  return {
    effect: effectOf(l),
    diffLabel: `${upper(JOB_WHO[w.job])}'s ${w.dial} ${w.level.kind === "all" ? "at All clients" : `on ${levelName}`}`,
    rows: already ? [{ text: rowOf(l, before(l)), change: "kept" }] : diff([rowOf(l, before(l))], [rowOf(l, after(l))]),
    changes: `afk's Settings › ${w.level.kind === "all" ? "" : `${levelName} › `}Models › ${MODELS_ROW_LABEL[w.job]}`,
    undo: already ? "Nothing to undo" : undoOf(l),
    step: STEP,
  };
}
