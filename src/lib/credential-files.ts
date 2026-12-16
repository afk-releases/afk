import { randomBytes } from "node:crypto";
import { constants, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CREDENTIAL_JOB_LABEL, isCredentialJob, type Credential, type CredentialChange, type CredentialJob, type CredentialReach, type FailedReach, type ReachMove, type SettledRow } from "./domain/credentials";
import { log } from "./log";
import {
  credentialRef,
  isOpenBaoRef,
  kvDelete,
  kvRead,
  kvWrite,
  openBaoConfig,
  refPathForJob,
  serverLogin,
  sessionLogin,
  workingPath,
  type OpenBaoConfig,
} from "./openbao";
import { CREDENTIALS_DIR, repoDirName } from "./repo-path";
import { sessionBaoTokenFile, sessionSecretsDir, startSessionToken } from "./session-secrets";

/**
 * What stands behind a product's or a client's credentials (AFK-438,
 * AFK-607), and the variables a spawn is given from them. `account-token.ts`'s
 * pattern, for a file the session reads itself rather than one afk reads for it.
 *
 * On an afk that is on OpenBao (AFK-643), a credential's row holds a
 * reference rather than a path, `openbao:working/<scope>/products/<id>/{job}/<VAR>#<tag>`
 * (or `clients/<id>`), and its content is written once per job it reaches,
 * where that job's sessions' policy reads it. afk's server writes those and
 * never reads them back: a spawn reads them as the session, writes them into
 * the session's own directory and hands over that path. A row still holding
 * a path (one written before the move, or on an instance with no OpenBao)
 * works as it always did.
 *
 * Content is pasted on the owner's Credentials card, written here at mode 600, and
 * never sent back to a page. A spawn is handed the path, and the tool the
 * session runs (`kubectl`, `fastlane`) opens the file. The one reader in
 * afk itself is the alert poll (AFK-384), which calls a source's API with
 * the key a product's ops manager credential holds (`readCredentialValues`).
 * No database import, for the reason `account-token.ts` gives.
 */

/** The most a pasted credential may be. A kubeconfig or a `.p8` key is a few KB. */
export const MAX_CREDENTIAL_BYTES = 256 * 1024;

/**
 * Variables a credential may not name: the ones afk sets itself and the ones
 * a login shell cannot do without. Overriding any of them would break the
 * spawn or put it on another account.
 */
const RESERVED_VARS = new Set(["PATH", "HOME", "USER", "SHELL", "TMPDIR", "PWD"]);
const RESERVED_PREFIXES = ["CLAUDE_", "ANTHROPIC_", "AFK_"];

/** An environment variable's name, or the reason it cannot be a credential's. */
export function readEnvVar(raw: unknown): { envVar: string } | { error: string } {
  const envVar = typeof raw === "string" ? raw.trim() : "";
  if (!envVar) return { error: "Name the environment variable, e.g. KUBECONFIG." };
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(envVar)) {
    return { error: "A variable name is letters, digits and underscores, not starting with a digit." };
  }
  if (RESERVED_VARS.has(envVar) || RESERVED_PREFIXES.some((p) => envVar.startsWith(p))) {
    return { error: `${envVar} is afk's or the shell's own, so a credential cannot set it.` };
  }
  return { envVar };
}

/**
 * Pasted content, or the reason it cannot be a credential. Kept byte for
 * byte, line breaks and all: a kubeconfig is YAML and a key is PEM, and
 * either may care about its whitespace.
 */
export function readPastedCredential(raw: unknown): { content: string } | { error: string } {
  const content = typeof raw === "string" ? raw : "";
  if (!content.trim()) return { error: "Paste the file's contents." };
  if (Buffer.byteLength(content) > MAX_CREDENTIAL_BYTES) {
    return { error: "That is larger than a credential file should be (256 KB)." };
  }
  return { content };
}

/**
 * Write a new credential to `<dir>/<owner-slug>/<var>`, mode 600, and
 * return the path. Never overwrites: a name already taken gets `-2`, `-3`,
 * so two credentials on one variable (one for Do, one for the ops manager)
 * each have a file.
 */
