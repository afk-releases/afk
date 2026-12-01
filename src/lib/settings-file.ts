/**
 * A session's settings, handed to its CLI as a file rather than as JSON on
 * its command line (AFK-671).
 *
 * The SDK writes a settings object onto the CLI's argv as `--settings
 * <json>`, so every live CLI's argv carried its auto-mode entries word for
 * word, and `pkill -f` on any name an entry mentions matched every session:
 * on 9 Oct one probe's clean-up killed three Dos. Given a path, the SDK passes
 * the path, and the argv names a file instead.
 *
 * One file per CLI spawned, never shared: a revive starts a new CLI while the
 * old one may still be on its way out, and the old one's clean-up must not
 * take the new one's settings with it. Mode 600, under `AFK_HOME`'s runners
 * folder beside the runner's log, and removed when its CLI exits.
 *
 * Verified against CLI 2.1.296: a canary `hard_deny` sent in the file blocked
 * a `curl` the classifier let through without it, 3 of 3, as inline did.
 *
 * The runner runs this file under node's type stripping, so only erasable
 * TypeScript here, and imports carry their `.ts`.
 */
import type { Options, SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A fresh file name for one spawn of a session's CLI, in `dir`. */
export function settingsFilePath(dir: string, sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ dir, `${sessionId}.${randomBytes(4).toString("hex")}.settings.json`);
}

/** Take a settings file away; already gone is fine. */
export function removeSettingsFile(file: string): void {
  rmSync(file, { force: true });
}

/**
 * The options with their settings object written to `file` and named by its
 * path, and their spawner wrapped so the file goes when the CLI exits.
 * Options whose settings are not an object come back as they were. Done last,
 * after anything that reads the object (`memoryDirOf`).
 */
export function withSettingsFile<O extends Pick<Options, "settings" | "spawnClaudeCodeProcess">>(
  options: O,
  file: string,
): O {
  const settings = options.settings;
  if (!settings || typeof settings !== "object") return options;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
  // `mode` applies only to a file the write creates.
  chmodSync(file, 0o600);
  const spawner = options.spawnClaudeCodeProcess;
  return {
    ...options,
    settings: file,
    spawnClaudeCodeProcess: spawner
      ? (spawn: SpawnOptions): SpawnedProcess => {
          const child = spawner(spawn);
          child.once("exit", () => removeSettingsFile(file));
          return child;
        }
      : undefined,
  };
}
