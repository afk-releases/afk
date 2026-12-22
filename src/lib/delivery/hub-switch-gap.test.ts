import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The cutover's gap (AFK-815): deploy/hub/switch-gap.sh, which install.sh
 * runs under AFK_SWITCH=1 in place of refusing a by-hand apply, against a
 * kubectl that answers as the hub's cluster would, with a real clone of an
 * installation and a real afk checkout made here. delivery.sh's
 * refuse_direct is driven too, as every target's install script sources it.
 */
const ROOT = path.join(__dirname, "../../..");
const GAP = path.join(ROOT, "deploy/hub/switch-gap.sh");
const DELIVERY = path.join(ROOT, "deploy/delivery.sh");
const HUB = "https://machines.afk.example.com";

const dir = mkdtempSync(path.join(tmpdir(), "switch-gap-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(
  path.join(dir, "kubectl"),
  `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "$*" in
  *"get configmap afk-delivered"*) exit 0 ;;
  *"AFK_REAL_BOARD"*) printf %s "$FAKE_REAL" ;;
  *"get cluster afk-pg -o name"*) [ "$FAKE_PG" = absent ] || echo cluster.postgresql.cnpg.io/afk-pg ;;
  *"{.status.currentPrimary}"*) printf afk-pg-1 ;;
  *"{.spec.bootstrap.recovery.database}"*) printf afk ;;
  *" exec "*)
    sql="\${@: -1}"
    case "$sql" in
      *to_regclass*) echo "$FAKE_TABLE" ;;
      *"FROM board_moved"*) echo "$FAKE_MARK" ;;
    esac ;;
esac
`,
);
chmodSync(path.join(dir, "kubectl"), 0o755);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

// afk's checkout, at the commit the installation pins.
const afk = path.join(dir, "afk");
mkdirSync(afk);
git(afk, "init", "-q");
writeFileSync(path.join(afk, "README"), "afk\n");
git(afk, "add", ".");
git(afk, "commit", "-q", "-m", "afk");
const pin = git(afk, "rev-parse", "HEAD");

// The installation: its origin, and the user's clone of it made before the stop.
const origin = path.join(dir, "origin");
mkdirSync(path.join(origin, "hub"), { recursive: true });
git(origin, "init", "-q", "-b", "main");
writeFileSync(path.join(origin, "afk.commit"), `${pin}\n`);
writeFileSync(path.join(origin, "hub/values.yaml"), "name: test\n");
git(origin, "add", ".");
git(origin, "commit", "-q", "-m", "the switch's values");
const clone = path.join(dir, "clone");
git(dir, "clone", "-q", origin, clone);
const inst = path.join(clone, "hub");

/** The Cluster as the chart renders it, annotated where recovery is on and replica false. */
const render = (promote = true) => `---
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: afk-pg${
    promote
      ? `
  annotations:
    afk.dev/final-lsn: ""
    afk.dev/hub: "${HUB}"`
      : ""
  }
`;

/** The gap open: the M5 stopped behind its mark naming this hub, and the hub not yet the real board. */
const open = { FAKE_REAL: "false", FAKE_PG: "present", FAKE_TABLE: "t", FAKE_MARK: HUB };

let n = 0;
function gap(world: Record<string, string>, input = render(), at = { inst, afk }) {
  const log = path.join(dir, `log-${n++}`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [GAP, "hub", at.inst, at.afk], {
    input,
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, ...world },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  return { code: r.status, out: r.stdout, err: r.stderr, calls };
}

describe("the cutover's gap (AFK-815)", () => {
  it("lets the run through once the M5 has stopped behind its mark and the hub isn't the real board yet", () => {
    const r = gap(open);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`✓ the cutover's gap: the M5 stopped behind its mark naming ${HUB}, the hub isn't the real board yet`);
    expect(r.out).toContain(`with afk at ${pin.slice(0, 12)}`);
    expect(r.calls.find((c) => c.includes(" exec "))).toContain("exec -i afk-pg-1 -c postgres -- psql -X -At -v ON_ERROR_STOP=1 -d afk -c");
  });

  it("refuses once the hub runs as the real board, so it delivers itself from then on", () => {
    const r = gap({ ...open, FAKE_REAL: "true" });
    expect(r.code).toBe(4);
    expect(r.err).toContain("afk-hub already runs as the real board");
  });

  it("refuses before the M5 has stopped: no table, no mark, or a mark naming another hub", () => {
    expect(gap({ ...open, FAKE_TABLE: "f" }).err).toContain("holds no board_moved table");
    expect(gap({ ...open, FAKE_MARK: "" }).err).toContain("holds no moved mark");
    const other = gap({ ...open, FAKE_MARK: "https://machines.other.example.com" });
    expect(other.code).toBe(4);
    expect(other.err).toContain(`names https://machines.other.example.com, not this hub (${HUB})`);
    expect(gap({ ...open, FAKE_PG: "absent" }).err).toContain("there is no afk-pg to read the moved mark from");
  });

  it("refuses values that don't promote afk-pg's replica, reading nothing in the store", () => {
    const r = gap(open, render(false));
    expect(r.code).toBe(4);
    expect(r.err).toContain("these values don't promote afk-pg's replica of the M5");
    expect(r.calls.some((c) => c.includes(" exec "))).toBe(false);
  });

  it("refuses a clone with changes of its own, or a HEAD that isn't on main", () => {
    writeFileSync(path.join(inst, "values.yaml"), "name: edited\n");
    const dirty = gap(open);
    expect(dirty.code).toBe(4);
    expect(dirty.err).toContain("has changes of its own: run only what main holds");
    expect(dirty.calls).toEqual([]);
    git(clone, "commit", "-q", "-am", "a local commit");
    const off = gap(open);
    expect(off.code).toBe(4);
    expect(off.err).toMatch(/the clone's HEAD, [0-9a-f]+, isn't on its main/);
    git(clone, "reset", "-q", "--hard", "origin/main");
    expect(gap(open).code).toBe(0);
  });

  it("refuses an afk checkout that isn't clean at the commit the installation pins", () => {
    writeFileSync(path.join(afk, "README"), "edited\n");
    expect(gap(open).err).toContain("afk's checkout at");
    git(afk, "commit", "-q", "-am", "past the pin");
    const past = gap(open);
    expect(past.code).toBe(4);
    expect(past.err).toContain(`not the ${pin.slice(0, 12)} the clone pins: run ./afk.sh before the stop`);
    git(afk, "checkout", "-q", "--detach", pin);
    expect(gap(open).code).toBe(0);
  });
});

/** delivery.sh's refuse_direct, applying, sourced by a script that may or may not define switch_gap. */
function refuseDirect(env: Record<string, string>, defineGap: boolean) {
  const script = `k() { kubectl "$@"; }
. "${DELIVERY}"
${defineGap ? 'switch_gap() { echo "gap checked"; }' : ""}
refuse_direct afk
echo applied`;
  const log = path.join(dir, `log-${n++}`);
  writeFileSync(log, "");
  return spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, ...env } });
}