export function writeNewCredential(
  ownerName: string,
  envVar: string,
  content: string,
  dir: string = CREDENTIALS_DIR,
): string {
  const home = path.join(/*turbopackIgnore: true*/ dir, repoDirName(ownerName) || "product");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const base = repoDirName(envVar) || "credential";
  for (let n = 1; ; n++) {
    const file = path.join(/*turbopackIgnore: true*/ home, n === 1 ? base : `${base}-${n}`);
    try {
      // `wx`: fail rather than open a file that is already there.
      writeFileSync(file, content, { flag: "wx", mode: 0o600 });
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * Replace a credential's file in place, beside it and renamed over it, so a
 * spawn checking it at the same moment sees the old file or the new one.
 */
export function replaceCredential(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const next = `${filePath}.next`;
  writeFileSync(next, content, { mode: 0o600 });
  renameSync(next, filePath);
}

/**
 * The variables a spawn is given: each credential's `envVar`, set to its
 * file's path. Checked at every spawn and never cached.
 *
 * Throws, naming the variable, the job and the file, when a file is missing,
 * unreadable or empty. There is no fallback to whatever the login shell
 * carries: a fence that quietly falls back to the ambient credential is no
 * fence.
 */
export async function credentialEnv(
  productName: string,
  job: CredentialJob,
  credentials: Credential[],
): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const credential of credentials) {
    let problem: string | null = null;
    try {
      // Through `node:fs/promises`: the credentials dir is on a hub's shared volume (AFK-14253).
      await access(/*turbopackIgnore: true*/ credential.filePath, constants.R_OK);
      if ((await stat(/*turbopackIgnore: true*/ credential.filePath)).size === 0) problem = "empty";
    } catch (e) {
      problem = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    }
    if (problem) {
      throw new Error(
        `${productName}'s ${credential.envVar} credential for ${CREDENTIAL_JOB_LABEL[job]} could not be read ` +
          `from ${credential.filePath} (${problem}). Replace it under Credentials, on ` +
          (credential.clientId ? `${productName}'s client's page.` : `${productName}'s Overview.`),
      );
    }
    env[credential.envVar] = credential.filePath;
  }
  return env;
}

/**
 * What afk reads for itself rather than hands a spawn (AFK-384): each
 * credential's `envVar`, set to its file's contents with surrounding
 * whitespace trimmed, since a pasted API key often carries a newline.
 *
 * Throws, naming the variable and the file, when one cannot be read or is
 * blank, for the reason `credentialEnv` gives: a key that is set but broken
 * must read as broken, not as absent.
 */
export async function readCredentialValues(credentials: Credential[]): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const credential of credentials) {
    let value: string;
    try {
      value = (await readFile(/*turbopackIgnore: true*/ credential.filePath, "utf8")).trim();
    } catch (e) {
      throw new Error(
        `the ${credential.envVar} credential could not be read from ${credential.filePath} ` +
          `(${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`,
      );
    }
    if (!value) throw new Error(`the ${credential.envVar} credential at ${credential.filePath} is empty`);
    values[credential.envVar] = value;
  }
  return values;
}

/**
 * The path segment a todo's copy of a credential takes where a job's would
 * (AFK-1780). A session's OpenBao token reads its own job's segment only, so
 * no Do's own token reads a copy kept for a todo: afk reads it at spawn, as
 * that todo's identity, for the Do on it.
 */
export function todoCopy(todoId: string): string {
  return `todo-${todoId}`;
}

/** Where a credential's copies sit in OpenBao: one per todo it names, else one per job it reaches. */
export function credentialCopies(credential: Pick<Credential, "jobs" | "todos">): string[] {
  return credential.todos.length > 0 ? credential.todos.map(todoCopy) : [...credential.jobs];
}

/** Which copy a session of `job` is handed: its own job's, or for one naming todos, any todo's (they hold the same). */
function copyFor(credential: Pick<Credential, "jobs" | "todos">, job: string): string {
  return credential.todos.length > 0 ? todoCopy(credential.todos[0]) : job;
}

