import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// pg-settled.sh (AFK-13985), as install.sh runs it, against a stand-in
// kubectl that answers the Cluster's spec, and its annotations where asked,
// from a file, and its status from a list, one line a read, the last
// repeated, and records every status read.
const SCRIPT = path.join(__dirname, "pg-settled.sh");
const HEALTHY = "Cluster in healthy state|1|1";
const UPGRADING = "Upgrading cluster|0|1";
const WAITING = "Waiting for the instances to become active|0|1";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function standIn() {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-pg-settled-"));
  dirs.push(dir);
  const spec = path.join(dir, "spec");
  const states = path.join(dir, "states");
  const reads = path.join(dir, "reads");
  writeFileSync(reads, "");
  writeFileSync(
    path.join(dir, "kubectl"),
    `#!/bin/bash
case "$*" in
  *"--context ctx -n afk get cluster afk-pg -o jsonpath={.spec}"*"{.metadata.annotations}"*) cat "${spec}" ;;
  *"--context ctx -n afk get cluster afk-pg -o jsonpath={.spec}"*) head -n 1 "${spec}" ;;
  *"--context ctx -n afk get cluster afk-pg -o jsonpath={.status.phase}"*)
    echo x >> "${reads}"
    n=$(wc -l < "${reads}")
    line=$(sed -n "\${n}p" "${states}")
    [ -n "$line" ] || line=$(tail -n 1 "${states}")
    [ "$line" = "refused" ] && { echo "error: the server is unavailable" >&2; exit 1; }
    printf '%s' "$line" ;;
  *) echo "unexpected kubectl $*" >&2; exit 3 ;;
esac
`,
  );
  chmodSync(path.join(dir, "kubectl"), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_PG_SETTLE_PAUSE: "0", AFK_PG_SETTLE_STEADY: "3", AFK_PG_SETTLE_BOUND: "10" };
  const sh = (...args: string[]) => spawnSync("bash", [SCRIPT, ...args], { cwd: dir, env, encoding: "utf8" });
  return {
    /** The digest install.sh takes before the release, of the spec the Cluster has then. */
    before(specBefore: string) {
      writeFileSync(spec, specBefore);
      const r = sh("digest", "ctx", "afk", "afk-pg");
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    },
    /** The wait after it, the Cluster's spec now `specAfter` and its status reading `lines` in turn. */
    wait(digest: string, specAfter: string, lines: string[]) {
      writeFileSync(spec, specAfter);
      writeFileSync(states, lines.join("\n") + "\n");
      const r = sh("wait", "ctx", "afk", "afk-pg", digest);
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, reads: readFileSync(reads, "utf8").split("\n").filter(Boolean).length };
    },
  };
}

const OLD = '{"instances":1,"probes":{"liveness":{"failureThreshold":3}}}\n{"cnpg.io/reloadedAt":"1"}';
const NEW = '{"instances":1,"probes":{"liveness":{"failureThreshold":6}}}\n{"cnpg.io/reloadedAt":"1"}';

describe("deploy/hub/pg-settled.sh", () => {
  it("passes on one healthy read where the release left the Cluster as it was", () => {
    const s = standIn();
    expect(s.wait(s.before(OLD), OLD, [HEALTHY])).toMatchObject({ status: 0, reads: 1, stdout: expect.stringMatching(/^afk-pg: Cluster in healthy state, 1 of 1 instances ready\n✓ afk-pg settled after \d+s: /) });
  });

  it("waits through a roll the operator begins after a first healthy read, where the release changed the spec", () => {
    const s = standIn();
    const r = s.wait(s.before(OLD), NEW, [HEALTHY, UPGRADING, WAITING, HEALTHY]);
    // One healthy read before the operator saw the spec, the roll's two, then three healthy in a row.
    expect({ status: r.status, reads: r.reads, lines: r.stdout.replace(/after \d+s/, "after Ns").split("\n") }).toEqual({
      status: 0,
      reads: 6,
      lines: [
        "afk-pg: the release changed its Cluster, so the delivery waits until CloudNativePG has settled it (3 healthy reads in a row, 0s apart)",
        "afk-pg: Cluster in healthy state, 1 of 1 instances ready",
        "afk-pg: Upgrading cluster, 0 of 1 instances ready",
        "afk-pg: Waiting for the instances to become active, 0 of 1 instances ready",
        "afk-pg: Cluster in healthy state, 1 of 1 instances ready",
        "✓ afk-pg settled after Ns: Cluster in healthy state, 1 of 1 instances ready",
        "",
      ],
    });
  });

  it("starts the count again at a read that isn't healthy, a refused read among them", () => {
    const s = standIn();
    const r = s.wait(s.before(OLD), NEW, [HEALTHY, HEALTHY, "refused", HEALTHY, HEALTHY, "Cluster in healthy state|0|1", HEALTHY]);
    expect(r).toMatchObject({ status: 0, reads: 9, stdout: expect.stringContaining("afk-pg: unread, 0 of ? instances ready\nafk-pg: Cluster in healthy state, 1 of 1 instances ready\nafk-pg: Cluster in healthy state, 0 of 1 instances ready\n") });
  });

  it("waits for a restartedAt annotation's roll, which leaves the spec alone", () => {
    const s = standIn();
    const restarted = OLD.replace('{"cnpg.io/reloadedAt":"1"}', '{"cnpg.io/reloadedAt":"1","kubectl.kubernetes.io/restartedAt":"2026-12-12T00:22:31Z"}');
    expect(s.wait(s.before(OLD), restarted, [HEALTHY, UPGRADING, HEALTHY])).toMatchObject({ status: 0, reads: 5, stdout: expect.stringContaining("the release changed its Cluster") });
  });

  it("warns past its bound and exits 0, so the delivery goes on", () => {
    const s = standIn();
    expect(s.wait(s.before(OLD), NEW, [UPGRADING])).toMatchObject({
      status: 0,
      reads: 10,
      stdout: expect.not.stringContaining("✓"),
      stderr: expect.stringMatching(/⚠ afk-pg hadn't settled after 10 reads \(\d+s\): Upgrading cluster, 0 of 1 instances ready\. The delivery goes on/),
    });
  });
});
