import { mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { boardTimeZone, ZONE_ATTRIBUTE } from "./lib/board-calendar";
import { HANDED_BACK_ENV, ownedRoots, readsRefusal, watchReads } from "./lib/handed-back-reads";

const onPglite = process.env.HARNESS_DB === "pglite:";

/**
 * The board's zone on `<html>`, where the root layout writes it (AFK-2778),
 * in every test with a document, so a component cuts the board's days as it
 * does in a page.
 */
if (typeof document !== "undefined") document.documentElement.setAttribute(ZONE_ATTRIBUTE, boardTimeZone(process.env));

/**
 * The read recorder (AFK-11877, AFK-11886) in every file of the `app`
 * project, which a landing's suite narrows by the read map
 * (scripts/suite-select/reads.json): once the file's tests end it fails the
 * file on any read or child the map doesn't hold for it
 * (scripts/suite-select/enforce.mts). Where `AFK_READ_RECORD` names a
 * directory, in any project, it only records, for the map's build. It
 * starts before the file's own imports load, so it sees their reads too.
 */
const recordDir = process.env.AFK_READ_RECORD;
const worker = (globalThis as { __vitest_worker__?: { filepath?: string; config?: { name?: string } } }).__vitest_worker__;
const inApp = worker?.config?.name === "app";
if (recordDir || inApp) {
  // By paths rather than literal specifiers: scripts/check-reach.mts counts a literal import() as read by every project
  // listing this setup, and in a jsdom file vite turns a `new URL(…, import.meta.url)` into an http URL (AFK-11886).
  const lib = (p: string) => pathToFileURL(path.join(import.meta.dirname, p)).href;
  const { startRecording } = (await import(/* @vite-ignore */ lib("lib/read-recorder.mts"))) as typeof import("./lib/read-recorder.mts");
  const root = path.resolve(import.meta.dirname, "..");
  const file = path.relative(root, worker?.filepath ?? "").split(path.sep).join("/");
  if (recordDir) afterAll(startRecording({ root, dir: recordDir, file, child: false }));
  else {
    const { mapCheck, refusal } = (await import(/* @vite-ignore */ lib("../scripts/suite-select/enforce.mts"))) as typeof import("../scripts/suite-select/enforce.mts");
    const check = mapCheck(root, file);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-reads-"));
    const write = startRecording({ root, dir, file, child: false, atExit: false });
    afterAll(() => {
      write();
      const breaches = check(dir);
      // The records alone, a file each, so no tree delete holds the thread (rule 2.20), each gone quietly where it is
      // already gone, as a `.tmp` a thread or child renames after the listing is (AFK-12946); a child still running may
      // write one after, which leaves the directory in the temp dir rather than failing the file.
      for (const record of readdirSync(dir)) rmSync(path.join(dir, record), { force: true });
      try {
        rmdirSync(dir);
      } catch {
        // Left for the temp directory's own sweep.
      }
      if (breaches.length > 0) throw new Error(refusal(file, breaches));
    });
  }
}

/**
 * Whether this file has loaded the store, which `driver.ts` and `open.ts`
 * mark when they are evaluated (AFK-2344, AFK-12241): a binding loads
 * `open.ts`, and the driver only at its first statement. Of the suite's
 * files, about half never reach the store, and there starting PGlite cost
 * more than their tests did. Each file runs in a process of its own, so the
 * mark never carries to the next.
 */
const storeLoaded = () => (globalThis as { __afkStoreLoaded?: boolean }).__afkStoreLoaded === true;

/**
 * A session's own git identity (AFK-1042) names its commits through these,
 * and git reads them over any `-c user.name` a test's repo sets, so a suite
 * run from inside a session would author the tests' commits as that session.
 * The lander's container has none of them; the suite runs as it does there.
 */
for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];

