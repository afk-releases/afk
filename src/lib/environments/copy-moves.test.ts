import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { setSettingQuietly } from "../store/bound/settings";
import { throwawayConfig } from "../afk-tools/throwaway";
import { logLines, sealKey, unseal } from "../delivery/throwaway-job";
import { archiveFileOf, CUT_OFF, CUT_OFF_RUNNING, MOVE_KEPT_MS, moveDeps, moveRecords, movesHere, MOVE_PRELUDE, MOVE_SCRIPTS, startMove, sweepCopyMoves, tamper } from "./copy-moves";
import { fullCopyDeps, keepRecovery, sealArg, withoutSealed } from "./full-copies";
import type { FullCopy } from "./full-copy-lines";

/**
 * An installation's move between a holder's full copies (AFK-10068): the
 * recovery keys handed back sealed, the four runs and what each hands afk,
 * the refusals, an import after the exported copy has ended (AFK-10307), and
 * that afk keeps nothing past the holder's todo's close or a week from the
 * first export, nor writes back what the sweep deleted (AFK-10437, AFK-10436).
 */

const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"], { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const config = throwawayConfig.parse({
  namespace: "afk-sandbox",
  serviceAccount: "sandbox-runner",
  subscription: "00000000-0000-0000-0000-000000000000",
  location: "uksouth",
  stateAccount: "state",
  stateContainer: "tfstate",
  keep: ["afk-sandbox-rg"],
  ceiling: 200,
  currency: "GBP",
  proxy: "192.0.2.20:3128",
  mirror: "http://192.0.2.21:8080",
});
const sandbox = { toolName: "terraform-throwaway", step: "hub-infra", config, context: "afk-devsquad", credential: null, spec: { kind: "terraform-job", repo: "afk-deploy" } } as never;
const product = { id: "p", slug: "afk", name: "afk", repos: [{ name: "afk" }] } as never;
const A = "afk-tw-afk-7-copy";
const B = "afk-tw-afk-7-copy2";
const RECOVERY_A = "a1\na2\na3";
const RECOVERY_B = "b1\nb2\nb3";

function copy(group: string, o: Partial<FullCopy> = {}): FullCopy {
  return { group, product: "p", ref: "AFK-7", holder: "session:s7", sha: "7".repeat(40), name: group.endsWith("2") ? "copy2" : "copy", nodes: "one", state: "ready", step: "ready", output: "", requestedAt: new Date(0).toISOString(), ...o };
}

const real = { ...moveDeps, keys: { ...moveDeps.keys } };
const realFull = { ...fullCopyDeps };
afterEach(async () => {
  Object.assign(moveDeps, real, { keys: { ...real.keys } });
  Object.assign(fullCopyDeps, realFull);
  await setSettingQuietly("copy_move_runs", "{}");
  await setSettingQuietly("copy_moves_held", "{}");
  movesHere().clear();
});

/** A world of two ready copies held by s7, with each run's Job stood in: what each run was handed. */
function world(copies = [copy(A), copy(B)]) {
  const home = mkdtempSync(path.join(tmpdir(), "afk-move-"));
  mkdirSync(path.join(home, "copy-moves"), { mode: 0o700 });
  const kept: Record<string, Record<string, string>> = {};
  const creds: Record<string, { recovery?: string }> = { [A]: { recovery: RECOVERY_A }, [B]: { recovery: RECOVERY_B } };
  const jobs: { phase: string; files: Record<string, string>; env: Record<string, string>; script: string }[] = [];
  const job: { out: (phase: string, env: Record<string, string>) => string; active: number } = { out: () => "✓", active: 0 };
  moveDeps.copies = async () => copies;
  moveDeps.sandboxOf = async () => sandbox;
  moveDeps.home = () => home;
  moveDeps.pollMs = 1;
  moveDeps.activeMoveJobs = async () => job.active;
  moveDeps.productOf = async () => product;
  moveDeps.todoOpen = async () => true;
  moveDeps.credentialOf = (async (g: string) => ({ server: "https://x", ca: "", token: "t", expires: "", ...creds[g] })) as never;
  moveDeps.keepRecovery = async (g, r) => void (creds[g] = { recovery: r });
  moveDeps.packTree = async () => ["copy-move-a"];
  moveDeps.runOnCopy = (async (_p: unknown, _s: unknown, c: FullCopy, phase: string, files: Record<string, string>, manifestOf: (j: string, s: string, h: string) => Record<string, unknown>) => {
    const m = manifestOf(`copy-${phase}-x`, "sec", "host") as { spec: { template: { spec: { containers: { env: { name: string; value: string }[]; command: string[] }[] } } } };
    const container = m.spec.template.spec.containers[0];
    const env = Object.fromEntries(container.env.map((e) => [e.name, e.value]));
    jobs.push({ phase: `${c.group}:${phase}`, files, env, script: container.command.join(" ") });
    return job.out(phase, env);
  }) as never;
  moveDeps.keys = {
    read: async (ref) => (kept[ref] as never) ?? null,
    write: async (ref, k) => void (kept[ref] = { ...k } as never),
    remove: async (ref) => void delete kept[ref],
  };
  return { home, kept, creds, jobs, job };
}

