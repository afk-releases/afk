import { readFile, rename, mkdir, unlink, writeFile, access } from "node:fs/promises";
import path from "node:path";
import type { Actor } from "./domain/jobs";
import { keepCount, type LeftFile } from "./moved-files-words";
import { readBack, type MovedTo } from "./moved-read-back";
import { SECRETS_DIR } from "./repo-path";
import { log } from "./log";

export type { LeftFile, MovedTo };

/**
 * The files the move into OpenBao left on afk's home (AFK-10955). The boot
 * move (`moveFilesIn`, `openbao-boot.ts`) leaves each file where it was,
 * since deleting production state is a person's act under afk's Ops policy,
 * and names it in `openbao-moved.json`: what it held, when it moved and
 * where in OpenBao it went. Settings at All clients lists each file still
 * there, and an Admin deletes one with a press. The press reads the secret
 * back from OpenBao first and deletes the file only where OpenBao holds the
 * same value, and Audit records it. Nothing deletes a file unasked. While
 * any file is left, the Inbox lists one alert (`moved-files-words.ts`),
 * from the counts kept there, so no read of the Inbox touches the disk. The
 * read-back is `moved-read-back.ts`'s.
 */

/** One file the move left, as the record names it. */
export interface MovedFile {
  file: string;
  /** What it held, in words: "delivery secret hub-deliverer of Acme". */
  what: string;
  /** When its secret first reached OpenBao, as far as the record knows. */
  movedAt: string;
  /** Null for a file a record written before AFK-10955 named alone. */
  to: MovedTo | null;
}

/** The record on disk: `files` and `failed` as `deploy/local/up.sh` reads them (AFK-10249), and `moved` for Settings. */
interface Record_ {
  at: string;
  files: string[];
  failed: string[];
  moved?: MovedFile[];
}

/** What a boot's move hands the record: each file whose secret OpenBao holds, and whether it moved this boot. */
export interface MovedNow {
  file: string;
  what: string;
  to: MovedTo;
  fresh: boolean;
}

/** What the move has left on disk, beside afk's other secrets, naming paths and never a value. */
export function movedRecordFile(dir = SECRETS_DIR): string {
  return path.join(/*turbopackIgnore: true*/ dir, "openbao-moved.json");
}

async function exists(file: string): Promise<boolean> {
  return await access(/*turbopackIgnore: true*/ file).then(
    () => true,
    () => false,
  );
}

async function readRecord(): Promise<Record_ | null> {
  try {
    return JSON.parse(await readFile(/*turbopackIgnore: true*/ movedRecordFile(), "utf8")) as Record_;
  } catch {
    return null;
  }
}

/** Written beside and renamed over, never in place, since `up.sh` reads it from another process. */
async function writeRecord(record: Record_): Promise<void> {
  const file = movedRecordFile();
  await mkdir(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, file);
}

/** Every file the record names, with what it knows of each: a file named before AFK-10955 has no `to`. */
function entriesOf(record: Record_ | null): MovedFile[] {
  if (!record) return [];
  const byFile = new Map((record.moved ?? []).map((m) => [m.file, m]));
  for (const file of record.files ?? []) if (!byFile.has(file)) byFile.set(file, { file, what: "a secret", movedAt: record.at, to: null });
  return [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Write the record of a boot's move: every file whose secret is now in
 * OpenBao, this boot's and every boot's before, with when the move ended
 * and what it could not move. A file named before keeps the time it first
 * moved; one OpenBao already held, with no record of it, takes the record's
 * last time, or this one's.
 */
export async function recordMoved(moved: MovedNow[], failed: string[], at = new Date()): Promise<void> {
  const before = await readRecord();
  const known = new Map(entriesOf(before).map((m) => [m.file, m]));
  for (const m of moved) {
    const prior = known.get(m.file);
    const movedAt = prior && prior.to ? prior.movedAt : m.fresh ? at.toISOString() : (prior?.movedAt ?? at.toISOString());
    known.set(m.file, { file: m.file, what: m.what, movedAt, to: m.to });
  }
  const entries = [...known.values()].sort((a, b) => a.file.localeCompare(b.file));
  await writeRecord({ at: at.toISOString(), files: entries.map((m) => m.file), failed, moved: entries });
  await keepLeft(entries);
}

/** Each of these files still there, with whether its press may delete it. */
async function leftOf(entries: MovedFile[]): Promise<LeftFile[]> {
  const left: LeftFile[] = [];
  for (const entry of entries) {
    if (!(await exists(entry.file))) continue;
    const why = await readBack(entry);
    left.push({ file: entry.file, what: entry.what, movedAt: entry.movedAt, deletable: why === null, why });
  }
  return left;
}

async function keepLeft(entries: MovedFile[]): Promise<void> {
  keepCount(await leftOf(entries));
}

/** Each file the record names that is still there, with whether its press may delete it. */
export async function listLeftFiles(): Promise<LeftFile[]> {
  const left = await leftOf(entriesOf(await readRecord()));
  keepCount(left);
  return left;
}

/** Where a file may have gone in OpenBao, and what it held, by the rows that now name OpenBao. */
export type Candidates = (file: string) => { what: string; to: MovedTo }[];

/**
 * A file a record from before AFK-10955 named alone, given where its
 * secret went (AFK-10955): of the places `candidates` names for it, the
 * one OpenBao holds the file's value at, or else the first, so Settings
 * says the value differs. A file no candidate names stays as it was.
 */
export async function placeOlder(candidates: Candidates): Promise<MovedNow[]> {
  const placed: MovedNow[] = [];
  for (const entry of entriesOf(await readRecord())) {
    if (entry.to || !(await exists(entry.file))) continue;
    const found = candidates(entry.file);
    let pick = found[0];
    for (const c of found) {
      if ((await readBack({ ...entry, to: c.to })) === null) {
        pick = c;
        break;
      }
    }
    if (pick) placed.push({ file: entry.file, what: pick.what, to: pick.to, fresh: false });
  }
  return placed;
}

export class DeleteRefused extends Error {}

/**
 * Delete one file the move left, on an Admin's press: only a file the
 * record names, only once OpenBao holds the same value, and Audit records
 * it as `person`'s. Logs the path, never the value.
 */
export async function deleteLeftFile(file: string, person: Actor): Promise<{ what: string }> {
  const record = await readRecord();
  const entry = entriesOf(record).find((m) => m.file === file);
  if (!entry) throw new DeleteRefused("afk's record of the move into OpenBao names no such file");
  if (!(await exists(file))) throw new DeleteRefused("that file is already gone");
  const why = await readBack(entry);
  if (why) throw new DeleteRefused(`afk won't delete it: ${why}`);
  const { recordDecisionOrThrow } = await import("./approvals");
  await recordDecisionOrThrow({
    person,
    kind: "purge",
    what: `Deleted ${file}, the file that held ${entry.what} before afk moved it into OpenBao, once OpenBao read back the same value`,
    scope: { kind: "all" },
  });
  await unlink(/*turbopackIgnore: true*/ file);
  log.info("openbao-boot", `${person.id} deleted ${file}, whose secret OpenBao holds (${entry.what})`);
  const rest = entriesOf(await readRecord()).filter((m) => m.file !== file);
  await writeRecord({ at: record!.at, files: rest.map((m) => m.file), failed: record!.failed ?? [], moved: rest });
  await keepLeft(rest);
  return { what: entry.what };
}

