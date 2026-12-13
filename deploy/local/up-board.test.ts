import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NODE, SIGNING, exe, APPLY, MANIFEST, docker, sandbox, ca, run, runTty, calls, openssl, psqlCalls, applied, BUILDS, LOCAL, archiveKeysMade } from "./up.fixture";

// The local sample's nightly export (AFK-10245), its releases, colleagues,
// real board, OpenBao and query_history's roles, run in the sandbox of
// up.fixture.ts, as up.test.ts runs its stop, start and CA renewal
// (AFK-14021). Nothing here reaches a Docker, a cluster or this checkout's
// own .state.
archiveKeysMade();

describe("deploy/local", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The nightly export's switch (AFK-10245).
  describe("AFK_LOCAL_BACKUPS", () => {
    const values = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
    const kept = (sb: { state: string }) => readFileSync(path.join(sb.state, "backups.env"), "utf8");
    const moves = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("move.py"));
    const installs = (sb: { calls: string; local: string }) => calls(sb).filter((c) => c === `install.sh ${path.join(sb.local, "hub")}`);
    // The archive key's private half as up.sh printed it: the one long base64 line under its heading.
    const printed = (out: string) => out.split("The archive key's private half")[1]?.split("\n").map((l) => l.trim()).find((l) => /^[A-Za-z0-9+/]{1000,}=*$/.test(l)) ?? null;
    const publicOf = (privateLine: string) => {
      const kind = "PRIVATE KEY";
      const pem = `-----BEGIN ${kind}-----\n${privateLine.match(/.{1,64}/g)!.join("\n")}\n-----END ${kind}-----\n`;
      return spawnSync("openssl", ["pkey", "-pubout", "-outform", "DER"], { cwd: tmpdir(), input: pem }).stdout.toString("base64");
    };
    // Every file under the sandbox, .state and the backups folder among them.
    const files = (root: string): string[] =>
      readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(root, e.name)) : [path.join(root, e.name)]));
    const up = (opts: Parameters<typeof sandbox>[0] = { cluster: true, node: true }) => {
      const sb = sandbox(opts);
      dir = sb.dir;
      ca(sb, 300);
      writeFileSync(path.join(sb.state, "openbao-init.txt"), "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n");
      writeFileSync(path.join(sb.dir, "mount-src"), path.join(sb.dir, "afk-local-backups"));
      return sb;
    };

    it("=1 makes both keys from OpenBao's recovery keys, asking nothing, prints the two halves once, keeps no private half, and schedules the export", () => {
      const sb = up();
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status, r.out).toBe(0);
      expect(moves(sb)).toEqual(["move.py --context kind-afk-local new-keys"]);
      expect(readFileSync(path.join(sb.dir, "move-keys"), "utf8")).toBe("key-one\nkey-two\n");
      const key = printed(r.out);
      expect(key).not.toBeNull();
      expect(r.out.split(key!)).toHaveLength(2);
      expect(r.out).toContain(`The signing key's public half ("afk local signing key"):\n\n    ${SIGNING}`);
      expect(r.out).toMatch(/Keep both in your password manager now/);
      // The hub's values name the public half of the key printed, and the export runs at 03:00 into the mount, keeping seven.
      expect(values(sb).export).toEqual({ archiveKey: publicOf(key!), signingKey: SIGNING, keep: 7, schedule: "0 3 * * *", hostPath: "/afk-backups", hostPathGroup: 20 });
      expect(statSync(path.join(sb.dir, "afk-local-backups")).mode & 0o777).toBe(0o770);
      expect(r.out).not.toContain("can't write to");
      // cluster-base's and the hub's, then the hub's again with its export.
      expect(installs(sb)).toEqual(["install.sh " + path.join(sb.local, "hub"), "install.sh " + path.join(sb.local, "hub"), "install.sh " + path.join(sb.local, "hub")]);
      expect(r.out).toContain(`the nightly export writes to ${path.join(sb.dir, "afk-local-backups")}`);
      // The switch and the public halves are kept, mode 600; the private half nowhere on disk.
      expect(kept(sb)).toBe(`LOCAL_BACKUPS=on\nLOCAL_ARCHIVE_KEY="${publicOf(key!)}"\nLOCAL_SIGNING_KEY="${SIGNING}"\n`);
      expect(statSync(path.join(sb.state, "backups.env")).mode & 0o777).toBe(0o600);
      expect(files(sb.dir).filter((f) => readFileSync(f, "latin1").includes(key!.slice(100, 200)))).toEqual([]);
    });

    it("a later run, with or without the variable, and up.sh --start, make no new keys and keep the export on", () => {
      const sb = up();
      expect(runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
      const first = values(sb).export;
      for (const [args, env] of [[[], {}], [[], { AFK_LOCAL_BACKUPS: "1" }], [["--start"], {}]] as const) {
        const r = run(sb, "up.sh", [...args], env);
        expect(r.status, r.out).toBe(0);
        expect(printed(r.out)).toBeNull();
        expect(values(sb).export).toEqual(first);
      }
      expect(moves(sb)).toHaveLength(1);
    });

    it("=0 turns the export off and says so, keeping the keys; =1 then turns it on again with them, printing nothing new", () => {
      const sb = up();
      expect(runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
      const first = values(sb).export;
      const off = run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "0" });
      expect(off.status, off.out).toBe(0);
      expect(off.out).toContain("the nightly export is off (AFK_LOCAL_BACKUPS=0)");
      expect(values(sb).export).toBeUndefined();
      expect(kept(sb)).toMatch(/^LOCAL_BACKUPS=off\nLOCAL_ARCHIVE_KEY="[A-Za-z0-9+/]{500,}=*"\n/);
      // Left out, it stays off.
      expect(values((run(sb, "up.sh"), sb)).export).toBeUndefined();
      const on = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(on.status, on.out).toBe(0);
      expect(printed(on.out)).toBeNull();
      expect(values(sb).export).toEqual(first);
      expect(moves(sb)).toHaveLength(1);
    });

    it("a folder in place of 1 turns it on into that folder, and a folder given after the cluster was made is named as not the one archives go to", () => {
      const sb = up({ cluster: false, node: true });
      const elsewhere = path.join(sb.dir, "synced", "afk");
      writeFileSync(path.join(sb.dir, "mount-src"), elsewhere);
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: elsewhere });
      expect(r.status, r.out).toBe(0);
      expect(readFileSync(path.join(sb.state, "kind.yaml"), "utf8")).toContain(`hostPath: "${elsewhere}", containerPath: /afk-backups`);
      expect(values(sb).export.hostPath).toBe("/afk-backups");
      expect(r.out).toContain(`the nightly export writes to ${elsewhere}`);
      writeFileSync(path.join(sb.dir, "cluster"), "");
      const later = path.join(sb.dir, "other");
      const again = run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: later });
      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain(`archives go to ${elsewhere}, the folder this cluster mounted when it was made, not ${later}`);
      expect(again.out).toContain(`the nightly export writes to ${elsewhere}`);
    });

    it("keys hub.env names keep working, and the switch makes no others", () => {
      const sb = up();
      const named = { AFK_EXPORT_ARCHIVE_KEY: "QVJDSElWRQ==", AFK_EXPORT_SIGNING_KEY: "U0lHTklORw==" };
      for (const env of [named, { ...named, AFK_LOCAL_BACKUPS: "1" }]) {
        const r = run(sb, "up.sh", [], env);
        expect(r.status, r.out).toBe(0);
        expect(values(sb).export).toMatchObject({ archiveKey: "QVJDSElWRQ==", signingKey: "U0lHTklORw==", schedule: "0 3 * * *" });
      }
      expect(moves(sb)).toEqual([]);
      // cluster-base's and the hub's, once a run: never the hub's again.
      expect(installs(sb)).toHaveLength(4);
    });

    it("on a cluster with no backups folder, makes the keys but schedules nothing, and prints the remake through an export and an import", () => {
      const sb = up();
      writeFileSync(path.join(sb.dir, "no-mount"), "");
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status, r.out).toBe(0);
      expect(printed(r.out)).not.toBeNull();
      expect(values(sb).export).not.toHaveProperty("schedule");
      expect(values(sb).export).not.toHaveProperty("hostPath");
      expect(r.out).toContain("only\n  export.sh exports, by hand");
      const steps = ["deploy/hub/export.sh deploy/local/hub --out", "cp openbao-init.txt backups.env ~/afk-local-keep/", "deploy/local/down.sh", "deploy/local/up.sh", "deploy/hub/import.sh deploy/local/hub", "rm -f deploy/local/.state/openbao-cells.done deploy/local/.state/openbao-board.done"];
      const at = steps.map((s) => r.out.indexOf(s));
      expect(at.every((i) => i > 0), r.out).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    });

    it("prints and keeps nothing where the signing key can't be made", () => {
      const sb = up();
      writeFileSync(path.join(sb.dir, "move-fails"), "");
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status).toBe(1);
      expect(printed(r.out)).toBeNull();
      expect(r.out).toContain("OpenBao already holds a signing key");
      expect(r.out).toContain("the signing key wasn't made, so the export isn't on");
      expect(kept(sb)).toMatch(/^LOCAL_BACKUPS=on\nLOCAL_ARCHIVE_KEY=""\n/);
    });

    it("makes no keys, and changes nothing, where its output isn't a terminal", () => {
      const sb = up();
      const r = run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status).toBe(1);
      expect(r.out).toContain("so it runs only in a terminal");
      expect(moves(sb)).toEqual([]);
      expect(calls(sb).filter((c) => /^(kind|install\.sh|helm|images\.sh)/.test(c))).toEqual([]);
      expect(existsSync(path.join(sb.state, "backups.env"))).toBe(false);
      // Keys already made print nothing, so a later run needs no terminal.
      expect(runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
      expect(run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
    });

    // bash before 5.1, as macOS's /bin/bash 3.2, writes a here-document's or here-string's
    // expanded body to a file in TMPDIR, so none may carry the private half to disk.
    it("feeds the private half through no here-document or here-string", () => {
      const code = readFileSync(path.join(LOCAL, "up.sh"), "utf8");
      const step = code.slice(code.indexOf('step "The nightly export\'s keys"'), code.indexOf("unset ARCHIVE_PRIVATE"));
      expect(step).toContain("$ARCHIVE_PRIVATE");
      expect(step.split("\n").filter((l) => !/^\s*#/.test(l) && /<<|\$\(\s*</.test(l))).toEqual([]);
    });

    it("keeps the private half out of bash -x's trace", () => {
      const sb = up();
      const r = spawnSync("python3", ["-I", "-c", `import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))`, "bash", "-x", path.join(sb.local, "up.sh")], {
        cwd: sb.dir,
        encoding: "utf8",
        timeout: 60_000,
        stdio: ["ignore", "pipe", "pipe"],
        env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test", AFK_LOCAL_BACKUPS: "1" },
      });
      const out = (r.stdout + r.stderr).replace(/\r\n/g, "\n");
      expect(r.status, out).toBe(0);
      const key = printed(out)!;
      expect(key).not.toBeNull();
      expect(out.split(key)).toHaveLength(2);
      expect(out).toContain("+ export_values");
    });

    it("says so where the export's user, in the folder's group as the node sees it, can't write there", () => {
      const sb = up();
      writeFileSync(path.join(sb.dir, "unwritable"), "");
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("✗ but the export's user (uid 1000, in the folder's group 20 as the node sees it) can't write to");
      expect(calls(sb)).toContain(`docker exec ${NODE} setpriv --reuid=1000 --regid=1000 --groups=20 sh -c touch /afk-backups/.afk-write-check && rm /afk-backups/.afk-write-check`);
    });

    it("says how to turn it on where nothing has", () => {
      const sb = up();
      const r = run(sb, "up.sh");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("no nightly export: AFK_LOCAL_BACKUPS=1 turns it on");
      expect(values(sb).export).toBeUndefined();
      expect(moves(sb)).toEqual([]);
    });
  });
});