/** Wait for a copy's run to end, as a holder calling again would. */
async function ended(group: string) {
  for (let i = 0; i < 200; i++) {
    const r = (await moveRecords()).runs[group];
    if (r && r.state !== "running") return r;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error(`${group}'s run didn't end`);
}

describe("a copy's recovery keys, handed back sealed (AFK-10068)", () => {
  it.runIf(hasPython)("seal.py seals as unseal reads, a block a piece, with nothing of the input in what it prints", () => {
    const seal = sealKey();
    const secret = "recovery-one\nrecovery-two\nrecovery-three\n" + "x".repeat(700);
    const out = execFileSync("python3", ["-I", path.resolve("deploy/copy/seal.py"), sealArg(seal.publicPem)], { cwd: tmpdir(), input: secret }).toString().trim();
    expect(out).not.toContain("recovery");
    expect(unseal(seal.privateKey, out)).toBe(secret.trim());
  });

  it("are kept beside the copy's admin credential, refused where fewer than two came", async () => {
    const kept: unknown[] = [];
    fullCopyDeps.credentialOf = async () => ({ server: "s", ca: "c", token: "t", expires: "e" });
    fullCopyDeps.keepCredential = async (_g, c) => void kept.push(c);
    await keepRecovery("g", " k1 \nk2\nk3\n");
    expect(kept).toEqual([{ server: "s", ca: "c", token: "t", expires: "e", recovery: "k1\nk2\nk3" }]);
    await expect(keepRecovery("g", "k1")).rejects.toThrow(/needs two/);
  });

  it("leave no sealed line in the log a copy's holder reads", () => {
    expect(withoutSealed("== OpenBao\nAFK-RECOVERY: c2VhbGVk\n✓ up\nAFK-SIGNING: eA==\nAFK-MOVE-SHA: ab")).toBe("== OpenBao\n✓ up");
  });

  it("are handed back by the rest phase alone, as its last line, sealed", () => {
    const install = readFileSync("deploy/copy/install.sh", "utf8");
    expect(install).toMatch(/seal\.py" "\$AFK_COPY_SEAL" > "\$STATE\/recovery\.sealed"/);
    expect(install.trimEnd().split("\n").at(-1)).toBe('[ ! -s "$STATE/recovery.sealed" ] || echo "AFK-RECOVERY: $(cat "$STATE/recovery.sealed")"');
    // The clear keys go to cells.py and seal.py alone, and the file is deleted.
    expect(install).toContain('rm -f "$STATE/openbao-init.txt"');
  });
});

describe("an installation's move between a holder's copies (AFK-10068)", () => {
  it.runIf(hasPython)("makes the keys, exports into afk's keeping and imports into the other copy, each a Job on that copy alone", async () => {
    const w = world();
    const signing = "MCowBQYDK2VwAyEA" + "s".repeat(28);
    const archive = Buffer.from("sealed-archive-bytes");
    const sha = (await import("node:crypto")).createHash("sha256").update(archive).digest("hex");
    w.job.out = (phase, env) => {
      if (phase === "move-keys") {
        const seal = execFileSync("python3", ["-I", path.resolve("deploy/copy/seal.py"), env.AFK_COPY_SEAL], { cwd: tmpdir(), input: signing }).toString().trim();
        return `== The signing key\n✓ the hub's export is set\nAFK-SIGNING: ${seal}`;
      }
      if (phase === "move-export") return `== export.sh\nAFK-MOVE-SHA: ${sha}\n✓ afk holds the archive`;
      return "✓ imported";
    };
    const fetched: string[] = [];
    moveDeps.fetchArchive = async (g, file) => (fetched.push(g), writeFileSync(file, archive, { mode: 0o600 }), { bytes: archive.length, sha256: sha });
    const put: { group: string; tampered: boolean }[] = [];
    moveDeps.putArchive = async (group, _file, tampered) => void put.push({ group, tampered });

    const keys = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" });
    expect(keys.state).toBe("running");
    expect((await ended(A)).state).toBe("succeeded");
    // Only the public half of the archive key and the copy's own recovery keys went into the run.
    expect(Object.keys(w.jobs[0].files).sort()).toEqual(["archive-key.pub", "recovery"]);
    expect(w.jobs[0].files.recovery).toBe(RECOVERY_A);
    expect(w.kept["AFK-7"].signingPub).toBe(signing);
    expect(w.kept["AFK-7"].archiveKey).toMatch(/^MII/);
    // The holder reads neither key.
    const read = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" });
    expect(read.state).toBe("succeeded");
    expect(JSON.stringify(read)).not.toContain(w.kept["AFK-7"].archiveKey.slice(0, 40));
    expect(read.output).not.toContain("AFK-SIGNING");

    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" });
    expect((await ended(A)).state).toBe("succeeded");
    expect(fetched).toEqual([A]);
    const file = archiveFileOf("AFK-7", w.home);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await moveRecords()).held["afk-7"].exported).toMatchObject({ bytes: archive.length, sha256: sha });
    // A's recovery keys, kept with the move's own for an import after A has ended.
    expect(w.kept["AFK-7"].recoveryFrom).toBe(RECOVERY_A);

    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import" });
    expect((await ended(B)).state).toBe("succeeded");
    const imp = w.jobs.at(-1)!;
    expect(imp.phase).toBe(`${B}:move-import`);
    expect(imp.files).toEqual({ "archive-key": w.kept["AFK-7"].archiveKey, "signing-key": signing, recovery: RECOVERY_B, "recovery-from": RECOVERY_A });
    expect(put).toEqual([{ group: B, tampered: false }]);
    // B's OpenBao is A's now, and opens with A's recovery keys.
    expect(w.creds[B].recovery).toBe(RECOVERY_A);
    // No Job carried a kubeconfig of another copy, or ran on the holder's commit's scripts other than through the tree.
    for (const j of w.jobs) expect(j.script).toContain("cd /tmp/work &&");
  });

  it("imports a tampered archive and one checked against another hub's signing key, for the holder to see refused", async () => {
    const w = world();
    w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB", signingPub: "SIGN", recoveryFrom: RECOVERY_A };
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, keysAt: "t", exported: { at: "t", bytes: 4, sha256: "x" } } }));
    writeFileSync(archiveFileOf("AFK-7", w.home), "abcd");
    w.job.out = () => {
      throw Object.assign(new Error("job afk-sandbox/copy-move-import-x failed"), { output: "✗ refused: nothing was written to this hub" });
    };
    const put: boolean[] = [];
    moveDeps.putArchive = async (_g, _f, tampered) => void put.push(tampered);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import", spoil: "tampered" });
    const t = await ended(B);
    expect(t.state).toBe("failed");
    expect(put).toEqual([true]);
    const read = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import", spoil: "tampered" });
    expect(read.next).toMatch(/^refused, as a tampered archive should be/);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import", spoil: "foreign" });
    await ended(B);
    expect(w.jobs.at(-1)!.files["signing-key"]).not.toBe("SIGN");
    expect(w.jobs.at(-1)!.files["signing-key"]).toMatch(/^MCowBQYDK2Vw/);
    // A spoiled import leaves the target's recovery keys as they were.
    expect(w.creds[B].recovery).toBe(RECOVERY_B);
  });

  it("refuses a run on a copy the caller doesn't hold, and an archive another holder's copy made", async () => {
    const w = world([copy(A), copy(B, { holder: "session:other" })]);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "keys" })).rejects.toThrow(/you hold no full copy afk-tw-afk-7-copy2/);
    await expect(startMove(product, { holder: "session:s9", ref: "AFK-7", second: false, run: "keys" })).rejects.toThrow(/afk runs a move only on a copy its caller holds/);
    // A held archive from another holder's copy, imported by s7.
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:other", from: B, keysAt: "t", exported: { at: "t", bytes: 1, sha256: "x" } } }));
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "import" })).rejects.toThrow(/another holder's copy/);
    // Another holder's archive, though the copy that made it has ended.
    moveDeps.copies = async () => [copy(A)];
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "import" })).rejects.toThrow(/another holder's copy/);
    // Into the copy it came from.
    moveDeps.copies = async () => [copy(A), copy(B, { holder: "session:other" })];
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, fromAt: copy(A).requestedAt, keysAt: "t", exported: { at: "t", bytes: 1, sha256: "x" } } }));
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "import" })).rejects.toThrow(/the archive came from afk-tw-afk-7-copy: import it into another copy of yours/);
    expect(w.jobs).toEqual([]);
  });

  it.runIf(hasPython)("imports into a fresh copy once the exported one has ended, with the ended copy's recovery keys afk kept (AFK-10307)", async () => {
    const w = world([copy(A)]);
    const signing = "MCowBQYDK2VwAyEA" + "s".repeat(28);
    const archive = Buffer.from("sealed-archive-bytes");
    const sha = (await import("node:crypto")).createHash("sha256").update(archive).digest("hex");
    w.job.out = (phase, env) =>
      phase === "move-keys"
        ? `AFK-SIGNING: ${execFileSync("python3", ["-I", path.resolve("deploy/copy/seal.py"), env.AFK_COPY_SEAL], { cwd: tmpdir(), input: signing }).toString().trim()}`
        : phase === "move-export"
          ? `AFK-MOVE-SHA: ${sha}`
          : "✓ imported";
    moveDeps.fetchArchive = async (_g, file) => (writeFileSync(file, archive, { mode: 0o600 }), { bytes: archive.length, sha256: sha });
    const put: string[] = [];
    moveDeps.putArchive = async (group) => void put.push(group);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" });
    expect((await ended(A)).state).toBe("succeeded");
    expect((await moveRecords()).held["afk-7"].fromAt).toBe(copy(A).requestedAt);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" });
    expect((await ended(A)).state).toBe("succeeded");

    // A ends, its credential and recovery keys with it, and a fresh copy of the same name is made.
    const fresh = copy(A, { requestedAt: new Date(3_600_000).toISOString() });
    w.creds[A] = { recovery: "c1\nc2\nc3" };
    moveDeps.copies = async () => [fresh];
    await setSettingQuietly("copy_move_runs", "{}");
    expect(await sweepCopyMoves()).toBe(0);
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(true);
    // Nothing exported from the fresh copy yet: its export is refused, its import taken.
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" })).rejects.toThrow(/make the move's keys on afk-tw-afk-7-copy first/);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "import" });
    expect((await ended(A)).state).toBe("succeeded");
    expect(w.jobs.at(-1)!.files).toEqual({ "archive-key": w.kept["AFK-7"].archiveKey, "signing-key": signing, recovery: "c1\nc2\nc3", "recovery-from": RECOVERY_A });
    expect(put).toEqual([A]);
    // The fresh copy's OpenBao is the ended one's now.
    expect(w.creds[A].recovery).toBe(RECOVERY_A);
    // Nor did the ended copy's keys reach what the holder reads.
    const read = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "import" });
    expect(JSON.stringify(read)).not.toContain("a1");
  });

  it("refuses an export before the keys, keys on a copy whose install kept none, and a nightly run past its bound", async () => {
    const w = world();
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" })).rejects.toThrow(/make the move's keys on afk-tw-afk-7-copy first/);
    w.creds[A] = {};
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" })).rejects.toThrow(/handed afk no OpenBao recovery keys/);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "nightly", times: 11 })).rejects.toThrow(/1 to 10/);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export", spoil: "tampered" })).rejects.toThrow(/only an import takes a spoil/);
  });

  it("forces the nightly export as many times as asked, onto the hub's node", async () => {
    const w = world();
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, keysAt: "t" } }));
    w.job.out = () => "✓ export 8 of 8\nkept: 7 archives";
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "nightly", times: 8 });
    const r = await ended(A);
    expect(r.state).toBe("succeeded");
    expect(r.output).toContain("kept: 7 archives");
    expect(w.jobs[0].env).toMatchObject({ AFK_MOVE_TIMES: "8", AFK_MOVE_DIR: "/var/lib/afk-export" });
  });

  it("keeps the archive and keys, its copies gone or not, until the holder's todo closes (AFK-10307)", async () => {
    const w = world();
    const at = "2026-11-20T10:00:00.000Z";
    w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB", recoveryFrom: RECOVERY_A };
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, keysAt: at, exported: { at, bytes: 1, sha256: "x" } } }));
    await setSettingQuietly("copy_move_runs", JSON.stringify({ [A]: { group: A, state: "succeeded" } }));
    writeFileSync(archiveFileOf("AFK-7", w.home), "x");
    const asked: string[] = [];
    moveDeps.todoOpen = async (ref) => (asked.push(ref), true);
    moveDeps.copies = async () => [];
    expect(await sweepCopyMoves(Date.parse(at) + 60_000)).toBe(0);
    expect(asked).toEqual(["AFK-7"]);
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(true);
    expect(w.kept["AFK-7"]).toBeDefined();
    // A's run record goes with A.
    expect((await moveRecords()).runs[A]).toBeUndefined();
    moveDeps.todoOpen = async () => false;
    expect(await sweepCopyMoves(Date.parse(at) + 60_000)).toBe(1);
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(false);
    expect(w.kept["AFK-7"]).toBeUndefined();
    expect((await moveRecords()).held).toEqual({});
  });

  it("deletes them a week after the export, or the keys where nothing was exported, though the todo stays open (AFK-10307)", async () => {
    const w = world();
    const at = "2026-11-20T10:00:00.000Z";
    const keep = (exported: boolean) => {
      w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB" };
      writeFileSync(archiveFileOf("AFK-7", w.home), "x");
      return setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, keysAt: exported ? "2026-11-01T00:00:00.000Z" : at, ...(exported ? { exported: { at, bytes: 1, sha256: "x" } } : {}) } }));
    };
    for (const exported of [true, false]) {
      await keep(exported);
      expect(await sweepCopyMoves(Date.parse(at) + MOVE_KEPT_MS - 1)).toBe(0);
      expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(true);
      expect(await sweepCopyMoves(Date.parse(at) + MOVE_KEPT_MS)).toBe(1);
      expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(false);
      expect(w.kept["AFK-7"]).toBeUndefined();
    }
  });
});