/** Who a credential belongs to, as its row says. */
function ownerOf(credential: Pick<Credential, "productId" | "clientId">): { productId: string } | { clientId: string } {
  return credential.productId ? { productId: credential.productId } : { clientId: credential.clientId! };
}

/**
 * Add a credential: its row through `create`, and its content where this
 * instance keeps them. A file is written first and removed if the row is
 * refused, as before. In OpenBao the content is staged first (AFK-12591),
 * then the row goes, recording the add and its staged copy: a refused row
 * (the variable already reaches one of those jobs, or another write of it is
 * under way) means its path is another credential's, which must not be
 * written over. A row whose content then cannot be written is taken out again
 * through `remove`; one a restart cuts is finished from the staged copy
 * (`finishCredentialChange`). `end` clears the record once the copies are in.
 */
export async function addCredential(opts: {
  owner: { productId: string } | { clientId: string };
  ownerName: string;
  envVar: string;
  jobs: CredentialJob[];
  content: string;
  dir?: string;
  create: (filePath: string, change?: CredentialChange) => Promise<Credential>;
  remove: (id: string) => Promise<unknown>;
  end: (id: string, at: string) => Promise<unknown>;
}): Promise<Credential> {
  const config = openBaoConfig();
  if (!config) {
    const filePath = writeNewCredential(opts.ownerName, opts.envVar, opts.content, opts.dir);
    try {
      return await opts.create(filePath);
    } catch (err) {
      rmSync(filePath, { force: true });
      throw err;
    }
  }
  const ref = credentialRef(config.scope, opts.owner, opts.envVar, refTag());
  const staged = await stageContent(ref, opts.content);
  let credential: Credential;
  try {
    credential = await opts.create(ref, { kind: "add", staged });
  } catch (err) {
    await dropStaged(ref, staged);
    throw err;
  }
  try {
    const token = await serverLogin(config);
    for (const copy of credentialCopies(credential)) {
      await kvWrite(token, "working", workingPath(config.scope, opts.owner, copy, opts.envVar), { value: opts.content }, config);
    }
  } catch (err) {
    await opts.remove(credential.id);
    await dropStaged(ref, staged);
    throw err;
  }
  await closeChange(credential, staged, opts.end);
  return credential;
}

/**
 * Where a write's new content waits until its copies hold it (AFK-12591): a
 * segment of the row's path named after no job and no todo, so no session's
 * token reads it and only afk's server, as that segment's own identity, does.
 */
function stagedCopy(): string {
  return `change-${randomBytes(4).toString("hex")}`;
}

/** Stage `content` beside the copies `ref` names: the segment it went to. */
async function stageContent(ref: string, content: string): Promise<string> {
  const config = needConfig({ filePath: ref });
  const staged = stagedCopy();
  await kvWrite(await serverLogin(config), "working", refPathForJob(ref, staged), { value: content }, config);
  return staged;
}

/** Delete a staged copy whose write ended or was refused; one that won't go is logged and left. */
async function dropStaged(ref: string, staged: string | undefined): Promise<void> {
  if (!staged) return;
  const config = needConfig({ filePath: ref });
  await kvDelete(await serverLogin(config), "working", refPathForJob(ref, staged), config).catch((e) =>
    log.error("credentials", `the staged copy ${staged} of ${ref} could not be removed`, e),
  );
}

/**
 * A write whose copies followed: its staged copy goes, then the record on the
 * row, so its variable is free again. A failure here leaves the record for
 * the tick, which finds the copies in place (`finishCredentialChange`).
 */
async function closeChange(row: Credential, staged: string | undefined, end: (id: string, at: string) => Promise<unknown>): Promise<void> {
  try {
    if (staged) {
      const config = needConfig(row);
      await kvDelete(await serverLogin(config), "working", refPathForJob(row.filePath, staged), config);
    }
    if (row.change) await end(row.id, row.change.at);
  } catch (e) {
    log.error("credentials", `${row.envVar}'s write on row ${row.id} could not be closed, so the next tick past its bound finishes it`, e);
  }
}

