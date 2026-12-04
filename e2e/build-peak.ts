/**
 * e2e/playwright.config.ts's last reporter (AFK-13041): prints the build's
 * own `afk build memory peak:` line again as the run ends, read from the file
 * e2e/serve.sh has images/hub/build-memory.mjs write it to under E2E_HOME.
 * The build prints it before the first test, and the hub keeps only the last
 * 16,000 characters of a check's output, so without this a reading of the
 * scheduled `e2e` couldn't tell the build's peak from the run's
 * (`[afk] memory:`, scripts/cpu-use.sh). It prints in onExit, after the list
 * reporter's summary. A run that built nothing (E2E_BASE_URL, E2E_REUSE_BUILD)
 * has no file, and it prints nothing; a still's or a journey's run replaces
 * the config's reporters, so this one never runs there.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Reporter } from "@playwright/test/reporter";

export function buildPeakLine(home: string | undefined): string | null {
  if (!home) return null;
  try {
    return readFileSync(path.join(home, "build-memory-peak"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export default class BuildPeak implements Reporter {
  async onExit(): Promise<void> {
    const line = buildPeakLine(process.env.E2E_HOME);
    if (line) process.stdout.write(`${line}\n`);
  }

  printsToStdio(): boolean {
    return false;
  }
}