describe("an export again, and a sweep beside an export (AFK-10437, AFK-10436)", () => {
  const archive = Buffer.from("sealed-archive-bytes");
  const at = "2026-11-20T10:00:00.000Z";
  /** A move whose keys were made on A, with what each export fetches stood in. */
  async function keyed() {
    const w = world();
    const sha = (await import("node:crypto")).createHash("sha256").update(archive).digest("hex");
    w.job.out = () => `AFK-MOVE-SHA: ${sha}`;
    w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB", signingPub: "SIGN" };
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, fromAt: copy(A).requestedAt, keysAt: at } }));
    const fetch = { during: async () => {} };
    moveDeps.fetchArchive = async (_g, file) => (await fetch.during(), writeFileSync(file, archive, { mode: 0o600 }), { bytes: archive.length, sha256: sha });
    return { w, sha, fetch };
  }

  it("keeps the first export's time, so the sweep deletes the archive a week after it however often it exports again", async () => {
    const { w, sha } = await keyed();
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" });
    expect((await ended(A)).state).toBe("succeeded");
    // As though that export ran a day ago, and the holder exports again now.
    const held = (await moveRecords()).held;
    held["afk-7"].exported = { at, bytes: 1, sha256: "old" };
    await setSettingQuietly("copy_moves_held", JSON.stringify(held));
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export", again: true });
    expect((await ended(A)).state).toBe("succeeded");
    expect((await moveRecords()).held["afk-7"].exported).toEqual({ at, bytes: archive.length, sha256: sha });
    expect(await sweepCopyMoves(Date.parse(at) + MOVE_KEPT_MS - 1)).toBe(0);
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(true);
    expect(await sweepCopyMoves(Date.parse(at) + MOVE_KEPT_MS)).toBe(1);
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(false);
    expect(w.kept["AFK-7"]).toBeUndefined();
  });

  it("keeps nothing of a move the sweep deleted while it exported, its archive and the copy's recovery keys included", async () => {
    const { w, fetch } = await keyed();
    moveDeps.todoOpen = async () => false;
    fetch.during = async () => void expect(await sweepCopyMoves()).toBe(1);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" });
    const r = await ended(A);
    expect(r.state).toBe("failed");
    expect(r.output).toContain('make them again (move: "keys")');
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(false);
    expect(w.kept["AFK-7"]).toBeUndefined();
    expect((await moveRecords()).held).toEqual({});
  });

  it("deletes a move whose sweep began between the export's read of its keys and its write, keys and all", async () => {
    const { w } = await keyed();
    moveDeps.todoOpen = async () => false;
    const read = moveDeps.keys.read;
    let swept: Promise<number> | undefined;
    // Time enough for the sweep to finish inside the gap, were nothing holding it off.
    moveDeps.keys.read = async (ref) => ((swept ??= sweepCopyMoves()), await new Promise((res) => setTimeout(res, 50)), read(ref));
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" });
    expect((await ended(A)).state).toBe("succeeded");
    expect(await swept).toBe(1);
    expect(existsSync(archiveFileOf("AFK-7", w.home))).toBe(false);
    expect(w.kept["AFK-7"]).toBeUndefined();
    expect((await moveRecords()).held).toEqual({});
  });
});