/** What tells one row's reference from another's of the same variable (AFK-4005). */
export function refTag(): string {
  return randomBytes(4).toString("hex");
}

/**
 * Replace a credential's content in place, keeping its row: its file, or
 * each job's copy. In OpenBao the content is staged and the row takes its
 * variable first (AFK-12591), refused in `ReachMoved`'s words where another
 * write of it is under way; a write of the copies that fails or is cut leaves
 * the record, and the tick finishes it from the staged copy.
 */
export async function replaceCredentialContent(
  credential: Credential,
  content: string,
  rows: { claim: (change: CredentialChange) => Promise<ReachMove>; end: (id: string, at: string) => Promise<unknown> },
): Promise<void> {
  if (!isOpenBaoRef(credential.filePath)) return replaceCredential(credential.filePath, content);
  const staged = await stageContent(credential.filePath, content);
  const taken = await rows.claim({ kind: "move", from: reachOf(credential), staged }).catch(async (err) => {
    await dropStaged(credential.filePath, staged);
    throw err;
  });
  if (!("moved" in taken)) {
    await dropStaged(credential.filePath, staged);
    throw new ReachMoved(credential, taken.held);
  }
  const row = taken.moved;
  const config = needConfig(row);
  const token = await serverLogin(config);
  for (const copy of credentialCopies(row)) await kvWrite(token, "working", refPathForJob(row.filePath, copy), { value: content }, config);
  await closeChange(row, staged, rows.end);
}

/**
 * Remove a credential and what stands behind it (AFK-12591): the row takes
 * its variable for the Remove first, retired in the same write so it reaches
 * nothing, then its copies go, then the row. Refused in `ReachMoved`'s words
 * where another write of the variable is under way. Copies that won't go
 * leave the row retired and its Remove recorded, which the tick finishes.
 */
export async function removeCredentialRow(
  credential: Credential,
  rows: { claim: (change: CredentialChange) => Promise<ReachMove>; remove: (id: string, at: string) => Promise<unknown> },
): Promise<void> {
  const taken = await rows.claim({ kind: "remove" });
  if (!("moved" in taken)) throw new ReachMoved(credential, taken.held);
  await discardCredentialContent(taken.moved);
  await rows.remove(credential.id, taken.moved.change!.at);
}

/** Remove what stands behind a credential whose row is gone (or never made it). */
export async function discardCredentialContent(credential: Pick<Credential, "filePath" | "jobs" | "todos">): Promise<void> {
  if (!isOpenBaoRef(credential.filePath)) {
    await rm(credential.filePath, { force: true });
    return;
  }
  const config = needConfig(credential);
  const token = await serverLogin(config);
  for (const copy of credentialCopies(credential)) await kvDelete(token, "working", refPathForJob(credential.filePath, copy), config);
}

/**
 * A credential's jobs or todos changed: copy its content to each job or todo
 * it now reaches and remove it from each it no longer does
 * (`credentialCopies`). afk's server cannot read working secrets, so it
 * reads the content as a session of a job (or todo) that already had it. A
 * file needs nothing: one file serves every job.
 */
export async function moveCredentialJobs(before: Credential, after: Pick<Credential, "jobs" | "todos">, done?: CopyMoves): Promise<void> {
  if (!isOpenBaoRef(before.filePath)) return;
  const was = credentialCopies(before);
  const now = credentialCopies(after);
  const added = now.filter((c) => !was.includes(c));
  const removed = was.filter((c) => !now.includes(c));
  if (added.length === 0 && removed.length === 0) return;
  const config = needConfig(before);
  const token = await serverLogin(config);
  if (added.length > 0) {
    const content = await readAsJob(config, before, before.jobs[0]);
    for (const copy of added) {
      await kvWrite(token, "working", refPathForJob(before.filePath, copy), { value: content }, config);
      done?.written.add(copy);
    }
  }
  for (const copy of removed) {
    await kvDelete(token, "working", refPathForJob(before.filePath, copy), config);
    done?.deleted.add(copy);
  }
}

/** What a move of copies did before it stopped (AFK-12590): the copies it wrote and those it deleted. */
interface CopyMoves {
  written: Set<string>;
  deleted: Set<string>;
}