describe("deploy/local, in a checkout of afk-releases/afk (AFK-12421)", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("in a checkout of afk-releases/afk, up.sh needs no buildx, packages nothing, and hands the release's chart to the hub and the cell", () => {
    // A checkout of afk-releases/afk (AFK-12421): images.sh pulled afk's
    // published images and the release's own chart package, so nothing is
    // built or packaged here, and buildx isn't needed.
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "no-buildx"), "");
    const chart = path.join(sb.dir, "chart");
    mkdirSync(path.join(chart, "afk-cell"), { recursive: true });
    writeFileSync(path.join(chart, "afk-cell", "Chart.yaml"), "apiVersion: v2\nname: afk-cell\nversion: 0.3.9\n");
    const tgz = path.join(sb.dir, "afk-cell-0.3.9.tgz");
    spawnSync("tar", ["-czf", tgz, "-C", chart, "afk-cell"], { cwd: sb.dir });
    const digest = `sha256:${createHash("sha256").update(readFileSync(tgz)).digest("hex")}`;
    mkdirSync(path.join(sb.dir, "more"), { recursive: true });
    writeFileSync(path.join(sb.dir, "more", "git"), `case "$*" in *trailers:key=Published-from*) echo fedcba9876543210fedcba9876543210fedcba98; exit 0 ;; esac\n`);
    writeFileSync(path.join(sb.dir, "more", "images.sh"),
      `[ "\${1:-}" = push ] || printf 'HUB_DIGEST=sha256:00\\nSHELL_DIGEST=sha256:5e11\\nRUNNER=afk/runner:fedcba987654\\nTOOLCHAIN=afk/default:fedcba987654\\nAGENT_IMAGE=afk/agent:0a9e00000000@sha256:a6e\\nCHART_TGZ=${tgz}\\n' > "${sb.local}/.state/images.env"; exit 0\n`);
    for (const s of ["install.sh", "publish.sh"]) writeFileSync(path.join(sb.dir, "more", s), `echo "$me AFK_CELL_CHART=\${AFK_CELL_CHART:-}" >> "${sb.dir}/charts-handed"\n`);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("== afk's images, as afk published fedcba987654");
    expect(calls(sb).filter((c) => c.startsWith("package.sh"))).toEqual([]);
    const handed = readFileSync(path.join(sb.dir, "charts-handed"), "utf8").trim().split("\n");
    expect(handed).toContain(`publish.sh AFK_CELL_CHART=${tgz}`);
    expect(handed.filter((l) => l.startsWith("install.sh")).at(-1)).toBe(`install.sh AFK_CELL_CHART=${tgz}`);
    const values = readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8");
    expect(values).toContain("version: 0.3.9");
    expect(values).toContain(`digest: ${digest}`);
  });
});