describe("a tampered archive (AFK-10068)", () => {
  it("differs from the archive in exactly one byte, half way in, whatever the chunks", async () => {
    const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const chunks = [data.subarray(0, 300), data.subarray(300, 499), data.subarray(499, 501), data.subarray(501)];
    const out: Buffer[] = [];
    for await (const c of Readable.from(chunks).pipe(tamper(data.length))) out.push(c as Buffer);
    const got = Buffer.concat(out);
    const diff = [...got].flatMap((b, i) => (b !== data[i] ? [i] : []));
    expect(diff).toEqual([500]);
  });
});

describe("each run's script (AFK-10068)", () => {
  it("is bash that parses, and prints what it hands afk only sealed", () => {
    for (const [run, script] of Object.entries(MOVE_SCRIPTS)) {
      execFileSync("bash", ["-n"], { cwd: tmpdir(), input: MOVE_PRELUDE + script });
      // Nothing under /credential is printed: each file is read into a pipe or a file, never echoed.
      expect(script, run).not.toMatch(/echo "[^"\n]*\$\(cat \/credential/);
    }
    expect(logLines("AFK-SIGNING: x", "SIGNING")).toEqual(["x"]);
    expect(MOVE_SCRIPTS.keys).toContain('echo "AFK-SIGNING: $(printf %s "$SIGNING" | python3 -I deploy/copy/seal.py "$AFK_COPY_SEAL")"');
    expect(MOVE_SCRIPTS.import).toContain("bash deploy/hub/import.sh deploy/copy/hub /tmp/work/in.afkmove --replace");
    expect(MOVE_SCRIPTS.export).toContain("bash deploy/hub/export.sh deploy/copy/hub --out /tmp/work/out.afkmove");
  });
});