/**
 * Change what a credential reaches, and with `content` its content too
 * (AFK-2102): the row first, through `move`, then the copies it no longer
 * reaches are removed, and only then is `content` written, into the copies
 * it now reaches alone. So a key meant for one todo is never written where
 * every Do of the product reads it, even for a moment. Without `content` the
 * copies follow as `moveCredentialJobs` moves them.
 *
 * `move` is `moveCredentialReach` on the row: it applies only where the row
 * still holds the reach it was read at, so the change refuses (`ReachMoved`)
 * where the row moved since `credential` was read (AFK-12112). Where
 * anything after the row fails, `settle` (`settleCredentialReach`) puts the
 * row where `settledReach` says under its lock, as it then is: back as it
 * was, less what a todo's close or the change's own deletes took off it, or
 * as another change made meanwhile left it, less the todos this change
 * added and never wrote (AFK-12590). Then each copy the change touched that
 * neither the settled row nor another row of its variable names is removed;
 * one that won't go is logged and left.
 *
 * The same write records the change on the row (AFK-12591), which holds
 * every other write of the variable off until `end` clears it once the
 * copies follow, or the settle does; `content` is staged first, where no
 * session reads it, so the tick can finish a change a restart cuts.
 */
export async function narrowCredential(opts: {
  credential: Credential;
  jobs: CredentialJob[];
  todos?: string[];
  content?: string;
  move: (from: CredentialReach, to: CredentialReach, change: CredentialChange) => Promise<ReachMove>;
  settle: (failed: FailedReach) => Promise<SettledRow>;
  end: (id: string, at: string) => Promise<unknown>;
}): Promise<Credential> {
  const before = opts.credential;
  const staged = opts.content !== undefined && isOpenBaoRef(before.filePath) ? await stageContent(before.filePath, opts.content) : undefined;
  const change: CredentialChange = { kind: "move", from: reachOf(before), ...(staged ? { staged } : {}) };
  const moved = await opts.move(reachOf(before), { jobs: opts.jobs, todos: opts.todos ?? before.todos, retiredAt: null }, change).catch(async (err) => {
    await dropStaged(before.filePath, staged);
    throw err;
  });
  if (!("moved" in moved)) {
    await dropStaged(before.filePath, staged);
    throw new ReachMoved(before, moved.held);
  }
  const after = moved.moved;
  const done: CopyMoves = { written: new Set(), deleted: new Set() };
  try {
    if (opts.content === undefined) await moveCredentialJobs(before, after, done);
    else await replaceCredentialCopies(before, after, opts.content, done);
  } catch (err) {
    await settleFailedChange(before, after, done, opts.settle).catch((e) => log.error("credentials", `${before.envVar}'s row could not be settled after its change of reach failed`, e));
    await dropStaged(before.filePath, staged);
    throw err;
  }
  await closeChange(after, staged, opts.end);
  return after;
}

/** Settle the row of a failed change, then remove each copy the change touched that no row of its variable names. */
async function settleFailedChange(before: Credential, after: Credential, done: CopyMoves, settle: (failed: FailedReach) => Promise<SettledRow>): Promise<void> {
  const was = credentialCopies(before);
  const now = credentialCopies(after);
  const added = now.filter((c) => !was.includes(c));
  const deleted = [...done.deleted];
  const settled = await settle({
    of: before,
    before: reachOf(before),
    after: reachOf(after),
    deleted: { jobs: deleted.filter(isCredentialJob), todos: deleted.flatMap(todoOfCopy) },
    unwritten: added.filter((c) => !done.written.has(c)).flatMap(todoOfCopy),
  });
  if (!isOpenBaoRef(before.filePath)) return;
  // The settled row's copies, and any another row of its variable keeps at the same path.
  const named = [settled.row, ...settled.others].flatMap((c) => (c ? credentialCopies(c) : []));
  const left = [...added, ...was.filter((c) => !now.includes(c))].filter((c) => !done.deleted.has(c) && !named.includes(c));
  if (left.length === 0) return;
  const config = needConfig(before);
  const token = await serverLogin(config);
  for (const copy of left) {
    await kvDelete(token, "working", refPathForJob(before.filePath, copy), config).catch((e) =>
      log.error("credentials", `${before.envVar}'s copy for ${copy} (row ${before.id}) could not be removed after its change of reach failed, and no row names it`, e),
    );
  }
}