// A kind cluster gone while .state was kept (AFK-11865): its CA key and OpenBao went with it.
describe("deploy/local: a kind cluster gone with .state kept", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const KEY_GONE = "✗ the kind cluster that held the sample's CA key and OpenBao is gone";
  const INSTALLS = /^(images\.sh|install\.sh|publish\.sh|package\.sh|helm)/;

  it("up.sh on a new cluster, with .state's CA kept and its key gone, stops with a line saying to start again", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "ca-secret-gone"), "");
    const crt = path.join(sb.state, "ca.crt");
    const before = readFileSync(crt, "utf8");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${KEY_GONE}, and ${sb.state} was kept: run deploy/local/down.sh, then deploy/local/up.sh, and trust the new ${crt}`);
    expect(r.out).not.toContain("nightly export's keys");
    expect(readFileSync(crt, "utf8")).toBe(before);
    expect(calls(sb).filter((c) => INSTALLS.test(c) || c.includes("create secret tls"))).toEqual([]);
  });

  it("up.sh, stopping on a lost CA key, says to keep backups.env across the remake where there is one", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "ca-secret-gone"), "");
    writeFileSync(path.join(sb.state, "backups.env"), "LOCAL_BACKUPS=\n");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`To keep the nightly export's keys, copy ${path.join(sb.state, "backups.env")} out before down.sh`);
  });

  it("up.sh with no CA Secret but the key still in .state goes on and puts the key into the cluster", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "ca-secret-gone"), "");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(KEY_GONE);
    expect(calls(sb).some((c) => c.includes("-n cert-manager create secret tls afk-local-ca"))).toBe(true);
    expect(readdirSync(sb.state).filter((f) => f.startsWith("ca.key"))).toEqual([]);
  });

  it("up.sh stops without the line where the cluster's API fails reading the CA Secret", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "ca-read-fails"), "");
    const r = run(sb, "up.sh");
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain(KEY_GONE);
    expect(calls(sb).filter((c) => INSTALLS.test(c))).toEqual([]);
  });
});