describe("the rest phase of a copy's install (AFK-10068)", () => {
  it.runIf(hasPython)("hands the run a key of its own, keeps the recovery keys it seals to it, and hands back a log without them", async () => {
    const { installPhase } = await import("./full-copies");
    let env: Record<string, string> = {};
    fullCopyDeps.runOnCopy = (async (_pr: unknown, _s: unknown, _c: unknown, _p: string, _f: unknown, manifestOf: (j: string, s: string, h: string) => { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }) => {
      env = Object.fromEntries(manifestOf("copy-rest-x", "sec", "api.example").spec.template.spec.containers[0].env.map((e) => [e.name, e.value]));
      if (!env.AFK_COPY_SEAL) return "✓ the hub's Zot answers";
      const sealed = execFileSync("python3", ["-I", path.resolve("deploy/copy/seal.py"), env.AFK_COPY_SEAL], { cwd: tmpdir(), input: "k1\nk2\nk3\n" }).toString().trim();
      return `== The cell\n✓ the copy is up\nAFK-RECOVERY: ${sealed}`;
    }) as never;
    fullCopyDeps.credentialOf = async () => ({ server: "s", ca: "c", token: "t", expires: "e" });
    const kept: unknown[] = [];
    fullCopyDeps.keepCredential = async (_g, c) => void kept.push(c);
    const c = copy(A);
    const out = await installPhase(product, sandbox, c, "rest", { sources: [], image: "i", entries: [] });
    expect(env.AFK_COPY_SEAL).toMatch(/^[0-9a-f]{768}:010001$/);
    expect(kept).toEqual([expect.objectContaining({ token: "t", recovery: "k1\nk2\nk3" })]);
    expect(out).toBe("== The cell\n✓ the copy is up");
    // base hands no key, and keeps nothing.
    fullCopyDeps.copyCa = async () => ({ "ca.key": "k", "ca.crt": "c" });
    await installPhase(product, sandbox, c, "base", { sources: [], image: "i", entries: [] });
    expect(env.AFK_COPY_SEAL).toBeUndefined();
    expect(kept).toHaveLength(1);
  });
});

describe("a move's records, written from every bundle (AFK-10068)", () => {
  it("are written one step at a time across two copies of the module, on globalThis", async () => {
    const { vi } = await import("vitest");
    const first = await import("./copy-moves");
    vi.resetModules();
    const second = await import("./copy-moves");
    expect(second).not.toBe(first);
    const runs = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`g${i}`, { group: `g${i}`, state: "succeeded" }]));
    await setSettingQuietly("copy_move_runs", JSON.stringify(runs));
    for (const m of [first, second]) m.moveDeps.copies = async () => [];
    await Promise.all([first.sweepCopyMoves(), second.sweepCopyMoves(), first.sweepCopyMoves()]);
    expect((await moveRecords()).runs).toEqual({});
    expect((globalThis as { __afkCopyMoves?: unknown }).__afkCopyMoves).toBeInstanceOf(Promise);
  });
});

describe("what a move tells its holder (AFK-10068)", () => {
  const held = (o: Record<string, unknown> = {}) => JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, keysAt: "t", ...o } });

  it("says how to read a running step, what follows each that succeeded, and how to run a failed one again", async () => {
    world();
    movesHere().add(A);
    const at = (run: string, state: string, output = "") => setSettingQuietly("copy_move_runs", JSON.stringify({ [A]: { group: A, product: "p", ref: "AFK-7", holder: "session:s7", run, state, startedAt: "t", output } }));
    const read = (run: "keys" | "export" | "import") => startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run });
    await at("keys", "running");
    expect((await read("keys")).next).toBe("still running: call again with the same move to read it.");
    await at("keys", "succeeded");
    expect((await read("keys")).next).toBe('the move\'s keys are made and the hub\'s export is set: next, move: "export" on this copy.');
    await at("export", "succeeded");
    expect((await read("export")).next).toBe('afk holds the archive: next, move: "import" into another copy of yours (second: true, or without it), this one still running or ended and made again.');
    await at("import", "succeeded");
    expect((await read("import")).next).toBe("imported: the copy's board is the exported one's. Drive it with your kubeconfig and board sign-in.");
    await at("import", "failed", "✗ OpenBao didn't come back");
    expect((await read("import")).next).toBe("failed: the output says why. Call again with again: true to run it again.");
  });

  it("refuses a second run beside a running one, a copy not ready, an import with nothing exported, and keys made again on the other copy", async () => {
    const w = world();
    movesHere().add(A);
    await setSettingQuietly("copy_move_runs", JSON.stringify({ [A]: { group: A, product: "p", ref: "AFK-7", holder: "session:s7", run: "export", state: "running", startedAt: "t", output: "" } }));
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" })).rejects.toThrow(`${A} is running its export run: one run at a time on a copy`);
    await setSettingQuietly("copy_move_runs", "{}");
    moveDeps.copies = async () => [copy(A, { state: "installing" }), copy(B)];
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" })).rejects.toThrow(`${A} is installing, not ready: a move runs on a ready copy`);
    moveDeps.copies = async () => [copy(A), copy(B)];
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import" })).rejects.toThrow('afk holds no archive of yours: export one first (move: "export")');
    await setSettingQuietly("copy_moves_held", held());
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "keys" })).rejects.toThrow(`the move's keys are already made on ${A}: export from there`);
    expect(w.jobs).toEqual([]);
  });

  it("fails an import whose keys or archive afk no longer holds, saying which step to run again", async () => {
    const w = world();
    await setSettingQuietly("copy_moves_held", held({ exported: { at: "t", bytes: 1, sha256: "x" } }));
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import" });
    expect((await ended(B)).output).toContain('afk holds no keys for this move: make them again (move: "keys")');
    w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB", signingPub: "SIGN" };
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import", again: true });
    expect((await ended(B)).output).toContain('afk holds no archive for this move: export one again (move: "export")');
    expect(w.jobs).toEqual([]);
  });

  it("starts one run however many ask for it at once", async () => {
    const w = world();
    w.job.out = () => new Promise<string>((res) => setTimeout(() => res("✓"), 50)) as never;
    await setSettingQuietly("copy_moves_held", held());
    await Promise.all([1, 2, 3].map(() => startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "nightly", times: 1, again: true })));
    await ended(A);
    expect(w.jobs).toHaveLength(1);
  });
});