/** The todo a copy is kept for, as `todoCopy` names it: none for a job's. */
function todoOfCopy(copy: string): string[] {
  return copy.startsWith("todo-") ? [copy.slice("todo-".length)] : [];
}

function reachOf(c: Credential): CredentialReach {
  return { jobs: c.jobs, todos: c.todos, retiredAt: c.retiredAt };
}

/** A change of reach refused because the row moved after it was read (AFK-12112): `now` is the row as it is, null where it is gone. */
export class ReachMoved extends Error {
  constructor(
    readonly was: Credential,
    readonly now: Credential | null,
  ) {
    super(
      now
        ? `${was.envVar}'s row changed while this change was made, so nothing was changed: reload the Credentials card and change it again.`
        : `${was.envVar}'s row went from the Credentials card while this change was made.`,
    );
  }
}

/** Remove the copies `before` reaches and `after` does not, then write `content` into each `after` reaches. */
async function replaceCredentialCopies(before: Credential, after: Pick<Credential, "jobs" | "todos">, content: string, done: CopyMoves): Promise<void> {
  if (!isOpenBaoRef(before.filePath)) return replaceCredential(before.filePath, content);
  const now = credentialCopies(after);
  const config = needConfig(before);
  const token = await serverLogin(config);
  for (const copy of credentialCopies(before).filter((c) => !now.includes(c))) {
    await kvDelete(token, "working", refPathForJob(before.filePath, copy), config);
    done.deleted.add(copy);
  }
  for (const copy of now) {
    await kvWrite(token, "working", refPathForJob(before.filePath, copy), { value: content }, config);
    done.written.add(copy);
  }
}

/**
 * Finish a write of a row and its copies that a restart cut (AFK-12591),
 * from what the row records, for the tick that took it over past its bound:
 * every other write of the variable is held off while it runs, and `rows` is
 * the variable's rows on the row's owner as read after the takeover. A Remove
 * discards the row's copies, and the row goes after (`"remove"`). A write
 * with new content writes each copy the row names from its staged copy,
 * reading each back equal, then deletes the copies of the reach it moved from
 * that no row names, which held the key it replaced, then the staged copy. A
 * change of reach alone writes each copy the row names that is missing from a
 * copy of the reach it moved from, reading it back equal, and deletes a copy
 * of that reach no row names only where a copy the row names reads the same.
 * Anything that fails throws, and the row is left for the next tick.
 */
export async function finishCredentialChange(row: Credential, rows: Credential[]): Promise<"end" | "remove"> {
  const what = row.change?.what;
  if (what?.kind === "remove") {
    await discardCredentialContent(row);
    return "remove";
  }
  if (!what || !isOpenBaoRef(row.filePath)) return "end";
  const named = new Set(rows.flatMap((r) => credentialCopies(r)));
  const old = what.kind === "move" ? credentialCopies(what.from).filter((c) => !named.has(c)) : [];
  const copies = new CopyReader(row);
  if (what.staged) await finishFromStaged(copies, credentialCopies(row), old, what.staged);
  else if (what.kind === "move") await finishFromOld(copies, credentialCopies(row), credentialCopies(what.from), old);
  return "end";
}

/** Each copy the row names written from the staged copy and read back, then the replaced key's copies no row names, then the staged one. */
async function finishFromStaged(copies: CopyReader, now: string[], old: string[], staged: string): Promise<void> {
  const content = await copies.read(staged);
  // Gone, the copies were written before a cut that came after its delete.
  if (content !== null) for (const copy of now) await copies.writeChecked(copy, content);
  for (const copy of old) await copies.delete(copy);
  await copies.delete(staged);
}