/*
 * The sample as the real board (AFK-10249): its hub runs with realBoard
 * true, OpenBao set up for the board by board.py, and a sample that ran as a
 * fixture board exports before its first boot as the real board, which
 * moves its secrets into OpenBao; or, with no export set up, stays a fixture
 * board until told.
 */

describe("deploy/local's colleagues (AFK-13408)", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ADA = "ada@acme.example";
  const GRACE = "grace@globex.example";
  const sample = () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    return sb;
  };
  const listed = (sb: { state: string }) => {
    const f = path.join(sb.state, "people");
    return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : null;
  };
  const dexPeople = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "dex-people.yaml"), "utf8")).people;
  const digest = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).shells.image.digest;
  // The Secret the chart names for a colleague: the first 10 hex of the email's sha256.
  const secretOf = (email: string) => `dex-person-${createHash("sha256").update(email).digest("hex").slice(0, 10)}`;
  const shellCalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("kubectl") && c.includes("afk-shells"));

  it("keeps the list in .state/people at mode 600, lowercased and once each, and hands it to both of Dex's installs", () => {
    const sb = sample();
    writeFileSync(path.join(sb.state, "tailnet"), "mac.tail1234.ts.net\n");
    writeFileSync(path.join(sb.dir, "door-holds-dex"), "");
    exe(path.join(sb.dir, "deploy", "hub", "install.sh"), `echo "hub install.sh $*" >> "${sb.calls}"\nrm -f "${path.join(sb.dir, "door-holds-dex")}"`);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: `Ada@Acme.example, ${GRACE} ${ADA}` });
    expect(r.status, r.out).toBe(0);
    expect(listed(sb)).toEqual([ADA, GRACE]);
    expect(statSync(path.join(sb.state, "people")).mode & 0o777).toBe(0o600);
    expect(dexPeople(sb)).toEqual([ADA, GRACE]);
    const dex = calls(sb).filter((c) => c.startsWith("helm") && c.includes("upgrade --install dex"));
    expect(dex).toHaveLength(2);
    for (const d of dex) expect(d).toContain(`-f ${path.join(sb.state, "dex-people.yaml")}`);
  });

  it("keeps the list on a run without the setting and on up.sh --start, replaces it with a list, and empties it with none", () => {
    const sb = sample();
    expect(run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: `${ADA},${GRACE}` }).status).toBe(0);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(listed(sb)).toEqual([ADA, GRACE]);
    expect(dexPeople(sb)).toEqual([ADA, GRACE]);
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_PEOPLE: "none" });
    expect(r.status, r.out).toBe(0);
    expect(listed(sb)).toEqual([ADA, GRACE]);
    expect(run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: GRACE }).status).toBe(0);
    expect(listed(sb)).toEqual([GRACE]);
    expect(dexPeople(sb)).toEqual([GRACE]);
    expect(run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: "none" }).status).toBe(0);
    expect(listed(sb)).toEqual([]);
    expect(dexPeople(sb)).toEqual([]);
  });

  it.each([
    ["something that isn't an email", `${ADA} grace`, "not grace"],
    ["the Admin", `${ADA},admin@afk.localhost`, "never admin@afk.localhost"],
  ])("refuses %s before changing anything, keeping the list", (_, given, says) => {
    const sb = sample();
    writeFileSync(path.join(sb.state, "people"), `${GRACE}\n`);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: given });
    expect(r.status).toBe(1);
    expect(r.out).toContain(says);
    expect(r.out).not.toContain("== ");
    expect(calls(sb).filter((c) => /^(kind|kubectl|helm)/.test(c) || BUILDS.test(c))).toEqual([]);
    expect(listed(sb)).toEqual([GRACE]);
  });

  it("prints the command that reads each colleague's password, and reads none itself", () => {
    const sb = sample();
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: `${ADA} ${GRACE}` });
    expect(r.status, r.out).toBe(0);
    for (const email of [ADA, GRACE]) {
      expect(r.out).toContain(`    ${email}\n      kubectl --context kind-afk-local -n dex get secret ${secretOf(email)} -o jsonpath='{.data.password}' | base64 -d; echo\n`);
    }
    expect(calls(sb).filter((c) => c.includes("dex-person-") || c.includes("secret dex-admin"))).toEqual([]);
    expect(secretOf(ADA)).toBe("dex-person-2a1322415f");
    // Prints nothing of colleagues where there are none.
    const none = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: "none" });
    expect(none.out).not.toContain("dex-person-");
  });

  it("takes the terminal away while anyone is listed, deleting afk-shells' pods once the hub is upgraded, and puts it back once the list is emptied", () => {
    const sb = sample();
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: ADA });
    expect(r.status, r.out).toBe(0);
    expect(digest(sb)).toBe("");
    expect(r.out).toContain("no terminal of anyone's own while colleagues are on the sample");
    const made = calls(sb);
    const shells = shellCalls(sb);
    expect(shells).toEqual([
      "kubectl --context kind-afk-local -n afk-shells delete pods --all --ignore-not-found",
      "kubectl --context kind-afk-local wait --for=delete namespace/afk-shells --timeout=300s",
    ]);
    const install = made.findIndex((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub")));
    const rollout = made.findIndex((c) => c.includes("rollout status deployment/afk-hub"));
    expect(install).toBeGreaterThan(-1);
    expect(rollout).toBeGreaterThan(install);
    expect(made.indexOf(shells[0])).toBeGreaterThan(rollout);
    expect(made.indexOf(shells[1])).toBeGreaterThan(made.indexOf(shells[0]));

    rmSync(sb.calls);
    const back = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: "none" });
    expect(back.status, back.out).toBe(0);
    expect(digest(sb)).toBe("sha256:5e11");
    expect(shellCalls(sb)).toEqual([]);
    expect(back.out).not.toContain("no terminal of anyone's own");
  });
});

