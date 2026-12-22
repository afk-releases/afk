import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The switch's promote guard (AFK-3355): deploy/hub/promote-guard.sh, run by
 * install.sh on the chart's afk-pg render, against a kubectl that answers as
 * the hub's cluster would and logs what it was asked. The render is written
 * out here as the chart renders it (hub-pg-chart.test.ts holds the chart to
 * it where helm is on the machine), so this runs in the lander's container.
 */
const ROOT = path.join(__dirname, "../../..");
const GUARD = path.join(ROOT, "deploy/hub/promote-guard.sh");
const HUB = "https://machines.afk.example.com";

const dir = mkdtempSync(path.join(tmpdir(), "promote-guard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(
  path.join(dir, "kubectl"),
  `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "$*" in
  *"get cluster afk-pg -o name"*) [ "$FAKE_LIVE" = absent ] || echo cluster.postgresql.cnpg.io/afk-pg ;;
  *"{.spec.replica.enabled}"*) [ "$FAKE_LIVE" = absent ] || printf %s "$FAKE_LIVE" ;;
  *"{.status.currentPrimary}"*) printf afk-pg-1 ;;
  *"{.spec.bootstrap.recovery.database}"*) printf afk ;;
  *"isWALArchiver==true"*) printf %s "$FAKE_ARCHIVING" ;;
  *" exec "*)
    sql="\${@: -1}"
    case "$sql" in
      *pg_is_in_recovery*) echo "$FAKE_RECOVERY" ;;
      *">="*) echo "$FAKE_CAUGHT" ;;
      *pg_last_wal_replay_lsn*) echo "$FAKE_REPLAYED" ;;
      *to_regclass*) echo "$FAKE_TABLE" ;;
      *"FROM board_moved"*) echo "$FAKE_MARK" ;;
    esac ;;
esac
`,
);
chmodSync(path.join(dir, "kubectl"), 0o755);

/** The Cluster as the chart renders it: the annotations only where recovery is on and replica false. */
const render = ({ promote = true, lsn = "0/3000060", archive = "devsquad-hub-afk" } = {}) => `---
# Source: afk-hub/templates/postgres.yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: afk-pg
  labels:
    app.kubernetes.io/part-of: afk-hub${
      promote
        ? `
  annotations:
    afk.dev/final-lsn: "${lsn}"
    afk.dev/hub: "${HUB}"`
        : ""
    }
spec:
  bootstrap:
    recovery:
      source: origin
      database: afk
      owner: afk
  replica:
    enabled: ${!promote}
    source: origin
  externalClusters:
    - name: origin
      plugin:
        name: barman-cloud.cloudnative-pg.io
        parameters:
          barmanObjectName: afk-origin
          serverName: afk-pg
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: afk-backups
        serverName: ${archive}
`;

/** A replica that has replayed past the final LSN and holds the mark naming this hub. */
const caughtUp = { FAKE_LIVE: "true", FAKE_RECOVERY: "t", FAKE_REPLAYED: "0/3000108", FAKE_CAUGHT: "t", FAKE_TABLE: "t", FAKE_MARK: HUB };

let n = 0;
function guard(input: string, world: Record<string, string>) {
  const log = path.join(dir, `log-${n++}`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [GUARD, "hub"], {
    input,
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, ...world },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  return { code: r.status, out: r.stdout, err: r.stderr, calls, execs: calls.filter((c) => c.includes(" exec ")) };
}

describe("the switch's promote guard (AFK-3355)", () => {
  it("allows the promote once the replica has replayed past the final LSN and holds the mark naming this hub", () => {
    const r = guard(render(), caughtUp);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`✓ afk-pg may be promoted: the replica has replayed to 0/3000108, past the M5's FINAL LSN 0/3000060, and holds the moved mark naming ${HUB}`);
    // Read in the designated primary as its local superuser, in the board's database.
    expect(r.execs[0]).toContain("exec -i afk-pg-1 -c postgres -- psql -X -At -v ON_ERROR_STOP=1 -d afk -c");
    expect(r.execs.some((c) => c.includes("pg_last_wal_replay_lsn() >= '0/3000060'::pg_lsn"))).toBe(true);
  });

  it("refuses without the moved mark, naming the LSN the replica has reached", () => {
    const r = guard(render(), { ...caughtUp, FAKE_MARK: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("✗ afk-pg is not promoted: the replica, at 0/3000108, holds no moved mark: run the M5's switch command first");
  });

  it("refuses where the store has no board_moved table at all", () => {
    const r = guard(render(), { ...caughtUp, FAKE_TABLE: "f" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("the replica, at 0/3000108, has no board_moved table");
    expect(r.execs.some((c) => c.includes("FROM board_moved"))).toBe(false);
  });

  it("refuses until replay reaches the final LSN, naming both", () => {
    const r = guard(render(), { ...caughtUp, FAKE_REPLAYED: "0/2FFFFF0", FAKE_CAUGHT: "f" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("the replica has replayed to 0/2FFFFF0, short of the M5's FINAL LSN 0/3000060");
  });

  it("refuses a mark naming another hub", () => {
    const r = guard(render(), { ...caughtUp, FAKE_MARK: "https://machines.other.example.com" });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`the replica's moved mark names https://machines.other.example.com, not this hub (${HUB})`);
  });

  it("refuses with no final LSN, or a malformed one, before reading anything", () => {
    for (const lsn of ["", "3000060", "0/30000G0", "0/3000060; DROP TABLE x"]) {
      const r = guard(render({ lsn }), caughtUp);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not the FINAL LSN the M5's switch command printed");
      expect(r.execs).toEqual([]);
    }
  });

  it("refuses a replica that isn't in recovery", () => {
    const r = guard(render(), { ...caughtUp, FAKE_RECOVERY: "f" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("afk-pg-1 is not in recovery");
  });

  it("refuses to make afk-pg promoted from the start, where there is no replica to read", () => {
    const r = guard(render(), { ...caughtUp, FAKE_LIVE: "absent" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("there is no afk-pg to read. Make the replica first");
  });

  it("reads the promote's terms from a render longer than a pipe holds, never passing on a reader that stopped early", () => {
    // Padded past the pipe's 64 KiB after the annotations: a grep -q that exits
    // at its match leaves the rest of the render's write to SIGPIPE, which
    // pipefail read as no promote asked for, and the guard passed (AFK-4304).
    const long = render() + "# padding\n".repeat(20_000);
    const r = guard(long, { ...caughtUp, FAKE_LIVE: "absent" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("there is no afk-pg to read. Make the replica first");
  });

  it("passes, reading nothing, where the delivery asks for no promote", () => {
    const r = guard(render({ promote: false }), caughtUp);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(guard("", caughtUp)).toMatchObject({ code: 0, calls: [] });
  });

  it("passes, reading nothing in the store, once afk-pg is promoted", () => {
    const r = guard(render(), { ...caughtUp, FAKE_LIVE: "false", FAKE_MARK: "" });
    expect(r.code).toBe(0);
    expect(r.execs).toEqual([]);
    // A store promoted at its making, as the fixture board's was, never had a final LSN to name.
    for (const lsn of ["", "3000060"]) expect(guard(render({ lsn }), { ...caughtUp, FAKE_LIVE: "false" })).toMatchObject({ code: 0, execs: [] });
  });

  it("lets a rehearsal's copy promote without a mark, saying so", () => {
    const rehearsal = { ...caughtUp, FAKE_MARK: "", FAKE_TABLE: "f", FAKE_ARCHIVING: "devsquad-hub-rehearsal-3" };
    const r = guard(render({ archive: "devsquad-hub-rehearsal-3", lsn: "" }), rehearsal);
    expect(r.code).toBe(0);
    expect(r.out).toContain("⚠ afk-pg archives to devsquad-hub-rehearsal-3, a rehearsal's folder: it is promoted without the M5's moved mark");
    expect(r.execs).toEqual([]);
    // A folder that only resembles one is held to the mark.
    expect(guard(render({ archive: "devsquad-hub-rehearsal" }), { ...rehearsal, FAKE_ARCHIVING: "devsquad-hub-rehearsal" }).code).toBe(1);
    // The live replica's folder decides: values renaming the real hub's folder pass nothing.
    const renamed = guard(render({ archive: "devsquad-hub-rehearsal-3" }), { ...rehearsal, FAKE_ARCHIVING: "devsquad-hub-afk" });
    expect(renamed.code).toBe(1);
    expect(renamed.err).toContain("has no board_moved table");
    // And with no live replica there is no rehearsal to pass.
    expect(guard(render({ archive: "devsquad-hub-rehearsal-3" }), { ...rehearsal, FAKE_LIVE: "absent" }).err).toContain("there is no afk-pg to read");
  });

  it("is run by install.sh on the chart's afk-pg render before anything changes", () => {
    const install = readFileSync(path.join(ROOT, "deploy/hub/install.sh"), "utf8");
    const at = install.indexOf('| bash "$DIR/promote-guard.sh" "$CTX"');
    expect(at).toBeGreaterThan(0);
    expect(install.slice(at - 200, at)).toContain("--show-only templates/postgres.yaml");
    for (const first of ["manifest <", "release openbao", "release afk-hub", "scale deploy/afk-hub"]) {
      expect(install.indexOf(first)).toBeGreaterThan(at);
    }
  });
});
