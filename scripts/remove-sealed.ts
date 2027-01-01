import { chmodSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

/**
 * Removes a directory the eval CLI kept (AFK-15357), and says why where it
 * can't. `--keep-temp` leaves each run's directory read-only, with what the
 * plugin wrote under `sealed/` at mode 000, and `rmSync` alone stops there.
 * So each directory is opened to its owner first. A link is never followed:
 * the sessions under test wrote what is in here. Never throws, so an eval's
 * exit code stays the CLI's own.
 */
export function removeSealed(dir: string): string | null {
  try {
    open(dir);
    rmSync(dir, { recursive: true, force: true });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function open(dir: string): void {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) open(path.join(dir, entry.name));
}
