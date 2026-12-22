import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

/**
 * The security pass's Trivy in scan.sh (AFK-11215): its database fetched
 * from Google's mirror and then GitHub's, so a proxy that refuses the mirror
 * leaves the pass with Trivy's findings.
 */

const SCANNERS = path.join(process.cwd(), "plugin/afk/skills/security-pass/scanners");
const DB = ["mirror.gcr.io/aquasec/trivy-db:2", "ghcr.io/aquasecurity/trivy-db:2"];

/** scan.sh over a clone, with each scanner and mise stood in for, and a Trivy whose fetches fail for each repository `refused` names. */
function scan(refused: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afk-pass-trivy-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const clone = path.join(dir, "clone");
  const out = path.join(dir, "out");
  const calls = path.join(dir, "calls.txt");
  for (const d of [bin, path.join(home, ".cache/semgrep-rules"), clone]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(clone, "package-lock.json"), "{}");
  const stub = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  // mise runs what follows its `--`; git, osv-scanner, Semgrep and gitleaks do nothing.
  stub("mise", `while [ "$1" != "--" ]; do shift; done; shift; exec "$@"`);
  for (const name of ["git", "osv-scanner", "semgrep", "gitleaks"]) stub(name, "exit 0");
  // A scan that fetches the database itself goes to Google's mirror, and fails where it is refused.
  stub(
    "trivy",
    [
      `echo "$*" >> "${calls}"`,
      `case "$*" in *--download-db-only*) for r in $REFUSED; do case "$*" in *"$r"*) echo "FATAL Get https://$r/v2/: Bad Gateway" >&2; exit 1;; esac; done; exit 0;; esac`,
      `case "$*" in *--skip-db-update*) ;; *) case "$REFUSED" in *mirror.gcr.io*) echo "FATAL Get https://mirror.gcr.io/v2/: Bad Gateway" >&2; exit 1;; esac;; esac`,
      `while [ "$1" != "--output" ]; do shift; done; echo '{"Results":[{"Vulnerabilities":[{"VulnerabilityID":"CVE-1"}]}]}' > "$2"`,
    ].join("\n"),
  );
  const run = spawnSync("sh", [path.join(SCANNERS, "scan.sh"), clone, out], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, REFUSED: refused }, encoding: "utf8" });
  const said = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
  return {
    exited: /trivy exited (\d+)/.exec(run.stdout)?.[1],
    stderr: run.stderr,
    // What each call asked: the repository a fetch named, or the scan.
    asked: said.map((c) => /--db-repository (\S+)/.exec(c)?.[1] ?? "scan"),
    findings: existsSync(path.join(out, "trivy.json")) ? JSON.parse(readFileSync(path.join(out, "trivy.json"), "utf8")).Results[0].Vulnerabilities.length : 0,
  };
}

describe("the security pass's Trivy, where a proxy may refuse Google's mirror", () => {
  it("fetches the database from GitHub's registry and reads its findings", () => {
    expect(scan("mirror.gcr.io")).toEqual({ exited: "0", stderr: expect.stringContaining("Bad Gateway"), asked: [...DB, "scan"], findings: 1 });
  });

  it("asks GitHub's registry nothing where the mirror answers", () => {
    expect(scan("")).toEqual({ exited: "0", stderr: "", asked: [DB[0], "scan"], findings: 1 });
  });

  it("says Trivy failed, and scans nothing, where no repository answers", () => {
    expect(scan("mirror.gcr.io ghcr.io")).toEqual({ exited: "1", stderr: expect.stringContaining("Bad Gateway"), asked: DB, findings: 0 });
  });
});
