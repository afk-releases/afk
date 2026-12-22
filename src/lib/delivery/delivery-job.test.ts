import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HELD_MARK, heldOf, meteredScript, PEAK_MARK } from "../memory-peak";
import { archive, failedTail, jobEnded, jobManifest, jobPollMs, ownJob, pack, PACK_BYTES, packBytes, readJob, topLevelSizes, waitForJob, WHOLE_REPO, type Kube } from "./delivery-job";

/** kubectl answering every `get job` with `out`, or NotFound where it's null, and counting the reads. */
function kube(out: string | null) {
  const reads: string[][] = [];
  const k: Kube = async (args) => {
    reads.push(args);
    return out === null
      ? { ok: false, code: 1, stdout: "", out: 'Error from server (NotFound): jobs.batch "x" not found' }
      : { ok: true, code: 0, stdout: out, out };
  };
  return { k, reads };
}

describe("a delivery's Job (AFK-2553)", () => {
  it("runs once, to its deadline, kept a day unless the caller keeps it longer, with every delivery Job's size", () => {
    const job = jobManifest({ name: "j", namespace: "ns", labels: { a: "b" }, deadlineS: 60, pod: { serviceAccountName: "sa" }, container: { name: "c", image: "i" } }) as {
      metadata: unknown;
      spec: { backoffLimit: number; activeDeadlineSeconds: number; ttlSecondsAfterFinished: number; template: { metadata?: unknown; spec: { restartPolicy: string; serviceAccountName: string; containers: { resources: unknown }[] } } };
    };
    expect(job.metadata).toEqual({ name: "j", namespace: "ns", labels: { a: "b" } });
    expect(job.spec).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 60, ttlSecondsAfterFinished: 86400 });
    expect((jobManifest({ name: "j", namespace: "ns", labels: {}, deadlineS: 60, pod: {}, container: { name: "c" }, ttlS: 604800 }) as { spec: { ttlSecondsAfterFinished: number } }).spec.ttlSecondsAfterFinished).toBe(604800);
    expect(job.spec.template.metadata).toBeUndefined();
    expect(job.spec.template.spec).toMatchObject({ restartPolicy: "Never", serviceAccountName: "sa" });
    expect(job.spec.template.spec.containers[0].resources).toEqual({ requests: { cpu: "100m", memory: "768Mi" }, limits: { memory: "1536Mi" } });
  });

  it("reads how a Job stands, when it started and whose it is", async () => {
    expect(await readJob(kube("1//2026-10-25T09:00:00Z/d-1").k, "ns", "j")).toEqual({ state: "succeeded", startedAt: "2026-10-25T09:00:00Z", delivery: "d-1" });
    expect(await readJob(kube("/1//").k, "ns", "j")).toEqual({ state: "failed" });
    expect(await readJob(kube("").k, "ns", "j")).toEqual({ state: "running" });
    expect(await readJob(kube(null).k, "ns", "j")).toEqual({ state: "absent" });
  });

  it("takes a Job for a delivery's own only where its label names that delivery, whole", async () => {
    expect(await ownJob(kube(null).k, "ns", "j", "d-1")).toBeNull();
    expect(await ownJob(kube("1///d-1").k, "ns", "j", "d-1")).toMatchObject({ state: "succeeded" });
    await expect(ownJob(kube("1///d-2").k, "ns", "j", "d-1")).rejects.toThrow("job ns/j is delivery d-2's, not this one's (d-1)");
    await expect(ownJob(kube("1///").k, "ns", "j", "d-1")).rejects.toThrow("job ns/j is no delivery's, not this one's (d-1)");
  });

  it("stops waiting once a Job is past its deadline from when it started, reading it once", async () => {
    const started = new Date(Date.now() - 2 * 3600_000).toISOString();
    const { k, reads } = kube(`//${started}/d-1`);
    expect(await waitForJob(k, "ns", "j", 3600)).toBe("running");
    expect(reads).toHaveLength(1);
  });

  it("reads a running Job every 5 s, or as often as AFK_DELIVERY_JOB_POLL_MS says (AFK-3620)", async () => {
    vi.stubEnv("AFK_DELIVERY_JOB_POLL_MS", undefined);
    vi.useFakeTimers();
    try {
      let left = 1;
      const reads: number[] = [];
      const started = Date.now();
      const k: Kube = async () => {
        reads.push(Date.now() - started);
        const out = left-- > 0 ? "//" : "1//";
        return { ok: true, code: 0, stdout: out, out };
      };
      const waited = waitForJob(k, "ns", "j", 3600);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(reads).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await waited).toBe("succeeded");
      expect(reads).toEqual([0, 5000]);
      vi.stubEnv("AFK_DELIVERY_JOB_POLL_MS", "20");
      expect(jobPollMs()).toBe(20);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

/** A repo holding `files`, committed, and its head. */
function repoOf(files: Record<string, string | Buffer>): { dir: string; head: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-pack-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), body);
  }
  git("add", ".");
  git("-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "pack");
  return { dir, head: git("rev-parse", "HEAD") };
}

