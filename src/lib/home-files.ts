import { stat } from "node:fs/promises";
import path from "node:path";
import { transcriptPath } from "./cells/transcripts";
import { bareRepoPath } from "./git-remote";
import { log } from "./log";
import { AFK_HOME, clipPath, journeyClipPath, productRepoPath, stillPath } from "./repo-path";
import type { HomeFileRows } from "./store/home-files";

/**
 * Whether the files afk-pg's rows name under `AFK_HOME` are there (AFK-4950).
 *
 * The store and the home volume move by separate routes: afk-pg by its
 * backups, the volume by an export, a snapshot or by hand. On 30 Oct 2026 the
 * switch to the hub carried the rows of 7 journey clips, 130 demo clips and 2
 * stills but not the files, and nothing said so for five days. So the server,
 * the one process that reads both, lists every file a row names, by kind,
 * looks for each once at boot, and logs one line of counts. A missing file is
 * warned of by its kind and its row's id, never a title or contents, and a
 * credential's or an account's key is looked for, never opened.
 */

export const HOME_FILE_KINDS = [
  "journey clips",
  "journey casts",
  "journey HARs",
  "demo clips",
  "stills",
  "transcripts",
  "git remote",
  "checkouts",
  "credential files",
  "account keys",
] as const;
export type HomeFileKind = (typeof HOME_FILE_KINDS)[number];

/** A file or directory a row names: its kind, the row's id, and where it should be. */
export interface HomeFile {
  kind: HomeFileKind;
  id: string;
  path: string;
}

/** Each kind's count, and the ids of the rows whose file is missing. */
export type HomeFilesReport = Record<HomeFileKind, { present: number; missing: string[] }>;

/** How many missing rows' ids a warning names, past which it says how many more: one line stays readable in the hub's log. */
export const MISSING_IDS_NAMED = 50;

/** A path under `home`, where a row keeps one: a credential or a key in OpenBao, or kept elsewhere, is not the volume's. */
function underHome(p: string, home: string): boolean {
  if (!path.isAbsolute(p)) return false;
  const rel = path.relative(path.resolve(home), path.resolve(p));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Every file the rows name under `AFK_HOME`, by kind. */
export function namedFiles(rows: HomeFileRows, home: string = AFK_HOME): HomeFile[] {
  const files: HomeFile[] = [];
  for (const r of rows.recordings) {
    if (r.file) files.push({ kind: "journey clips", id: r.id, path: journeyClipPath(r.journeyId, r.file) });
    if (r.castFile) files.push({ kind: "journey casts", id: r.id, path: journeyClipPath(r.journeyId, r.castFile) });
    if (r.harFile) files.push({ kind: "journey HARs", id: r.id, path: journeyClipPath(r.journeyId, r.harFile) });
  }
  for (const s of rows.slides) files.push({ kind: "demo clips", id: s.id, path: clipPath(s.deckId, s.file) });
  for (const s of rows.stills) files.push({ kind: "stills", id: s.id, path: stillPath(s.file) });
  for (const t of rows.transcripts) {
    let p: string;
    try {
      p = transcriptPath(t.id, t.cliSessionId);
    } catch {
      continue; // An id the hub never keeps a transcript under.
    }
    files.push({ kind: "transcripts", id: t.id, path: p });
  }
  for (const r of rows.repos) {
    files.push({ kind: "git remote", id: r.id, path: path.join(/*turbopackIgnore: true*/ bareRepoPath(r.slug, r.name), "HEAD") });
    files.push({ kind: "checkouts", id: r.id, path: path.join(/*turbopackIgnore: true*/ productRepoPath(r.slug, r.name), ".git") });
  }
  for (const c of rows.credentials) if (underHome(c.path, home)) files.push({ kind: "credential files", id: c.id, path: c.path });
  for (const a of rows.accounts) if (underHome(a.path, home)) files.push({ kind: "account keys", id: a.id, path: a.path });
  return files;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(/*turbopackIgnore: true*/ p);
    return true;
  } catch {
    return false;
  }
}

/**
 * How many paths are looked for at once. Each stat takes one of libuv's four
 * threads (UV_THREADPOOL_SIZE is set nowhere), which Next's gzip of answers,
 * every other fs call and `dns.lookup` share: two leave half the pool free for
 * them, and the walk only takes longer.
 */
const AT_ONCE = 2;

/** Looks for each file the rows name, and counts what is there by kind. */
export async function checkHomeFiles(rows: HomeFileRows, home: string = AFK_HOME, there: (p: string) => Promise<boolean> = exists): Promise<HomeFilesReport> {
  const report = Object.fromEntries(HOME_FILE_KINDS.map((k) => [k, { present: 0, missing: [] as string[] }])) as HomeFilesReport;
  const files = namedFiles(rows, home);
  for (let i = 0; i < files.length; i += AT_ONCE) {
    const batch = files.slice(i, i + AT_ONCE);
    const found = await Promise.all(batch.map((f) => there(f.path)));
    batch.forEach((f, j) => {
      if (found[j]) report[f.kind].present++;
      else report[f.kind].missing.push(f.id);
    });
  }
  return report;
}

/** The one line of counts the boot logs. */
export function countsLine(report: HomeFilesReport): string {
  return `files the store names under the home: ${HOME_FILE_KINDS.map((k) => `${k} ${report[k].present} present, ${report[k].missing.length} missing`).join("; ")}`;
}

/** A warning for each kind with files missing, naming at most {@link MISSING_IDS_NAMED} rows. */
export function missingLines(report: HomeFilesReport): string[] {
  return HOME_FILE_KINDS.filter((k) => report[k].missing.length).map((k) => {
    const ids = report[k].missing;
    const more = ids.length - MISSING_IDS_NAMED;
    return `${ids.length} ${k} missing from the home, by row id: ${ids.slice(0, MISSING_IDS_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  });
}

/** The boot's look (AFK-4950): the counts line, then a warning for each kind with files missing. */
export async function logHomeFiles(): Promise<void> {
  const { homeFileRows } = await import("./store/bound/home-files");
  const report = await checkHomeFiles(await homeFileRows());
  log.info("home-files", countsLine(report));
  for (const line of missingLines(report)) log.warn("home-files", line);
}
