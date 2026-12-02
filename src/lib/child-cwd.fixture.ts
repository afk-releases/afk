import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A stand-in for a program, first on PATH, that writes the directory it
 * started in before it does what `body` says (AFK-12661): a test reads where a
 * child started from the child itself, never from a mock's calls.
 */
export function cwdStub(name: string, body: string): { bin: string; path: string; started: () => string[] } {
  const bin = mkdtempSync(path.join(tmpdir(), `afk-${name}-stub-`));
  const log = path.join(bin, "started");
  writeFileSync(path.join(bin, name), `#!/bin/sh\npwd -P >> '${log}'\n${body}\n`, { mode: 0o755 });
  appendFileSync(log, "");
  return {
    bin,
    path: `${bin}:${process.env.PATH ?? ""}`,
    started: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

/** The system's temporary directory as a child's `pwd -P` prints it. */
export const tmpdirSeen = () => realpathSync(tmpdir());

/** A program's own path on PATH, for a stub that runs it after writing where it started. */
export function onPath(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, name);
    if (dir && existsSync(file)) return file;
  }
  throw new Error(`${name} isn't on PATH`);
}