/**
 * Start the process's PGlite before a file's first test (AFK-654), so its
 * cold start — a second or two, several under a full suite's load — is not
 * charged to whichever test opens a store first, against that test's own
 * fifteen seconds. Only in a file whose imports reached the store: one that
 * imports it inside a test pays the cold start there. Nothing on a real
 * Postgres (`AFK_TEST_STORE=postgres`).
 */
beforeAll(async () => {
  if (!onPglite || !storeLoaded()) return;
  const { startSharedPglite } = await import("./lib/store/driver");
  await startSharedPglite();
}, 60_000);

/**
 * Drop the stores a test opened once it ends (AFK-787). PGlite never gives
 * memory back, so a file that opened a store per test held them all, and a
 * worker reached 1.5 to 1.8 GB. A store opened before the test, at module
 * load or in a `beforeAll`, is kept for the tests after it, and so is
 * the platform's (`store/bound/connection.ts`) wherever it was opened
 * (AFK-2345). A test that loaded the store itself finds `opened` at 0 and
 * drops every store but the platform's, all of
 * them its own. Where none is left and the pool of migrated schemas is
 * nearly used, the instance starts again on a fresh pool instead
 * (`dropPgliteStoresAfter`).
 */
let opened = 0;
beforeEach(async () => {
  if (!onPglite || !storeLoaded()) return;
  const { pgliteStores } = await import("./lib/store/driver");
  opened = pgliteStores();
});
afterEach(async () => {
  if (!onPglite || !storeLoaded()) return;
  const { dropPgliteStoresAfter } = await import("./lib/store/driver");
  await dropPgliteStoresAfter(opened);
});

/**
 * Drop the schemas a file's stores were given on a real Postgres
 * (`AFK_TEST_STORE=postgres`, AFK-9231) once its tests end, so a database
 * that outlives the run does not grow with each, and a store a test opened
 * without awaiting it is waited for. It reads the record on
 * `globalThis` before importing the driver, so a file that never made one
 * loads nothing. The files that open the most stores, 70 each, took 18 to
 * 24 s to drop theirs on a Do's own Postgres, near `hookTimeout`'s 30 s
 * under load, hence two minutes.
 */
afterAll(async () => {
  if (onPglite) return;
  const record = (globalThis as { __afkFreshSchemas?: { made: string[]; making: Set<unknown> } }).__afkFreshSchemas;
  if (!record || (record.made.length === 0 && record.making.size === 0)) return;
  const { dropFreshSchemas } = await import("./lib/store/driver");
  await dropFreshSchemas();
}, 120_000);

/**
 * Empty what `useDetail` keeps of a page its readers have left (AFK-3083), so
 * a test's first render never draws the answer an earlier test's fetch gave
 * for the same URL. Only in a file whose imports reached `client-data.ts`.
 */
afterEach(async () => {
  if ((globalThis as { __afkClientDataLoaded?: boolean }).__afkClientDataLoaded !== true) return;
  // A file that mocks the module may hand back one without it.
  const { forgetKept } = (await import("./lib/client-data")) as { forgetKept?: () => void };
  forgetKept?.();
});

/**
 * No test outside the `copies` project reads a file a check hands back
 * (AFK-8151): every other check runs on the copy before it is regenerated,
 * so such a test passes on stale files. The file's reads under the globs'
 * roots are kept, and once its tests end the file fails naming each read
 * that `hands_back:` owns. Only a file that read under a root loads the
 * matcher, since hand-back.ts reaches the store through public-guard.ts.
 */
const handedBack: string[] = JSON.parse(process.env[HANDED_BACK_ENV] || "[]");
if (handedBack.length > 0) {
  const read = new Set<string>();
  watchReads(path.resolve(import.meta.dirname, ".."), ownedRoots(handedBack), (rel) => read.add(rel));
  afterAll(async () => {
    if (read.size === 0) return;
    const { ownedBy } = await import("./lib/hand-back");
    const owned = [...read].filter(ownedBy(handedBack)).sort();
    if (owned.length > 0) throw new Error(`This file ${readsRefusal(owned)}`);
  });
}