describe("deploy/local's real board", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const values = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
  const keys = "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n";
  const LEFT = ["/data/afk/accounts/personal.token", "/data/secrets/connections/acme/k1.json"];
  // A sample that has run as a fixture board, and the server's record of its move, written after up.sh began.
  function fixtureSample(opts: { export: boolean }) {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "openbao-init.txt"), keys);
    writeFileSync(path.join(sb.dir, "real"), "false");
    if (opts.export) writeFileSync(path.join(sb.dir, "export"), "");
    writeFileSync(path.join(sb.dir, "moved.json"), JSON.stringify({ at: new Date(Date.now() + 60_000).toISOString(), files: [...LEFT, "/data/afk/accounts/gone.token"], failed: [] }));
    writeFileSync(path.join(sb.dir, "left"), LEFT.join("\n") + "\n");
    return sb;
  }

  it("exports a sample that ran as a fixture board, sets OpenBao up for the board, then upgrades it to the real board, and lists the files the move left", () => {
    const sb = fixtureSample({ export: true });
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(values(sb).realBoard).toBe(true);
    const made = calls(sb);
    const exported = made.findIndex((c) => c.startsWith(`export.sh ${path.join(sb.local, "hub")} --out ${path.join(sb.dir, "afk-local-backups")}/afk-local-before-openbao-`));
    const board = made.indexOf("board.py --context kind-afk-local --keys-stdin --yes");
    // cluster-base's install.sh and then the hub's both take the hub directory: only the first comes before board.py.
    const installs = made.flatMap((c, i) => (c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub")) ? [i] : []));
    expect(exported).toBeGreaterThan(-1);
    expect(board).toBeGreaterThan(exported);
    expect(installs).toHaveLength(2);
    expect(installs[1]).toBeGreaterThan(board);
    expect(readFileSync(path.join(sb.dir, "board-keys"), "utf8")).toBe("key-one\nkey-two\n");
    // Each file still there, and the command that deletes them; up.sh deletes none.
    expect(r.out).toContain(`    ${LEFT[0]}\n    ${LEFT[1]}\n`);
    expect(r.out).not.toContain("gone.token");
    expect(r.out).toContain(`kubectl --context kind-afk-local -n afk exec deploy/afk-hub -c afk -- rm -f ${LEFT.join(" ")}`);
    expect(made.filter((c) => c.includes("rm -f /data"))).toEqual([]);
  });

  it("with no export set up, keeps the hub a fixture board, moves nothing, and says how to go on", () => {
    const sb = fixtureSample({ export: false });
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(values(sb).realBoard).toBe(false);
    expect(calls(sb).filter((c) => /^(export\.sh|board\.py)/.test(c))).toEqual([]);
    // The rest of the sample is upgraded as ever.
    expect(calls(sb).some((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "cells", "local")))).toBe(true);
    expect(r.out).toContain("turn its nightly export on");
    expect(r.out).toContain("AFK_LOCAL_BACKUPS=1");
    expect(r.out).toContain("AFK_LOCAL_MOVE_WITHOUT_EXPORT=1");
    expect(r.out).not.toContain("secrets are in OpenBao");
  });

  it("with the switch turning the export on this run, moves nothing yet and says the next run exports, then moves (AFK-10245)", () => {
    const sb = fixtureSample({ export: false });
    writeFileSync(path.join(sb.state, "openbao-init.txt"), "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n");
    const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
    expect(r.status).toBe(1);
    expect(values(sb).realBoard).toBe(false);
    expect(values(sb).export).toMatchObject({ signingKey: SIGNING });
    expect(calls(sb).filter((c) => /^(export\.sh|board\.py)/.test(c))).toEqual([]);
    expect(r.out).toContain("Its nightly export is on now, so run");
    expect(r.out).not.toContain("AFK_LOCAL_MOVE_WITHOUT_EXPORT=1");
  });

  it("goes on without an export where AFK_LOCAL_MOVE_WITHOUT_EXPORT=1 says so", () => {
    const sb = fixtureSample({ export: false });
    const r = run(sb, "up.sh", [], { AFK_LOCAL_MOVE_WITHOUT_EXPORT: "1" });
    expect(r.status, r.out).toBe(0);
    expect(values(sb).realBoard).toBe(true);
    expect(calls(sb).filter((c) => c.startsWith("export.sh"))).toEqual([]);
    expect(calls(sb)).toContain("board.py --context kind-afk-local --keys-stdin --yes");
    expect(r.out).toContain("secrets are in OpenBao");
  });

  it("on a sample already the real board, exports nothing, lists nothing, and runs board.py again only once it changes", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "openbao-init.txt"), keys);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("board.py"))).toHaveLength(1);
    expect(calls(sb).filter((c) => c.startsWith("export.sh"))).toEqual([]);
    writeFileSync(path.join(sb.dir, "deploy", "hub", "openbao", "board.py"), readFileSync(path.join(sb.dir, "deploy", "hub", "openbao", "board.py"), "utf8") + "\n# changed\n");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("board.py"))).toHaveLength(2);
    expect(r.out).not.toContain("secrets are in OpenBao");
  });

  it("stops where the server's move hasn't ended, naming its log", () => {
    const sb = fixtureSample({ export: true });
    rmSync(path.join(sb.dir, "moved.json"));
    exe(path.join(sb.dir, "bin", "sleep"), "exit 0");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("hasn't finished moving the board's secrets into OpenBao");
  });

  it("names AFK_TIME_ZONE as the hub's timeZone, and refuses one that isn't a time zone before changing anything", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh", [], { AFK_TIME_ZONE: "Europe/Paris" }).status).toBe(0);
    expect(values(sb).timeZone).toBe("Europe/Paris");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(values(sb).timeZone).toBeUndefined();
    const before = calls(sb).length;
    const r = run(sb, "up.sh", [], { AFK_TIME_ZONE: "Mars/Olympus" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("AFK_TIME_ZONE is an IANA time zone, such as Europe/Paris: not Mars/Olympus");
    expect(calls(sb).slice(before).filter((c) => /^(kind|kubectl|helm)|install\.sh/.test(c))).toEqual([]);
  });
});