describe("a step a restart cut off (AFK-10304)", () => {
  const held = () => setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, keysAt: "t" } }));
  /** A record a lifetime before a restart left running: no copy of this module holds it. */
  const left = (run = "nightly", startedAt = "2026-11-25T10:00:00.000Z") =>
    setSettingQuietly("copy_move_runs", JSON.stringify({ [A]: { group: A, product: "p", ref: "AFK-7", holder: "session:s7", run, ...(run === "nightly" ? { times: 1 } : {}), state: "running", startedAt, output: "" } }));
  const nightly = (again = false) => startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "nightly", times: 1, again });

  it("stays running, saying so, while its Job still runs, and nothing else runs on its copy", async () => {
    const w = world();
    w.job.active = 1;
    await held();
    await left();
    const r = await nightly(true);
    expect(r).toMatchObject({ state: "running", next: CUT_OFF_RUNNING });
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "keys" })).rejects.toThrow(`${A} is running its nightly run: one run at a time on a copy`);
    expect(await sweepCopyMoves()).toBe(0);
    expect((await moveRecords()).runs[A].state).toBe("running");
    expect(w.jobs).toEqual([]);
  });

  it("fails once its Job has ended, however it ended, and runs again when its holder asks", async () => {
    const w = world();
    await held();
    await left();
    const r = await nightly();
    expect(r).toMatchObject({ state: "failed", output: CUT_OFF, next: "failed: the output says why. Call again with again: true to run it again." });
    expect(w.jobs).toEqual([]);
    await nightly(true);
    expect((await ended(A)).state).toBe("succeeded");
    expect(w.jobs).toHaveLength(1);
  });

  it("is failed by the clock though its holder doesn't call, and leaves an outcome its own lifetime wrote as it ended", async () => {
    const w = world();
    await held();
    await left();
    expect(await sweepCopyMoves()).toBe(0);
    expect((await moveRecords()).runs[A]).toMatchObject({ state: "failed", output: CUT_OFF });
    // The lifetime that ran it writes its outcome between the Jobs' read and the flip: it stands.
    await left();
    moveDeps.activeMoveJobs = async () => {
      await setSettingQuietly("copy_move_runs", JSON.stringify({ [A]: { ...(await moveRecords()).runs[A], state: "succeeded", output: "kept: 1 archives" } }));
      return 0;
    };
    await sweepCopyMoves();
    expect((await moveRecords()).runs[A]).toMatchObject({ state: "succeeded", output: "kept: 1 archives" });
    // As does one started again since, from another start.
    await left("nightly", "2026-11-25T11:00:00.000Z");
    moveDeps.activeMoveJobs = async () => {
      await left("nightly", "2026-11-25T12:00:00.000Z");
      return 0;
    };
    await sweepCopyMoves();
    expect((await moveRecords()).runs[A]).toMatchObject({ state: "running", startedAt: "2026-11-25T12:00:00.000Z" });
    expect(w.jobs).toEqual([]);
  });

  it("drops an export's part-read archive and keeps the archive afk holds", async () => {
    const w = world();
    await held();
    await left("export");
    const file = archiveFileOf("AFK-7", w.home);
    writeFileSync(file, "held");
    writeFileSync(`${file}.partial`, "half");
    await sweepCopyMoves();
    expect((await moveRecords()).runs[A].state).toBe("failed");
    expect(existsSync(`${file}.partial`)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("held");
  });

  it("is told apart from a step still running here by one set every copy of the module reads, on globalThis", async () => {
    const { vi } = await import("vitest");
    const first = await import("./copy-moves");
    vi.resetModules();
    const second = await import("./copy-moves");
    expect(second).not.toBe(first);
    const w = world();
    let release = () => {};
    w.job.out = () => new Promise<string>((res) => (release = () => res("✓"))) as never;
    let read = 0;
    // The world stood in on each copy of the module, as on the one the file imports.
    for (const m of [first, second]) Object.assign(m.moveDeps, moveDeps, { activeMoveJobs: async () => (read++, 0) });
    await held();
    await first.startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "nightly", times: 1 });
    expect(second.movesHere()).toBe(first.movesHere());
    expect(await second.sweepCopyMoves()).toBe(0);
    expect(read).toBe(0);
    expect((await moveRecords()).runs[A].state).toBe("running");
    release();
    expect((await ended(A)).state).toBe("succeeded");
    expect(first.movesHere().has(A)).toBe(false);
  });
});