/** Each missing copy the row names written from a copy of the reach it moved from, then each of `old`, that reach's copies no row names, that a named copy holds too. */
async function finishFromOld(copies: CopyReader, now: string[], from: string[], old: string[]): Promise<void> {
  const key = await copies.first([...from, ...now]);
  if (key === null) return;
  const held = await copies.fill(now, key);
  for (const copy of old) {
    const value = await copies.read(copy);
    if (value !== null && held.has(value)) await copies.delete(copy);
  }
}

/** One row's copies, each read as its own segment's identity, as `readAsJob` reads a todo's, and written and deleted as afk's server. */
class CopyReader {
  private config: OpenBaoConfig;
  constructor(private row: Credential) {
    this.config = needConfig(row);
  }

  private path(copy: string): string {
    return refPathForJob(this.row.filePath, copy);
  }

  /** A copy's content, or null where it is gone. */
  async read(copy: string): Promise<string | null> {
    const owner = ownerOf(this.row);
    const { token } = await sessionLogin(
      { sub: "afk-server", productId: "productId" in owner ? owner.productId : "", clientId: "clientId" in owner ? owner.clientId : "", job: copy },
      this.config,
    );
    return (await kvRead(token, "working", this.path(copy), this.config))?.value ?? null;
  }

  /** The first of `copies` that holds anything. */
  async first(copies: string[]): Promise<string | null> {
    for (const copy of copies) {
      const value = await this.read(copy);
      if (value !== null) return value;
    }
    return null;
  }

  /** Write `key` into each of `copies` that is missing, read back: what the copies then hold. */
  async fill(copies: string[], key: string): Promise<Set<string>> {
    const held = new Set<string>();
    for (const copy of copies) {
      const value = await this.read(copy);
      if (value === null) await this.writeChecked(copy, key);
      held.add(value ?? key);
    }
    return held;
  }

  /** Write `content` into a copy, and throw unless it reads back the same. */
  async writeChecked(copy: string, content: string): Promise<void> {
    await kvWrite(await serverLogin(this.config), "working", this.path(copy), { value: content }, this.config);
    if ((await this.read(copy)) !== content) throw new Error(`${this.row.envVar}'s copy for ${copy} (row ${this.row.id}) did not read back as written`);
  }

  async delete(copy: string): Promise<void> {
    await kvDelete(await serverLogin(this.config), "working", this.path(copy), this.config);
  }
}

function needConfig(credential: Pick<Credential, "filePath">): OpenBaoConfig {
  const config = openBaoConfig();
  if (!config) throw new Error(`${credential.filePath} is in OpenBao, and this afk is not on OpenBao`);
  return config;
}

/**
 * One credential's content for `job`, read with a session identity of that
 * job. One naming todos is read from a todo's copy, as that todo's identity:
 * `token`, a job's, cannot read it, so it is not used.
 */
async function readAsJob(config: OpenBaoConfig, credential: Credential, job: string, token?: string): Promise<string> {
  const owner = ownerOf(credential);
  const copy = copyFor(credential, job);
  const as =
    (copy === job ? token : undefined) ??
    (
      await sessionLogin(
        {
          sub: "afk-server",
          productId: "productId" in owner ? owner.productId : "",
          clientId: "clientId" in owner ? owner.clientId : "",
          job: copy,
        },
        config,
      )
    ).token;
  const data = await kvRead(as, "working", refPathForJob(credential.filePath, copy), config);
  if (!data?.value) throw new Error(`the ${credential.envVar} credential is not in OpenBao (${credential.filePath})`);
  return data.value;
}

/**
 * What a session is handed at spawn (AFK-438, AFK-643). A credential held
 * as a file is checked as `credentialEnv` checks it, and handed by a copy in
 * the session's own directory (AFK-1933, AFK-2282). On
 * an afk on OpenBao, the session also gets a token of its own, scoped to its
 * product's and client's working secrets for its job, at `BAO_ADDR`; afk
 * reads each referenced credential with that token, writes it into the
 * session's own directory at mode 600, and hands that path over in the
 * credential's variable. The token is handed by path too, as
 * `BAO_TOKEN_FILE`, never in the environment, where `ps -E` in any session
 * would print it (AFK-859). A spawn whose credential cannot be read
 * fails, naming it, for the reason `credentialEnv` gives.
 */
