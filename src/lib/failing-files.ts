/**
 * The test files a check's run failed, read from the end of its output
 * (AFK-12919), where no report names them: a scheduled run keeps none, so
 * its `failed_files` stays null. Only the closing summaries are read, which
 * sit at the output's end inside the tail the hub keeps: Playwright's list
 * under `N failed`, so a test that passed on its retry (`N flaky`) isn't
 * counted, and vitest's ` FAIL ` lines under its `Failed Tests` or `Failed
 * Suites` rule, never the lines it streams as files end. Sorted and unique;
 * none where the tail was cut before the summary or the run named no file.
 */
export function failingFiles(output: string | null): string[] {
  if (!output) return [];
  const lines = output.split("\n");
  return [...new Set([...playwrightFailed(lines), ...vitestFailed(lines)])].sort();
}

/** The files Playwright lists under each `N failed` line, each indented four spaces, an optional `[project] › ` before it. */
function playwrightFailed(lines: string[]): string[] {
  const files: string[] = [];
  let listing = false;
  for (const line of lines) {
    if (/^\s+\d+ failed\s*$/.test(line)) listing = true;
    else if (!/^\s{4}\S/.test(line)) listing = false;
    else if (listing) files.push(...(/^\s{4}(?:\[[^\]]+\] › )?(\S+?):\d+:\d+ › /.exec(line)?.slice(1) ?? []));
  }
  return files;
}

/** The files on vitest's ` FAIL ` lines from its first Failed Suites or Failed Tests rule on, an optional `|project|` before each. */
function vitestFailed(lines: string[]): string[] {
  const rule = lines.findIndex((l) => /Failed (Tests|Suites) \d+/.test(l));
  if (rule < 0) return [];
  return lines.slice(rule).flatMap((l) => /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+\.\w+)(?:\s|$)/.exec(l)?.slice(1) ?? []);
}