describe("a rejoin, and runs back to back on one copy (AFK-10931)", () => {
  const held = () => setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, fromAt: copy(A).requestedAt, keysAt: "t", exported: { at: "t", bytes: 4, sha256: "x" } } }));

  it("runs the copy's install in its cell phase, as a Job on that copy with nothing but its admin credential and the sandbox's way out", async () => {
    const w = world([copy(A), copy(B, { egress: "127.0.0.9" })]);
    w.job.out = () => "== The cell\n✓ the copy's cell is joined to its hub again";
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "rejoin" });
    const r = await ended(B);
    expect(r.state).toBe("succeeded");
    expect(w.jobs).toHaveLength(1);
    expect(w.jobs[0].phase).toBe(`${B}:move-rejoin`);
    expect(w.jobs[0].files).toEqual({});
    expect(w.jobs[0].env).toMatchObject({ AFK_COPY_EGRESS: "127.0.0.9", AFK_MOVE_NS: r.ns });
    expect(w.jobs[0].script).toContain("AFK_COPY_PHASE=cell bash deploy/copy/install.sh");
    const read = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "rejoin" });
    expect(read.next).toMatch(/^the copy's cell is joined to its hub again: Settings › Cells on the copy's board shows it Connected/);
    expect(read.output).toContain("✓ the copy's cell is joined to its hub again");
  });

  it("refuses a rejoin on a copy the caller doesn't hold, and on a kind copy", async () => {
    const w = world([copy(A, { kind: { memoryGiB: 16, cpus: 6 } }), copy(B, { holder: "session:other" })]);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "rejoin" })).rejects.toThrow(/you hold no full copy afk-tw-afk-7-copy2: afk runs a move only on a copy its caller holds/);
    await expect(startMove(product, { holder: "session:s9", ref: "AFK-7", second: false, run: "rejoin" })).rejects.toThrow(/afk runs a move only on a copy its caller holds/);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "rejoin" })).rejects.toThrow(/a kind copy's sample joins its own cell/);
    expect(w.jobs).toEqual([]);
  });

  it("gives an import and the rejoin called at once after it a namespace each, so both pass first time", async () => {
    const w = world();
    w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB", signingPub: "SIGN", recoveryFrom: RECOVERY_A };
    await held();
    writeFileSync(archiveFileOf("AFK-7", w.home), "abcd");
    const put: string[] = [];
    moveDeps.putArchive = async (_g, _f, _t, hold) => void put.push(hold.ns);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "import" });
    const imported = await ended(B);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "rejoin" });
    const rejoined = await ended(B);
    expect([imported.state, rejoined.state]).toEqual(["succeeded", "succeeded"]);
    expect(imported.ns).toMatch(/^afk-move-[0-9a-z]+-[0-9a-f]{6}$/);
    expect(rejoined.ns).not.toBe(imported.ns);
    expect(w.jobs.map((j) => j.env.AFK_MOVE_NS)).toEqual([imported.ns, rejoined.ns]);
    // afk's own put went to the import's own hold pod.
    expect(put).toEqual([imported.ns]);
  });

  it("reads a second export's archive from its own hold pod, never the last run's", async () => {
    const w = world();
    const archive = Buffer.from("sealed-archive-bytes");
    const sha = (await import("node:crypto")).createHash("sha256").update(archive).digest("hex");
    w.kept["AFK-7"] = { archiveKey: "KEY", archivePub: "PUB", signingPub: "SIGN" };
    await setSettingQuietly("copy_moves_held", JSON.stringify({ "afk-7": { product: "p", ref: "AFK-7", holder: "session:s7", from: A, fromAt: copy(A).requestedAt, keysAt: "t" } }));
    w.job.out = () => `AFK-MOVE-SHA: ${sha}`;
    const read: string[] = [];
    moveDeps.fetchArchive = async (_g, file, hold) => (read.push(hold.ns), writeFileSync(file, archive, { mode: 0o600 }), { bytes: archive.length, sha256: sha });
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export" });
    const first = await ended(A);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "export", again: true });
    const second = await ended(A);
    expect([first.state, second.state]).toEqual(["succeeded", "succeeded"]);
    expect(read).toEqual([first.ns, second.ns]);
    expect(second.ns).not.toBe(first.ns);
  });
});

// The prelude, run against a stand-in for kubectl whose cluster still holds
// the last run's namespace, terminating, with its hold pod and archive.
describe("a run started while the last one's namespace still terminates (AFK-10931)", () => {
  function prelude(body: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-move-ns-"));
    const log = path.join(dir, "calls.log");
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin", "kubectl"), `#!/usr/bin/env bash
{ echo "kubectl $*"; [ -t 0 ] || case "$*" in *"apply -f -"*) cat ;; esac; } >> ${log}
case "$*" in
  *"get namespaces -l afk.dev/move=run"*) printf 'afk-move-old-aaaaaa afk-move-new-bbbbbb' ;;
  *"get deploy afk-hub"*) echo registry.example/afk/hub@sha256:1 ;;
  *"create namespace afk-move-old-aaaaaa"*|*"-n afk-move-old-aaaaaa apply"*) echo 'namespace afk-move-old-aaaaaa is being terminated' >&2; exit 1 ;;
  *"create namespace"*) echo "apiVersion: v1" ;;
