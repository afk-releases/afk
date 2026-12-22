import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * deploy/cell/check.sh's `environment-dns` under pipefail, against output past
 * what a reader takes in before it stops (AFK-4661, rule 2.34).
 *
 * A reader that stops at its first match, as `grep -q` does, leaves the
 * writer with output still to write; the writer dies of SIGPIPE and, under
 * pipefail, the pipeline fails although the reader matched. The check read
 * the environment's policy with `k … -o json | grep -q kube-dns`, so a policy
 * that named kube-dns passed as one that didn't. The fake kubectl here writes
 * each answer's match first and 1 MiB after it, which clears what GNU grep,
 * head, sed and mawk take in before they stop, where 64 KiB doesn't.
 */

const DIR = __dirname;
const MIB = 1024 * 1024;
const RUNS = 10;

describe("the environment DNS check, under pipefail, on output past 1 MiB", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "environment-dns-check-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cell = path.join(dir, "cells/fixture");
  mkdirSync(cell, { recursive: true });
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cluster\n");
  // The padding is written in many goes, as kubectl writes, after the match.
  writeFileSync(
    path.join(dir, "bin/kubectl"),
    `#!/usr/bin/env bash
pad() { for _ in $(seq 1 16); do head -c ${MIB / 16} /dev/zero | tr '\\0' '\\n'; done; echo; }
case "$*" in
  *"get ns fixture-env "*) printf gateway ;;
  *"get configmap afk-cell-environment-dns"*) ;;
  *"get networkpolicy afk-cell -o json"*) printf '{"spec":{"egress":[{"to":[{"podSelector":{"matchLabels":{"k8s-app":"%s"}}}]}],"pad":"' "$POLICY_NAMES"; pad; echo '"}}' ;;
  *"get svc afk-dns-environments"*) printf 10.0.0.53 ;;
  *" run "*|*" wait "*|*" delete pod "*) ;;
  *" logs "*) echo "nameserver 10.0.0.53"; pad; echo "== leak-afk-1622.example.com"; echo "** server can't find leak-afk-1622.example.com: NXDOMAIN"; pad; echo "== kubernetes.default.svc.cluster.local"; echo "Address: 10.0.0.1"; pad ;;
  *"get svc -o jsonpath="*) ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  const check = (policyNames: string) => spawnSync("bash", [path.join(DIR, "check.sh"), cell, "environment-dns", "fixture-env"], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}/bin:${process.env.PATH}`, NODE_ENV: "test", POLICY_NAMES: policyNames }, maxBuffer: 64 * MIB });

  it("refuses a policy that names kube-dns on every run", () => {
    for (let run = 0; run < RUNS; run++) {
      const { status, stdout, stderr } = check("kube-dns");
      expect({ run, status, out: stdout + stderr }).toEqual({ run, status: 1, out: "✗ fixture-env's policy still names kube-dns\n" });
    }
  });

  it("passes the policy and the resolver's answers that hold on every run", () => {
    for (let run = 0; run < RUNS; run++) {
      const { status, stdout, stderr } = check("other-dns");
      expect({ run, status, stderr }).toEqual({ run, status: 0, stderr: "" });
      expect(stdout.split("\n").filter((line) => line.startsWith("✓") || line.startsWith("("))).toEqual([
        "✓ fixture-env's policy names no kube-dns",
        expect.stringMatching(/^✓ a pod that named \S+ resolves through the cell's resolver, 10\.0\.0\.53$/),
        "✓ an outside name gets NXDOMAIN, the cluster's resolve",
        "(no virtual cluster in fixture-env)",
      ]);
    }
  });

  // The control: the line as it stood misreads the same writer on every run,
  // so the runs above would fail on it (rule 2.2).
  it("misreads on every run with the reader that stops at its match", () => {
    const writer = `printf '{"k8s-app":"kube-dns",'; for _ in $(seq 1 16); do head -c ${MIB / 16} /dev/zero | tr '\\0' '\\n'; done; echo '}'`;
    for (let run = 0; run < RUNS; run++) {
      const old = execFileSync("bash", ["-c", `set -o pipefail; w() { ${writer}; }; if w | grep -q kube-dns; then echo match; else echo miss; fi`], { cwd: dir, encoding: "utf8" });
      const now = execFileSync("bash", ["-c", `set -o pipefail; w() { ${writer}; }; POLICY=$(w); if [[ $POLICY == *kube-dns* ]]; then echo match; else echo miss; fi`], { cwd: dir, encoding: "utf8" });
      expect({ run, old, now }).toEqual({ run, old: "miss\n", now: "match\n" });
    }
  });
});
