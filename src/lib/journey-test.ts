/* ---------------------------------------------------------------------------
 * Which reported test is a journey's (AFK-3754): one rule for a landing's
 * test report (`journeys-gate.ts`), a recording's blob report
 * (`journey-blob.ts`) and a still's (`still-blob.ts`). Erasable TypeScript
 * with no imports, since a Mac job and a cell's record pod run the blob
 * readers beside it, by `./journey-test.ts`.
 *
 * - **The file** is the declared one: the same path, or one is the other
 *   with a directory in front, as Playwright names a file under its
 *   `testDir`. A test whose report names no file is no journey's.
 * - **The name** is the declared one, or ends with it after a describe
 *   block (` › `), with a Playwright project's bracket left off, so a test
 *   declared once matches in every project it runs in.
 * ------------------------------------------------------------------------- */

/** A test as a report names it, or as `.afk/journeys.yaml` declares it. */
export interface TestName {
  file: string | null;
  name: string;
}

/** A name with a Playwright project's bracket left off. */
const bare = (name: string) => name.replace(/ \[[^\]]*\]$/, "");

/** Whether a report's file is the declared one. */
export function sameTestFile(reported: string | null | undefined, declared: string): boolean {
  return !!reported && (reported === declared || declared.endsWith(`/${reported}`) || reported.endsWith(`/${declared}`));
}

/** Whether a report's name is the declared one, or ends with it after a describe block. */
export function sameTestName(reported: string, declared: string): boolean {
  const name = bare(reported);
  return name === declared || name.endsWith(` › ${declared}`);
}

/** Whether a reported test is the declared one. */
export function isDeclaredTest(reported: TestName, declared: { file: string; name: string }): boolean {
  return sameTestFile(reported.file, declared.file) && sameTestName(reported.name, declared.name);
}

/** A blob report's suite or test, as its `onProject` event carries it. */
export interface BlobEntry {
  testId?: string;
  title: string;
  location?: { file?: string };
  entries?: BlobEntry[];
}

/**
 * The ids of a blob report's tests that are the declared one, across its
 * projects' suites. A test's name is its describe blocks' titles and its
 * own, joined by ` › `; a file's own suite, titled with the file, names no
 * describe block, as `test-report.ts` reads a JSON report.
 */
export function declaredTestIds(projects: readonly { suites?: BlobEntry[] }[], declared: { file: string; name: string }): Set<string> {
  const ids = new Set<string>();
  const walk = (e: BlobEntry, titles: string[], file: string | null) => {
    const at = e.location?.file ?? file;
    if (e.testId) {
      if (isDeclaredTest({ file: at, name: [...titles, e.title].join(" › ") }, declared)) ids.add(e.testId);
      return;
    }
    for (const child of e.entries ?? []) walk(child, e.title ? [...titles, e.title] : titles, at);
  };
  // A project's own suites are its files', titled with the file: they name no describe block.
  for (const p of projects) for (const s of p.suites ?? []) for (const child of s.entries ?? []) walk(child, [], s.location?.file ?? s.title ?? null);
  return ids;
}