describe("refuse_direct and AFK_SWITCH (AFK-815)", () => {
  it("still refuses a by-hand apply of a delivered target without AFK_SWITCH", () => {
    const r = refuseDirect({}, true);
    expect(r.status).toBe(4);
    expect(r.stderr).toContain("Refused: this is delivered");
  });

  it("hands AFK_SWITCH to the script's own switch_gap, and only there", () => {
    const hub = refuseDirect({ AFK_SWITCH: "1" }, true);
    expect(hub.status).toBe(0);
    expect(hub.stdout).toBe("gap checked\napplied\n");
    const other = refuseDirect({ AFK_SWITCH: "1" }, false);
    expect(other.status).toBe(4);
    expect(other.stderr).toContain("AFK_SWITCH is for the hub's install.sh in the cutover's gap (AFK-815), and nothing else");
    expect(other.stdout).not.toContain("applied");
  });

  it("lets a delivery through as before", () => {
    expect(refuseDirect({ AFK_DELIVERY_ID: "d1", AFK_SWITCH: "1" }, false).stdout).toContain("applied");
  });
});

describe("install.sh in the gap (AFK-815)", () => {
  const install = readFileSync(path.join(ROOT, "deploy/hub/install.sh"), "utf8");

  it("checks the gap and the promote guard against the same values, FINAL LSN laid over them, before anything changes", () => {
    const gapAt = install.indexOf("refuse_direct afk");
    const guardAt = install.indexOf('| bash "$DIR/promote-guard.sh" "$CTX"');
    expect(install.indexOf('VALUES+=(-f "$TMP/switch.yaml")')).toBeLessThan(gapAt);
    expect(install.slice(guardAt - 200, guardAt)).toContain('"${VALUES[@]}" --show-only templates/postgres.yaml');
    expect(install).toContain('--create-namespace "${VALUES[@]}"');
    for (const first of ["manifest <", "release openbao", "release afk-hub", "scale deploy/afk-hub"]) {
      expect(install.indexOf(first)).toBeGreaterThan(Math.max(gapAt, guardAt));
    }
  });

  it("takes AFK_FINAL_LSN only with AFK_SWITCH, and only well formed", () => {
    const hub = path.join(dir, "inst-env");
    mkdirSync(hub, { recursive: true });
    writeFileSync(path.join(hub, "hub.env"), "AFK_KUBE_CONTEXT=hub\nAFK_HUB_VALUES=values.yaml\n");
    const run = (env: Record<string, string>) =>
      spawnSync("bash", [path.join(ROOT, "deploy/hub/install.sh"), hub], {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: path.join(dir, `log-${n++}`), ...env },
      });
    const alone = run({ AFK_FINAL_LSN: "0/3000060" });
    expect(alone.status).toBe(2);
    expect(alone.stderr).toContain("AFK_FINAL_LSN is the cutover's alone");
    const bad = run({ AFK_SWITCH: "1", AFK_FINAL_LSN: "0/3000060; true" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("not the FINAL LSN the M5's switch command printed");
  });
});

/**
 * install.sh itself, applying under AFK_SWITCH with AFK_FINAL_LSN, on a copy
 * of afk's deploy/ committed and pinned here, against a helm that renders
 * afk-pg as the chart does (FINAL LSN read from the values laid over) and a
 * kubectl where the gap is open: the promote guard still refuses a replica
 * short of the FINAL LSN, before anything is installed.
 */
describe("install.sh's promote, by hand in the gap (AFK-815)", () => {
  const world = path.join(dir, "world");
  const bin = path.join(world, "bin");
  mkdirSync(bin, { recursive: true });
  const copy = path.join(world, "afk");
  mkdirSync(copy);
  // The suite's other files run deploy/hub/openbao's Python in this checkout, whose __pycache__ comes and goes mid-copy.
  cpSync(path.join(ROOT, "deploy"), path.join(copy, "deploy"), { recursive: true, filter: (src) => path.basename(src) !== "__pycache__" });
  git(copy, "init", "-q");
  git(copy, "add", ".");
  git(copy, "commit", "-q", "-m", "afk's deploy");
  const copyPin = git(copy, "rev-parse", "HEAD");
  const instOrigin = path.join(world, "origin");
  mkdirSync(path.join(instOrigin, "hub"), { recursive: true });
  git(instOrigin, "init", "-q", "-b", "main");
  writeFileSync(path.join(instOrigin, "afk.commit"), `${copyPin}\n`);
  writeFileSync(path.join(instOrigin, "hub/hub.env"), "AFK_KUBE_CONTEXT=hub\nAFK_HUB_VALUES=values.yaml\n");
  writeFileSync(path.join(instOrigin, "hub/values.yaml"), "name: test\n");
  git(instOrigin, "add", ".");
  git(instOrigin, "commit", "-q", "-m", "the promote");
  const instClone = path.join(world, "clone");
  git(world, "clone", "-q", instOrigin, instClone);
  writeFileSync(
    path.join(bin, "helm"),
    `#!/usr/bin/env bash
echo "helm $*" >> "$FAKE_LOG"
case "$*" in
  *"template afk-hub"*"templates/postgres.yaml"*)
    lsn=$(for a in "$@"; do [ -f "$a" ] && sed -n 's/^ *finalLsn: "\\(.*\\)"/\\1/p' "$a"; done | tail -1)
    printf -- '---\\nkind: Cluster\\nmetadata:\\n  name: afk-pg\\n  annotations:\\n    afk.dev/final-lsn: "%s"\\n    afk.dev/hub: "${HUB}"\\nspec:\\n  plugins:\\n    - isWALArchiver: true\\n      parameters:\\n        serverName: devsquad-hub-afk\\n' "$lsn" ;;
esac
`,
  );
  writeFileSync(
    path.join(bin, "kubectl"),
    `#!/usr/bin/env bash
echo "kubectl $*" >> "$FAKE_LOG"
case "$*" in
  *"get configmap afk-delivered"*) exit 0 ;;
  *"AFK_REAL_BOARD"*) printf false ;;
  *"get cluster afk-pg -o name"*) echo cluster.postgresql.cnpg.io/afk-pg ;;
  *"{.spec.replica.enabled}"*) printf true ;;
  *"{.status.currentPrimary}"*) printf afk-pg-1 ;;
  *"{.spec.bootstrap.recovery.database}"*) printf afk ;;
  *" exec "*)
    sql="\${@: -1}"
    case "$sql" in
      *to_regclass*) echo t ;;
      *"FROM board_moved"*) echo "${HUB}" ;;
      *pg_is_in_recovery*) echo t ;;
      *">="*) echo f ;;
      *pg_last_wal_replay_lsn*) echo 0/2FFFFF0 ;;
    esac ;;
esac
`,
  );
  chmodSync(path.join(bin, "helm"), 0o755);
  chmodSync(path.join(bin, "kubectl"), 0o755);

  it("passes the gap, then the promote guard refuses short of the FINAL LSN, and nothing is installed", () => {
    const log = path.join(world, "log");
    writeFileSync(log, "");
    const r = spawnSync("bash", [path.join(copy, "deploy/hub/install.sh"), path.join(instClone, "hub")], {
      encoding: "utf8",
      cwd: world,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, AFK_SWITCH: "1", AFK_FINAL_LSN: "0/3000060" },
    });
    expect(r.stdout).toContain(`✓ the cutover's gap: the M5 stopped behind its mark naming ${HUB}`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("✗ afk-pg is not promoted: the replica has replayed to 0/2FFFFF0, short of the M5's FINAL LSN 0/3000060");
    const calls = readFileSync(log, "utf8");
    expect(calls).not.toMatch(/helm .*upgrade|kubectl .* apply|scale deploy/);
  });
});