describe("deploy/local's OpenBao", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a sample whose first init.py failed after its keys is set up by the next up.sh, never initialised again (AFK-10817)", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // A new sample: no OpenBao yet, so up.sh runs init.py, which prints the keys
    // and then fails, as an OpenBao not yet active refused its first mount.
    rmSync(path.join(sb.state, "openbao-init.txt"));
    rmSync(path.join(sb.state, "openbao-cells.done"));
    const init = path.join(sb.dir, "deploy", "hub", "openbao", "init.py");
    writeFileSync(init, `import sys\nopen("${sb.calls}", "a").write("init.py\\n")\n` +
      `print("Recovery keys:\\n  1. key-one\\n  2. key-two\\n  3. key-three", flush=True)\nsys.exit("✗ POST sys/mounts/afk: HTTP 307")\n`);
    const first = run(sb, "up.sh");
    const set = (r: { status: number | null; out: string }) => ({
      failed: r.status !== 0,
      refused: r.out.includes("✗ POST sys/mounts/afk: HTTP 307"),
      inits: calls(sb).filter((c) => c === "init.py").length,
      board: calls(sb).includes("board.py --context kind-afk-local --keys-stdin --yes"),
      cells: calls(sb).includes("cells.py --context kind-afk-local --keys-stdin"),
    });
    expect(set(first), first.out).toEqual({ failed: true, refused: true, inits: 1, board: false, cells: false });
    // Run again: the keys are kept, so board.py and cells.py make the mounts and roles from them.
    const again = run(sb, "up.sh");
    const piped = (f: string) => readFileSync(path.join(sb.dir, f), "utf8");
    expect({ ...set(again), keys: [piped("board-keys"), piped("keys")] }, again.out).toEqual({
      failed: false, refused: false, inits: 1, board: true, cells: true, keys: ["key-one\nkey-two\n", "key-one\nkey-two\n"],
    });
  });
});