const listing = (tgz: Buffer) => execFileSync("tar", ["-tzf", "-"], { cwd: tmpdir(), input: tgz }).toString();

/** kubectl with no ConfigMap there yet, keeping what's created. */
function creating() {
  const created: string[] = [];
  const k: Kube = async (args, input) => {
    if (args.includes("get")) return { ok: false, code: 1, stdout: "", out: "NotFound" };
    created.push(input ?? "");
    return { ok: true, code: 0, stdout: "", out: "" };
  };
  return { k, created };
}

describe("what a delivery packs (AFK-4601)", () => {
  const big = () => randomBytes(PACK_BYTES + 100 * 1024);

  it("leaves docs/store out of the whole repo, with or without the repo's own export-ignore", async () => {
    for (const attributes of [{}, { ".gitattributes": "docs/store/** export-ignore\n" }] as Record<string, string>[]) {
      const r = repoOf({ ...attributes, "deploy/install.sh": "#!/bin/sh\n", "docs/store/adr.md": "# adr\n", "docs/readme.md": "kept\n" });
      const files = listing(await archive(r.dir, r.head, WHOLE_REPO));
      expect(files).toContain("deploy/install.sh");
      expect(files).toContain("docs/readme.md");
      expect(files).not.toContain("docs/store");
    }
  });

  it("packs a repo whose docs/store is larger than a pack holds under the limit", async () => {
    const r = repoOf({ "deploy/install.sh": "#!/bin/sh\n", "docs/store/big.md": big() });
    const { k, created } = creating();
    await pack(k, "ns", "cm", "packing hub's Job", async () => ({ labels: {}, binaryData: { "repo.tgz": (await archive(r.dir, r.head, WHOLE_REPO)).toString("base64") } }));
    expect(created).toHaveLength(1);
    const cm = JSON.parse(created[0]);
    expect(packBytes(cm.data ?? {}, cm.binaryData)).toBeLessThan(PACK_BYTES);
  });

  it("refuses an oversized pack naming the largest top-level paths it carries", async () => {
    const r = repoOf({ "deploy/install.sh": "#!/bin/sh\n", "assets/big.bin": big() });
    const { k, created } = creating();
    const refused = pack(k, "ns", "cm", "packing hub's Job", async () => ({ labels: {}, binaryData: { "repo.tgz": (await archive(r.dir, r.head, WHOLE_REPO)).toString("base64") } }));
    await expect(refused).rejects.toThrow(/^packing hub's Job would carry \d+ KiB, more than a ConfigMap holds \(largest, before compression: repo\.tgz: assets 1100 KiB, deploy 0 KiB\)$/);
    expect(created).toHaveLength(0);
  });

  it("counts a pack as the API server does, binaryData decoded and data in UTF-8 (AFK-8641)", async () => {
    expect(packBytes({ "a.txt": "é".repeat(10) }, { "b.bin": randomBytes(1000).toString("base64") })).toBe(1020);
    const { k, created } = creating();
    const at = { labels: {}, binaryData: { "f.bin": randomBytes(PACK_BYTES).toString("base64") } };
    expect(at.binaryData["f.bin"].length).toBeGreaterThan(PACK_BYTES);
    await pack(k, "ns", "cm", "packing", async () => at);
    expect(created).toHaveLength(1);
    expect(JSON.parse(created[0]).binaryData).toEqual(at.binaryData);
    await expect(pack(k, "ns", "cm", "packing", async () => ({ labels: {}, binaryData: { "f.bin": randomBytes(PACK_BYTES + 1).toString("base64") } }))).rejects.toThrow(/^packing would carry 1000 KiB, more than a ConfigMap holds$/);
    await expect(pack(k, "ns", "cm", "packing", async () => ({ labels: {}, data: { "a.txt": "é".repeat(PACK_BYTES / 2 + 1) }, binaryData: {} }))).rejects.toThrow(/more than a ConfigMap holds/);
    expect(created).toHaveLength(1);
  });

  /**
   * kubectl over one store of ConfigMap names: `get` answers from it, and `create` adds the name or answers
   * the line tool_calls recorded where it is there already. `hold` keeps every first get waiting until that
   * many have asked; `refuse` answers every create with its words and adds nothing.
   */
  function server({ hold = 0, refuse }: { hold?: number; refuse?: string } = {}) {
    const names = new Set<string>();
    const creates: string[] = [];
    let asked = 0;
    const held = Promise.withResolvers<void>();
    const k: Kube = async (args, input) => {
      if (args.includes("get")) {
        const name = args[args.indexOf("configmap") + 1];
        if (asked < hold) {
          if (++asked === hold) held.resolve();
          await held.promise;
        }
        return names.has(name)
          ? { ok: true, code: 0, stdout: `configmap/${name}\n`, out: `configmap/${name}\n` }
          : { ok: false, code: 1, stdout: "", out: `Error from server (NotFound): configmaps "${name}" not found` };
      }
      const name = JSON.parse(input ?? "{}").metadata.name as string;
      creates.push(name);
      if (refuse) return { ok: false, code: 1, stdout: "", out: refuse };
      if (names.has(name)) return { ok: false, code: 1, stdout: "", out: `Error from server (AlreadyExists): error when creating "STDIN": configmaps "${name}" already exists` };
      names.add(name);
      return { ok: true, code: 0, stdout: `configmap/${name} created\n`, out: `configmap/${name} created\n` };
    };
    return { k, names, creates };
  }
  const packing = () => ({ labels: {}, binaryData: { "tree0.tgz": "AA==" } });

  it("takes a pack another run made between its get and its create as packed (AFK-10560)", async () => {
    const s = server({ hold: 2 });
    const made = vi.fn(async () => packing());
    await expect(Promise.all([pack(s.k, "ns", "tw-src-a-b", "packing apply's executor", made), pack(s.k, "ns", "tw-src-a-b", "packing apply's executor", made)])).resolves.toEqual([undefined, undefined]);
    expect(made).toHaveBeenCalledTimes(2);
    expect(s.creates).toEqual(["tw-src-a-b", "tw-src-a-b"]);
    expect([...s.names]).toEqual(["tw-src-a-b"]);
  });

  it("neither makes nor creates a pack its first get finds", async () => {
    const s = server();
    const made = vi.fn(async () => packing());
    await pack(s.k, "ns", "tw-src-a-b", "packing", made);
    await pack(s.k, "ns", "tw-src-a-b", "packing", made);
    expect(made).toHaveBeenCalledTimes(1);
    expect(s.creates).toHaveLength(1);
  });

  it("throws a refused create's own words where its second get finds nothing", async () => {
    const s = server({ refuse: 'Error from server (Forbidden): configmaps is forbidden: User "x" cannot create resource "configmaps"' });
    await expect(pack(s.k, "ns", "tw-src-a-b", "packing", async () => packing())).rejects.toThrow(/^packing failed: Error from server \(Forbidden\): configmaps is forbidden/);
    expect(s.names.size).toBe(0);
  });

  it("counts each top-level path's bytes, long names included", async () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}.txt`;
    const r = repoOf({ [long]: "x".repeat(3000), "a/b.txt": "y".repeat(10), "c.txt": "z" });
    const sizes = topLevelSizes(await archive(r.dir, r.head, WHOLE_REPO, "root/"));
    expect(sizes).toEqual(new Map([["root", 3011]]));
    expect(topLevelSizes(await archive(r.dir, r.head, WHOLE_REPO))).toEqual(new Map([["d".repeat(60), 3000], ["a", 10], ["c.txt", 1]]));
  });
});

/** kubectl for one Job that ended `state` with `log`, whose pod's container ended as `end` under a 1Gi limit. */
function endedJob(state: "succeeded" | "failed", log: string, end: { reason: string; exitCode: number }, sidecar?: { reason: string; exitCode: number }) {
  const k: Kube = async (args) => {
    const pod = {
      spec: { initContainers: sidecar ? [{ name: "auth", restartPolicy: "Always", resources: { limits: { memory: "128Mi" } } }] : [], containers: [{ name: "run", resources: { limits: { memory: "1Gi" } } }] },
      status: { initContainerStatuses: sidecar ? [{ name: "auth", state: { terminated: sidecar } }] : [], containerStatuses: [{ name: "run", state: { terminated: end } }] },
    };
    const stdout = args.includes("job")
      ? state === "succeeded" ? "1//" : "/1//"
      : args.includes("logs")
        ? log
        : JSON.stringify({ items: [pod] });
    return { ok: true, code: 0, stdout, out: stdout };
  };
  return k;
}

describe("a delivery Job's memory (AFK-8998)", () => {
  it("runs a shell command so it says its peak as it ends, with the command's own exit code", () => {
    const job = jobManifest({ name: "j", namespace: "ns", labels: {}, deadlineS: 60, pod: {}, container: { name: "c", command: ["/bin/sh", "-c", "echo hi; exit 3"] } }) as {
      spec: { template: { spec: { containers: { command: string[] }[] } } };
    };
    const command = job.spec.template.spec.containers[0].command;
    expect(command).toEqual(meteredScript("/bin/sh", "echo hi; exit 3"));
    // Any other shape runs as it is.
    const plain = jobManifest({ name: "j", namespace: "ns", labels: {}, deadlineS: 60, pod: {}, container: { name: "c", command: ["python3", "-I", "x.py"] } }) as typeof job;
    expect(plain.spec.template.spec.containers[0].command).toEqual(["python3", "-I", "x.py"]);
  });

  it("says the peak after the command's own output, keeps its exit code, and passes a TERM on to it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-peak-"));
    const peakFile = path.join(dir, "memory.peak");
    writeFileSync(peakFile, "123456789\n");
    // What the kernel can't drop at once is the anon, the dirty and writeback file pages and shmem: 1,023 of these bytes (AFK-9922).
    const statFile = path.join(dir, "memory.stat");
    writeFileSync(statFile, "anon 1000\nfile 99999\nfile_dirty 20\nfile_writeback 0\nshmem 3\n");
    // The shell reads the cgroup's own files: stand-ins in their place.
    const [shell, c, outer, script] = meteredScript("/bin/sh", "echo ran; exit 3");
    const local = outer.replace("'/sys/fs/cgroup/memory.peak'", `'${peakFile}'`).replaceAll("/sys/fs/cgroup/memory.stat", statFile);
    const r = (() => {
      try {
        return { code: 0, out: execFileSync(shell, [c, local, script], { cwd: dir, encoding: "utf8" }) };
      } catch (e) {
        return { code: (e as { status: number }).status, out: String((e as { stdout: string }).stdout) };
      }
    })();
    expect(r.code).toBe(3);
    expect(r.out).toBe(`ran\n${HELD_MARK} 1023\n${PEAK_MARK} 123456789\n`);
    // A TERM to the shell, as a Job's deadline sends one, reaches the command, which traps it.
    // The command's sleep outlives the TERM, as one does where the TERM reaches its subshell before the exec and is lost
    // there, so its output goes nowhere: on stdout it would hold the output open past the shell's end (AFK-12872).
    const sleeper = path.join(dir, "sleeper");
    const start = Date.now();
    const termed = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = `trap 'echo termed; exit 7' TERM; (trap '' TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > '${sleeper}'; echo started; wait`;
      const p = spawn(shell, [c, local, child], { cwd: dir });
      let out = "";
      let sent = false;
      // One TERM, as a deadline sends: a second, on the chunk saying "termed", runs a loaded child's trap again (AFK-10533).
      p.stdout.on("data", (d: Buffer) => {
        out += d;
        if (!sent && out.includes("started")) {
          sent = true;
          p.kill("SIGTERM");
        }
      });
      p.on("close", (code) => resolve({ code, out }));
    });
    process.kill(Number(readFileSync(sleeper, "utf8")), "SIGKILL");
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(termed).toEqual({ code: 7, out: `started\ntermed\n${HELD_MARK} 1023\n${PEAK_MARK} 123456789\n` });
  });

  it("says the most the work held while it ran, not what it held at the end (AFK-9922)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-held-"));
    const statFile = path.join(dir, "memory.stat");
    writeFileSync(statFile, "anon 100\n");
    const [shell, c, outer] = meteredScript("/bin/sh", "");
    // The sampler counts each read in a file rather than sleeping a second, so the work waits on reads, not on the clock.
    const reads = path.join(dir, "reads");
    writeFileSync(reads, "");
    expect(outer).toContain("sleep 1 >");
    const local = outer.replaceAll("/sys/fs/cgroup/memory.stat", statFile).replace("sleep 1 >", `echo >> '${reads}'; true >`);
    // The work grows to 5,000 bytes held for two whole reads, then drops back for two more before it ends.
    const twoReads = `n=$(wc -l < '${reads}'); until [ $(wc -l < '${reads}') -gt $((n + 2)) ]; do :; done`;
    const script = `printf 'anon 4000\\nshmem 1000\\n' > '${statFile}'; ${twoReads}; printf 'anon 200\\n' > '${statFile}'; ${twoReads}`;
    const out = execFileSync(shell, [c, local, script], { cwd: dir, encoding: "utf8", timeout: 10_000 });
    expect(heldOf(out)).toBe(5000);
    expect(out).toContain(`${HELD_MARK} 5000\n`);
  });

  it("ends once the work does, leaving no sampler's sleep holding its output open (AFK-9922)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-held-"));
    const statFile = path.join(dir, "memory.stat");
    writeFileSync(statFile, "anon 100\n");
    // The sampler's sleep runs 30 s: one it left behind would hold the pipe open that long.
    writeFileSync(path.join(dir, "sleep"), "#!/bin/sh\nexec /bin/sleep 30\n");
    chmodSync(path.join(dir, "sleep"), 0o755);
    const [shell, c, outer] = meteredScript("/bin/sh", "");
    expect(outer).toContain("sleep 1 >");
    const local = outer.replaceAll("/sys/fs/cgroup/memory.stat", statFile).replace("sleep 1 >", `'${path.join(dir, "sleep")}' 1 >`);
    const started = Date.now();
    const out = await new Promise<string>((resolve) => {
      const p = spawn(shell, [c, local, "echo ran"], { cwd: dir });
      let said = "";
      p.stdout.on("data", (d: Buffer) => (said += d));
      p.on("close", () => resolve(said));
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toContain(`ran\n${HELD_MARK} 100\n`);
  });

  it("stops a sampler that missed its first TERM, as one still being forked does (AFK-12872)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-held-"));
    const statFile = path.join(dir, "memory.stat");
    writeFileSync(statFile, "anon 300\n");
    const termed = path.join(dir, "termed");
    const [shell, c, outer] = meteredScript("/bin/sh", "");
    // The sampler ignores TERM until the first one has been sent, so that one is lost, and the resender's next stops it.
    expect(outer).toContain("( q=0;");
    expect(outer).toContain("then kill -TERM $afk_held 2>/dev/null;");
    const local = outer
      .replaceAll("/sys/fs/cgroup/memory.stat", statFile)
      .replace("( q=0;", `( trap '' TERM; until [ -e '${termed}' ]; do :; done; q=0;`)
      .replace("then kill -TERM $afk_held 2>/dev/null;", `then kill -TERM $afk_held 2>/dev/null; : > '${termed}';`);
    const started = Date.now();
    const r = spawnSync(shell, [c, local, ""], { cwd: dir, encoding: "utf8", timeout: 10_000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r.status).toBe(0);
    // Stopped by the resender's TERM after its first read, the sampler says what it read.
    expect(heldOf(r.stdout)).toBe(300);
  });

  it("says what is held where the sampler is stopped after its trap is set and before its first read (AFK-12872)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-held-"));
    const statFile = path.join(dir, "memory.stat");
    writeFileSync(statFile, "anon 400\nshmem 4\n");
    const ready = path.join(dir, "ready");
    const [shell, c, outer] = meteredScript("/bin/sh", "");
    // The sampler, its trap set, says it is ready and reads nothing until it is stopped; the stop waits for it.
    expect(outer).toContain("while :; do");
    expect(outer).toContain("then kill -TERM $afk_held");
    const local = outer
      .replaceAll("/sys/fs/cgroup/memory.stat", statFile)
      .replace("while :; do", `: > '${ready}'; until [ -e '${path.join(dir, "never")}' ]; do :; done; while :; do`)
      .replace("then kill -TERM $afk_held", `then until [ -e '${ready}' ]; do :; done; kill -TERM $afk_held`);
    const r = spawnSync(shell, [c, local, ""], { cwd: dir, encoding: "utf8", timeout: 10_000 });
    expect(r.stdout).toContain(`${HELD_MARK} 404\n`);
    expect(r.stderr).toBe("");
  });

  it("says a held peak where the sampler is stopped before it is ready to say one (AFK-9922)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-held-"));
    const statFile = path.join(dir, "memory.stat");
    writeFileSync(statFile, "anon 700\nshmem 7\n");
    const [shell, c, outer] = meteredScript("/bin/sh", "");
    // The sampler's subshell held back before it sets its trap, in a loop with no child to outlive it, so the work, ending at once, stops it first.
    expect(outer).toContain("( q=0;");
    const local = outer.replaceAll("/sys/fs/cgroup/memory.stat", statFile).replace("( q=0;", `( until [ -e '${path.join(dir, "never")}' ]; do :; done; q=0;`);
    const r = spawnSync(shell, [c, local, ""], { cwd: dir, encoding: "utf8", timeout: 10_000 });
    expect(r.stdout).toContain(`${HELD_MARK} 707\n`);
    expect(r.stderr).toBe("");
  });

  it("passes on a TERM that comes between the child's fork and its pid's assignment, and starts none after one before the fork (AFK-11637)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-peak-"));
    const ready = path.join(dir, "ready");
    const peakFile = path.join(dir, "memory.peak");
    writeFileSync(peakFile, "123456789\n");
    const [shell, c, metered] = meteredScript("/bin/sh", "");
    // No memory.stat, as on a cgroup v1 node: no held peak is said.
    const outer = metered.replace("'/sys/fs/cgroup/memory.peak'", `'${peakFile}'`).replaceAll("/sys/fs/cgroup/memory.stat", path.join(dir, "absent"));
    // The child traps a TERM, then says it is ready, so a TERM it gets from then on is heard.
    const script = `trap 'kill $!; echo termed; exit 7' TERM; : > '${ready}'; echo started; sleep 5 & wait`;
    const run = (local: string) => {
      try {
        return { code: 0, out: execFileSync(shell, [c, local, script], { cwd: dir, encoding: "utf8", timeout: 10_000 }) };
      } catch (e) {
        return { code: (e as { status: number }).status, out: String((e as { stdout: string }).stdout) };
      }
    };
    // The window a loaded node holds open: the child running, its shell not yet past the fork's next command.
    expect(outer).toContain(`" & c=$!`);
    const forked = outer.replace(`" & c=$!`, () => `" & while [ ! -e '${ready}' ]; do sleep 0.01; done; kill -TERM $$; c=$!`);
    expect(run(forked)).toEqual({ code: 7, out: `started\ntermed\n${PEAK_MARK} 123456789\n` });
    // A TERM before the fork ends the shell there, with no child started.
    expect(outer).toContain("TERM INT; ");
    expect(run(outer.replace("TERM INT; ", () => "TERM INT; kill -TERM $$; "))).toEqual({ code: 143, out: "" });
  });

  it("fails a Job killed at its memory limit in words naming the limit, and hears its peak", async () => {
    const said: string[] = [];
    const log = `${Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n")}\n${HELD_MARK} 402653184\n${PEAK_MARK} 805306368`;
    const ended = jobEnded(endedJob("failed", log, { reason: "OOMKilled", exitCode: 137 }), "ns", "j", 60, undefined, (l) => said.push(l));
    await expect(ended).rejects.toThrow("job ns/j failed: it was killed at its memory limit of 1g");
    const output = await ended.catch((e: { output: string }) => e.output);
    expect(output.split("\n")).toHaveLength(41);
    expect(output).toContain(`${PEAK_MARK} 805306368`);
    expect(output.split("\n").at(-1)).toBe("[afk] the 12 lines before these are in the whole log, kept in the cluster until the Job's TTL deletes it: kubectl -n ns logs job/j");
    expect(said).toEqual(["[afk] job ns/j's memory peaked at 768m of its 1g (held 384m)"]);
  });

  it("fails a Job that failed some other way as it did, and tells a passed Job's peak too", async () => {
    await expect(jobEnded(endedJob("failed", "boom", { reason: "Error", exitCode: 1 }), "ns", "j", 60)).rejects.toThrow(/^job ns\/j failed$/);
    const said: string[] = [];
    expect(await jobEnded(endedJob("succeeded", `done\n${PEAK_MARK} 1048576`, { reason: "Completed", exitCode: 0 }), "ns", "j", 60, undefined, (l) => said.push(l))).toContain("done");
    expect(said).toEqual(["[afk] job ns/j's memory peaked at 1m of its 1g"]);
    expect(failedTail("a\nb\n", "ns", "j")).toBe("a\nb");
  });

  it("reads a sidecar's bare 137 at the run's end as its stop, not a memory kill, and an OOMKilled sidecar as one (AFK-10986)", async () => {
    await expect(jobEnded(endedJob("failed", "REFUSED", { reason: "Error", exitCode: 3 }, { reason: "Error", exitCode: 137 }), "ns", "j", 60)).rejects.toThrow(/^job ns\/j failed$/);
    await expect(jobEnded(endedJob("failed", "boom", { reason: "Error", exitCode: 1 }, { reason: "OOMKilled", exitCode: 137 }), "ns", "j", 60)).rejects.toThrow("job ns/j failed: it was killed at its memory limit of 128m");
    // The run's own bare 137 still reads as one, beside a sidecar stopped the same way.
    await expect(jobEnded(endedJob("failed", "boom", { reason: "Error", exitCode: 137 }, { reason: "Error", exitCode: 137 }), "ns", "j", 60)).rejects.toThrow("job ns/j failed: it was killed (exit 137), most likely at its memory limit of 1g");
  });
});
