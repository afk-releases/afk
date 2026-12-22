import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * setup-mac-host.sh's reads of dscl and of the console's screen lock, under
 * pipefail, against output past what a reader takes in before it stops
 * (AFK-4661, rule 2.34). The script runs on macOS alone, so each read is taken
 * from it as written and run here against a fake dscl, ioreg and plutil that
 * write their match first and 1 MiB after it. Darwin's own tools are unproved
 * here: how much each writes, and in how many goes.
 */

const SCRIPT = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
const MIB = 1024 * 1024;
const RUNS = 10;
const PAD = `for _ in $(seq 1 16); do head -c ${MIB / 16} /dev/zero | tr '\\0' '\\n'; done`;

const dir = mkdtempSync(path.join(tmpdir(), "setup-mac-host-pipefail-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fake = (name: string, body: string) => writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
const bash = (script: string) => execFileSync("bash", ["-c", `set -euo pipefail\n${script}`], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, NODE_ENV: "test" } });

describe("setup-mac-host.sh under pipefail, on output past 1 MiB", () => {
  // Ids 500 and 501 are taken, a user's and a group's; 502 is free.
  fake("dscl", `case "$*" in *"/Users UniqueID 500"|*"/Groups PrimaryGroupID 501") echo "taken $*"; ${PAD} ;; esac`);
  fake("ioreg", `echo "<key>CGSSessionScreenIsLocked</key>"; echo "<$IS_LOCKED/>"; ${PAD}`);
  fake("plutil", "cat");

  it("takes the next free id, never one in use", () => {
    const freeId = /^free_id\(\) \{\n[\s\S]*?\n\}\n/m.exec(SCRIPT)?.[0];
    expect(freeId).toBeTruthy();
    for (let run = 0; run < RUNS; run++) expect({ run, id: bash(`${freeId}free_id 500`) }).toEqual({ run, id: "502\n" });
  });

  it("reads the screen as locked where it is, and unlocked where it isn't", () => {
    const condition = /^\s*if (ioreg .*CGSSessionScreenIsLocked.*); then$/m.exec(SCRIPT)?.[1];
    expect(condition).toBeTruthy();
    const read = (locked: boolean) => execFileSync("bash", ["-c", `set -euo pipefail\nif ${condition}; then echo locked; else echo unlocked; fi`], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, NODE_ENV: "test", IS_LOCKED: locked ? "true" : "false" } });
    for (let run = 0; run < RUNS; run++) expect({ run, locked: read(true), unlocked: read(false) }).toEqual({ run, locked: "locked\n", unlocked: "unlocked\n" });
  });
});