esac
exit 0
`, { mode: 0o755 });
    const r = spawnSync("bash", ["-c", MOVE_PRELUDE + body], { cwd: dir, encoding: "utf8", input: "", env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, AFK_MOVE_NS: "afk-move-new-bbbbbb" } as unknown as NodeJS.ProcessEnv });
    return { r, calls: readFileSync(log, "utf8") };
  }

  it("deletes every earlier run's namespace without waiting, and makes its hold pod in its own", () => {
    const { r, calls } = prelude('hold; until_held archive.ready "x"');
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(calls).toContain("kubectl --context copy delete namespace afk-move-old-aaaaaa --ignore-not-found --wait=false");
    // The namespace every run shared before, gone too.
    expect(calls).toContain("kubectl --context copy delete namespace afk-move --ignore-not-found --wait=false");
    expect(calls).not.toContain("delete namespace afk-move-new-bbbbbb");
    expect(calls).toContain("kubectl --context copy label namespace afk-move-new-bbbbbb afk.dev/move=run --overwrite");
    expect(calls).toContain("namespace: afk-move-new-bbbbbb");
    expect(calls).toContain("kubectl --context copy -n afk-move-new-bbbbbb exec afk-move-hold -- test -e /hold/archive.ready");
    // Nothing reads from, or makes anything in, the terminating one.
    expect(calls.split("\n").filter((l) => l.includes("afk-move-old-aaaaaa"))).toEqual(["kubectl --context copy delete namespace afk-move-old-aaaaaa --ignore-not-found --wait=false"]);
  });

  it("refuses a run handed no namespace", () => {
    const r = spawnSync("bash", ["-c", MOVE_PRELUDE + "hold"], { cwd: tmpdir(), encoding: "utf8", env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("AFK_MOVE_NS");
  });
});

describe("a delivery into a copy (AFK-13415)", () => {
  const D = "d".repeat(40);
  const entries = [{ name: "hub", from: "afk/hub", digest: `sha256:${"1".repeat(64)}`, to: "afk/hub", tag: "t" }];

  /** A world whose deliver run's build, image copy, packing, guard and health are stood in: what each was handed. */
  function delivering(copies = [copy(A), copy(B)], o: { notReady?: string } = {}) {
    const w = world(copies);
    const did: string[] = [];
    moveDeps.buildOnce = (async (_p: unknown, sha: string) => (did.push(`build ${sha.slice(0, 4)}`), { entries })) as never;
    moveDeps.copyImages = (async (_p: unknown, c: FullCopy, e: unknown[], line: (l: string) => void) => (did.push(`images ${c.group} ${e.length}`), line("copied afk/hub"))) as never;
    moveDeps.packInstall = (async (_p: unknown, _s: unknown, at: { sha: string }) => (did.push(`pack ${at.sha.slice(0, 4)}`), ["copy-src-a", "copy-src-b"])) as never;
    moveDeps.guard = (async (_p: unknown, _s: unknown, c: FullCopy) => (did.push(`guard ${c.group}`), true)) as never;
    moveDeps.ready = (async (c: FullCopy) => (did.push(`ready ${c.group}`), o.notReady ?? null)) as never;
    w.job.out = () => "✓ The hub delivered\n✓ afk at dddddddddddd is delivered into the copy";
    return { ...w, did };
  }

  it("builds the commit's images, copies them into the copy, runs the commit's install in its deliver phase, then guards and reads the copy", async () => {
    const w = delivering();
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    const r = await ended(A);
    expect({ state: r.state, commit: r.commit, did: w.did }).toEqual({ state: "succeeded", commit: D, did: ["build dddd", `images ${A} 1`, "pack dddd", `guard ${A}`, `ready ${A}`] });
    // The delivered commit's tree and images, on the copy's API host, with nothing beside its admin credential.
    expect(w.jobs).toMatchObject([{ phase: `${A}:move-deliver`, files: {}, env: { AFK_COPY_SHA: D, AFK_COPY_API: "host", AFK_COPY_IMAGES: JSON.stringify(entries), AFK_MOVE_NS: r.ns } }]);
    expect(w.jobs[0].script).toMatch(/\/src\/copy-src-a\/tree\.tgz \/src\/copy-src-b\/tree\.tgz [\s\S]*AFK_COPY_PHASE=deliver bash deploy\/copy\/install\.sh/);
    const read = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    expect(read).toMatchObject({ run: "deliver", commit: D, state: "succeeded", next: expect.stringMatching(/^delivered: /) });
    expect(read.output).toContain(`✓ dddddddddddd delivered into ${A}, which keeps its own commit 777777777777`);
  });

  it("reads the last delivery where the call names its commit again, and delivers where it names another or asks again", async () => {
    const w = delivering();
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    await ended(A);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    expect(w.jobs).toHaveLength(1);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: "e".repeat(40) });
    await ended(A);
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: "e".repeat(40), again: true });
    await ended(A);
    expect(w.jobs.map((j) => j.env.AFK_COPY_SHA.slice(0, 1))).toEqual(["d", "e", "e"]);
  });

  it("fails where the copy isn't healthy after it, saying so after the run's own output", async () => {
    delivering([copy(A), copy(B)], { notReady: "the copy's cell agent isn't ready" });
    await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    const r = await ended(A);
    expect(r.state).toBe("failed");
    expect(r.output).toMatch(/^delivered, but the copy's cell agent isn't ready\n[\s\S]*afk-no-metadata held$/);
  });

  it("refuses a delivery into a kind copy, one with no commit, and a commit on any other run", async () => {
    const w = delivering([copy(A, { kind: { memoryGiB: 16, cpus: 6 } }), copy(B)]);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D })).rejects.toThrow(/a kind copy holds the local sample, which takes no delivery/);
    await expect(startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "deliver" })).rejects.toThrow(/a delivery names the commit it delivers/);
    const refusal = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: true, run: "rejoin", commit: D }).catch((e: Error) => e.message);
    expect({ refusal, jobs: w.jobs }).toEqual({ refusal: "only a delivery takes a commit", jobs: [] });
  });

  it("is a move Job of its copy, so a restart's cut-off waits for it as for a move's step", async () => {
    const w = delivering();
    w.job.active = 1;
    await setSettingQuietly("copy_move_runs", JSON.stringify({ [A]: { group: A, product: "p", ref: "AFK-7", holder: "session:s7", run: "deliver", commit: D, state: "running", startedAt: "t", output: "" } }));
    const read = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    expect(read).toMatchObject({ state: "running", next: CUT_OFF_RUNNING });
    w.job.active = 0;
    const after = await startMove(product, { holder: "session:s7", ref: "AFK-7", second: false, run: "deliver", commit: D });
    expect(after).toMatchObject({ state: "failed", output: CUT_OFF });
  });
});