describe("deploy/local: query_history's roles", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // query_history on the sample (AFK-10248): the chart's roles' settings,
  // applied once to an afk-pg made before history was on.
  it("up.sh gives an afk-pg made before history its roles' settings once, as superuser in the primary, and restarts afk-hub to grant them", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "pg-settings"), "12\n");
    writeFileSync(path.join(sb.dir, "pg-grants"), "2\n");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(applied(sb)).toEqual(APPLY.map((l) => `${l};`));
    expect(psqlCalls(sb).every((c) => c === "kubectl --context kind-afk-local -n afk exec -i afk-pg-1 -c postgres -- psql -U postgres -d afk -v ON_ERROR_STOP=1 -qAt")).toBe(true);
    const made = calls(sb);
    expect(made).toContain("helm --kube-context kind-afk-local get manifest afk-hub --namespace afk");
    const restart = made.indexOf("kubectl --context kind-afk-local -n afk rollout restart deployment/afk-hub");
    expect(restart).toBeGreaterThan(made.findIndex((c) => c.includes(" psql ")));
    expect(restart).toBeGreaterThan(made.findIndex((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub"))));
    expect(r.out).toContain("✓ query_history's roles' settings, applied to afk-pg once");
    expect(r.out).toContain("✓ afk-hub restarted, to grant query_history's roles");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("history."))).toEqual([]);

    // Again, and on a start: nothing applied, nothing restarted.
    writeFileSync(sb.calls, "");
    const again = run(sb, "up.sh");
    expect(again.status, again.out).toBe(0);
    expect(applied(sb)).toHaveLength(APPLY.length);
    expect(calls(sb).filter((c) => c.includes("rollout restart"))).toEqual([]);
    expect(again.out).not.toContain("query_history's roles");
    writeFileSync(sb.calls, "");
    expect(run(sb, "up.sh", ["--start"]).status).toBe(0);
    expect(psqlCalls(sb)).toEqual([]);
    expect(applied(sb)).toHaveLength(APPLY.length);
  });

  it("up.sh on a sample made with history on applies nothing and restarts nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(psqlCalls(sb).length).toBeGreaterThan(0);
    expect(applied(sb)).toEqual([]);
    expect(calls(sb).filter((c) => c.includes("rollout restart"))).toEqual([]);
  });

  it("up.sh restarts afk-hub where the roles' settings hold but the server never granted them", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "pg-grants"), "2\n");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(applied(sb)).toEqual([]);
    expect(calls(sb)).toContain("kubectl --context kind-afk-local -n afk rollout restart deployment/afk-hub");
  });

  it("up.sh stops, saying so, where the settings still don't hold once applied", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "pg-settings"), "1\n");
    writeFileSync(path.join(sb.dir, "pg-stuck"), "");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("afk-pg still lacks query_history's roles' settings after applying them");
    expect(calls(sb).filter((c) => c.startsWith("install.sh") && c.includes(path.join("cells", "local")))).toEqual([]);
  });

  it("up.sh touches no afk-pg where the hub's values leave history off", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "manifest.yaml"), MANIFEST.replace(/^ {6}post[\s\S]*$/m, ""));
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(psqlCalls(sb)).toEqual([]);
  });
});