export async function sessionCredentialFiles(opts: {
  sessionId: string;
  productId: string;
  clientId: string;
  productName: string;
  job: CredentialJob;
  credentials: Credential[];
}): Promise<Record<string, string>> {
  const files = opts.credentials.filter((c) => !isOpenBaoRef(c.filePath));
  const refs = opts.credentials.filter((c) => isOpenBaoRef(c.filePath));
  const env = await credentialEnv(opts.productName, opts.job, files);
  // A credential held as a file is copied into the session's own directory,
  // as one read from OpenBao is: a cell's pod is handed that directory and
  // nothing else of the hub's disk (AFK-1933). Only what was handed is
  // copied: the session's job's, on its product.
  if (files.length > 0) {
    const own = path.join(/*turbopackIgnore: true*/ sessionSecretsDir(opts.sessionId), "credentials");
    await mkdir(own, { recursive: true, mode: 0o700 });
    for (const credential of files) {
      const file = path.join(/*turbopackIgnore: true*/ own, repoDirName(credential.envVar) || "credential");
      await writeFile(file, await readFile(/*turbopackIgnore: true*/ credential.filePath), { mode: 0o600 });
      env[credential.envVar] = file;
    }
  }
  const config = openBaoConfig();
  if (!config) {
    if (refs.length > 0) throw new Error(`${opts.productName}'s credentials are in OpenBao, and this afk is not on OpenBao`);
    return env;
  }
  const token = await startSessionToken(opts.sessionId, {
    sub: opts.sessionId,
    productId: opts.productId,
    clientId: opts.clientId,
    job: opts.job,
  });
  const dir = path.join(/*turbopackIgnore: true*/ sessionSecretsDir(opts.sessionId), "credentials");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const credential of refs) {
    let content: string;
    try {
      content = await readAsJob(config, credential, opts.job, token);
    } catch (e) {
      throw new Error(
        `${opts.productName}'s ${credential.envVar} credential for ${CREDENTIAL_JOB_LABEL[opts.job]} could not be read ` +
          `from OpenBao (${(e as Error).message}). Replace it under Credentials, on ` +
          (credential.clientId ? `${opts.productName}'s client's page.` : `${opts.productName}'s Overview.`),
      );
    }
    const file = path.join(/*turbopackIgnore: true*/ dir, repoDirName(credential.envVar) || "credential");
    await writeFile(file, content, { mode: 0o600 });
    env[credential.envVar] = file;
  }
  return { ...env, BAO_ADDR: config.addr, BAO_TOKEN_FILE: sessionBaoTokenFile(opts.sessionId) };
}

/**
 * The variables a spawn handed from its client's own rows (AFK-12674):
 * dispatch swaps the pod's copy of each by this, never by the rows as they
 * stand by then, which may since have been retired or given a product's
 * row of the same variable.
 */
export function clientHandedVars(credentials: Credential[]): string[] {
  return credentials.filter((c) => c.clientId).map((c) => c.envVar);
}

/**
 * `readCredentialValues` for credentials that may be held in OpenBao: afk
 * reads them as a session of `job` on the owner's product would.
 */
export async function readCredentialValuesAsJob(
  credentials: Credential[],
  identity: { productId: string; clientId: string; job: CredentialJob },
): Promise<Record<string, string>> {
  const values = await readCredentialValues(credentials.filter((c) => !isOpenBaoRef(c.filePath)));
  const refs = credentials.filter((c) => isOpenBaoRef(c.filePath));
  if (refs.length === 0) return values;
  const config = needConfig(refs[0]);
  const { token } = await sessionLogin({ sub: `afk-server:${identity.job}`, ...identity }, config);
  for (const credential of refs) {
    const value = (await readAsJob(config, credential, identity.job, token)).trim();
    if (!value) throw new Error(`the ${credential.envVar} credential in OpenBao is empty`);
    values[credential.envVar] = value;
  }
  return values;
}
