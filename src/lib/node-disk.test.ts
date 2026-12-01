import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import {
  bytesPercent,
  inodesPercent,
  NODE_DISK_ALERT_PCT,
  NODE_DISK_GROUP_KEY,
  NODE_DISK_SILENT_MS,
  nodeDisk,
  nodeDiskClock,
  nodeDiskListed,
  nodeDiskReadings,
  opsManagerHears,
  readDiskFigures,
  readNodeDisk,
  readShellsQuota,
} from "./node-disk";
import { setKubeForTests } from "./cells/kube";
import { addressOf } from "./inbox-address";
import { LOCAL_SAMPLE_NODE, nodeDiskAlert } from "./node-disk-words";

const GiB = 2 ** 30;
const T0 = new Date("2026-11-11T02:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const PATH = "/node-disk";
const NODE = "aks-system-82444675-vmss000000";

const g = globalThis as unknown as { __afkNodeDisk?: unknown };
afterEach(() => {
  delete g.__afkNodeDisk;
  vi.useRealTimers();
});

/**
 * A statfs as the system node's 61 GiB filesystem answers it: `free` GiB still
 * free to anyone, `available` of it to an unprivileged writer, in 4 KiB blocks.
 */
const statfs =
  (available: number, { reserve = 0, files = 4_000_000, ffree = 3_500_000 } = {}) =>
  async () => ({ bsize: 4096, blocks: (61 * GiB) / 4096, bfree: ((available + reserve) * GiB) / 4096, bavail: (available * GiB) / 4096, files, ffree });
const missing = async () => {
  throw Object.assign(new Error(`ENOENT: no such file or directory, statfs '${PATH}'`), { code: "ENOENT" });
};

describe("the hub node's disk (AFK-6436)", () => {
  it("counts used as the kubelet does, so the root reserve reads as full", async () => {
    // 20 GiB free, 3 of it reserved for root: 18 of 61 is what's left, so 71% used, not 67%.
    const f = await readDiskFigures(PATH, statfs(18, { reserve: 3 }));
    expect(f).toEqual({ sizeBytes: 61 * GiB, availableBytes: 18 * GiB, inodes: 4_000_000, inodesFree: 3_500_000 });
    expect(bytesPercent(f)).toBe(71);
    expect(inodesPercent(f)).toBe(13);
    expect(inodesPercent({ ...f, inodes: 0, inodesFree: 0 })).toBe(0);
    await expect(readDiskFigures(PATH, async () => ({ bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 }))).rejects.toThrow(/no filesystem/);
  });

  it("is one group, bad from the threshold of bytes, and names the node", async () => {
    await readNodeDisk(PATH, T0, statfs(21), NODE);
    const [ok] = nodeDiskReadings(nodeDisk(), T0);
    expect(ok).toMatchObject({ groupKey: NODE_DISK_GROUP_KEY, label: `The hub's node ${NODE} disk 66% full`, bad: false });
    expect(ok.details).toMatchObject({ node: NODE, path: PATH, percent: 66, threshold: NODE_DISK_ALERT_PCT, used: "40.0 GiB", free: "21.0 GiB", size: "61.0 GiB" });
    expect(String(ok.details?.runbook)).toMatch(/shells\.ephemeralStorage[^]*`hub` delivery, on the user's card/);
    expect(String(ok.details?.runbook)).toMatch(/os_disk_size_gb[^]*`hub-infra` delivery/);
    // The usual growth, and what the kubelet frees at its eviction line, in its order (AFK-6669).
    expect(String(ok.details?.runbook)).toMatch(/Finished delivery Jobs are the usual growth[^]*dead container[^]*image/);
    expect(String(ok.details?.runbook)).toMatch(/every dead container and unused image first, then[^]*evicts running pods/);

    // 9 GiB free of 61 is 86% used: past the line, where image GC should already be freeing room.
    await readNodeDisk(PATH, at(5 * 60_000), statfs(9), NODE);
    expect(nodeDiskReadings(nodeDisk(), at(5 * 60_000))[0]).toMatchObject({ label: `The hub's node ${NODE} disk 86% full`, bad: true });
  });

  it("reads bad where the inodes run short, whatever the bytes", async () => {
    await readNodeDisk(PATH, T0, statfs(30, { files: 4_000_000, ffree: 400_000 }), NODE);
    const [r] = nodeDiskReadings(nodeDisk(), T0);
    expect(r).toMatchObject({ label: `The hub's node ${NODE} disk 51% full, inodes 90%`, bad: true });
    expect(r.details).toMatchObject({ inodesPercent: 90 });
  });

  it("says nothing before the mount has had its time, and reads its silence as bad after", async () => {
    expect(nodeDiskReadings(null, T0)).toEqual([]);
    await readNodeDisk(PATH, T0, missing, null);
    expect(nodeDisk()?.error).toMatch(/ENOENT/);
    expect(nodeDiskReadings(nodeDisk(), at(NODE_DISK_SILENT_MS - 1))).toEqual([]);
    const [silent] = nodeDiskReadings(nodeDisk(), at(NODE_DISK_SILENT_MS));
    expect(silent).toMatchObject({ groupKey: NODE_DISK_GROUP_KEY, label: "The hub's node disk unread since 2026-11-11 02:00 UTC", bad: true });
    expect(silent.details).toMatchObject({ lastReadAt: null, error: expect.stringMatching(/ENOENT/) });
    expect(String(silent.details?.runbook)).toMatch(/AFK_NODE_DISK_PATH/);
  });

  it("keeps the last figures until they are too old, whatever fails since", async () => {
    await readNodeDisk(PATH, T0, statfs(21), NODE);
    await readNodeDisk(PATH, at(5 * 60_000), missing, NODE);
    expect(nodeDiskReadings(nodeDisk(), at(25 * 60_000))[0].bad).toBe(false);
    const [silent] = nodeDiskReadings(nodeDisk(), at(NODE_DISK_SILENT_MS + 1));
    expect(silent.label).toBe(`The hub's node ${NODE} disk unread since 2026-11-11 02:00 UTC`);
    expect(silent.details).toMatchObject({ lastReadAt: T0.toISOString(), error: expect.stringMatching(/ENOENT/) });
  });

  describe("the shells' quota beside the node's figures (AFK-7952)", () => {
    const QUOTA = "/api/v1/namespaces/afk-shells/resourcequotas/shells";
    beforeEach(() => {
      process.env.AFK_SHELL_IMAGE = "zot/afk/shell@sha256:aa";
      delete process.env.AFK_SHELL_NAMESPACE;
    });
    afterEach(() => {
      delete process.env.AFK_SHELL_IMAGE;
    });

    it("carries the quota's hard and used ephemeral storage in the group's details, the reading otherwise unchanged", async () => {
      const asked: string[] = [];
      // Two live shell pods, 1152Mi each, against the chart's 8Gi.
      const get = async (path: string) => {
        asked.push(path);
        return { status: { hard: { "limits.ephemeral-storage": "8Gi" }, used: { "limits.ephemeral-storage": "2304Mi" } } };
      };
      await readNodeDisk(PATH, T0, statfs(21), NODE);
      const without = nodeDiskReadings(nodeDisk(), T0)[0];
      nodeDisk()!.shellsQuota = await readShellsQuota(T0, get);
      expect(asked).toEqual([QUOTA]);
      const [r] = nodeDiskReadings(nodeDisk(), T0);
      expect(r.details?.shellsQuota).toEqual({ namespace: "afk-shells", hard: "8Gi", used: "2304Mi", readAt: T0.toISOString() });
      expect({ ...r, details: { ...r.details, shellsQuota: undefined } }).toEqual({ ...without, details: { ...without.details, shellsQuota: undefined } });
      expect(String(r.details?.runbook)).toMatch(/`shellsQuota`/);
    });

    it("is read by the sweep's tick, beside the node's own statfs, and a refusal there reads as an error", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "node-disk-"));
      const env = { AFK_NODE_DISK_PATH: process.env.AFK_NODE_DISK_PATH, NODE_NAME: process.env.NODE_NAME };
      process.env.AFK_NODE_DISK_PATH = dir;
      process.env.NODE_NAME = NODE;
      let answer: () => Promise<Record<string, unknown> | null> = async () => ({ status: { hard: { "limits.ephemeral-storage": "8Gi" }, used: { "limits.ephemeral-storage": "1152Mi" } } });
      const asked: string[] = [];
      const fail = async () => {
        throw new Error("not this");
      };
      setKubeForTests({ get: async (p) => (asked.push(p), answer()), create: fail, remove: fail });
      try {
        await nodeDiskClock.tick(T0);
        expect(asked).toEqual([QUOTA]);
        expect(nodeDisk()).toMatchObject({ path: dir, error: null, shellsQuota: { namespace: "afk-shells", hard: "8Gi", used: "1152Mi", readAt: T0.toISOString() } });
        const [read] = nodeDiskReadings(nodeDisk(), T0);
        expect(read.details?.shellsQuota).toMatchObject({ hard: "8Gi", used: "1152Mi" });

        answer = async () => {
          throw new Error(`GET ${QUOTA}: the cluster's API answered 403 forbidden`);
        };
        await nodeDiskClock.tick(at(5 * 60_000));
        const [refused] = nodeDiskReadings(nodeDisk(), at(5 * 60_000));
        expect(refused.details?.shellsQuota).toEqual({ namespace: "afk-shells", error: expect.stringMatching(/403 forbidden/), readAt: at(5 * 60_000).toISOString() });
        expect(refused).toMatchObject({ groupKey: NODE_DISK_GROUP_KEY, label: read.label, bad: read.bad, details: { path: dir, node: NODE } });
      } finally {
        setKubeForTests(null);
        for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("says why where the quota can't be read, and the reading stays as it is", async () => {
      const refused = async () => {
        throw new Error(`GET ${QUOTA}: the cluster's API answered 403 resourcequotas "shells" is forbidden`);
      };
      await readNodeDisk(PATH, T0, statfs(9), NODE);
      nodeDisk()!.shellsQuota = await readShellsQuota(T0, refused);
      const [r] = nodeDiskReadings(nodeDisk(), T0);
      expect(r).toMatchObject({ label: `The hub's node ${NODE} disk 86% full`, bad: true, details: { percent: 86, free: "9.0 GiB" } });
      expect(r.details?.shellsQuota).toEqual({ namespace: "afk-shells", error: expect.stringMatching(/403 .*forbidden/), readAt: T0.toISOString() });

      // The quota is read apart from the statfs, so a silent mount's reading carries it too.
      await readNodeDisk(PATH, at(NODE_DISK_SILENT_MS + 1), missing, NODE);
      const quota = { namespace: "afk-shells", hard: "8Gi", used: "1152Mi", readAt: at(NODE_DISK_SILENT_MS + 1).toISOString() };
      nodeDisk()!.shellsQuota = quota;
      const [silent] = nodeDiskReadings(nodeDisk(), at(NODE_DISK_SILENT_MS + 1));
      expect(silent).toMatchObject({ label: `The hub's node ${NODE} disk unread since 2026-11-11 02:00 UTC`, details: { shellsQuota: quota } });

      expect(await readShellsQuota(T0, async () => null)).toMatchObject({ error: "no ResourceQuota shells in afk-shells" });
      delete process.env.AFK_SHELL_IMAGE;
      const never = vi.fn();
      expect(await readShellsQuota(T0, never)).toMatchObject({ error: "this hub has no terminals, so no shells quota" });
      expect(never).not.toHaveBeenCalled();
    });
  });

  it("reads silent from the start where no mount is named", async () => {
    await readNodeDisk(undefined, T0, statfs(21), NODE);
    expect(nodeDisk()?.error).toBe("no mount is named");
    expect(nodeDisk()?.last).toBeNull();
  });

  it("wakes the ops manager once the disk crosses the line, and again when it comes back", async () => {
    const product = await createProduct(`node disk ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "hub_server", label: "The hub's server processes" });
    // The hub_server source's node-disk group, read as the collector reads it, from the sweep's state.
    const woken: { task: string }[] = [];
    const w: AlertPollWorld = {
      listActiveProducts: async () => (await listProducts("active")).filter((p) => p.id === product.id),
      listAlertSources,
      listAlertGroupStates,
      recordAlertReading,
      markAlertGroupWoken,
      collect: async () => nodeDiskReadings(nodeDisk(), new Date()),
      tell: async (_productId, say, settled) => {
        const said = await say(null);
        if (!said) return { dropped: true };
        woken.push({ task: String(said.message) });
        const r = { woke: `s${woken.length}` };
        await settled(r);
        return r;
      },
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    const sweep = async (m: number) => {
      vi.setSystemTime(at(m * 60_000));
      await sweepAlertPoll(at(m * 60_000), w);
    };
    const state = async () => (await listAlertGroupStates(product.id)).find((s) => s.sourceId === source.id && s.groupKey === NODE_DISK_GROUP_KEY);

    // Room to spare: ok, and nobody woken.
    await readNodeDisk(PATH, T0, statfs(21), NODE);
    await sweep(0);
    await sweep(5);
    expect(await state()).toMatchObject({ state: "ok", lastWokenState: null });
    expect(woken).toEqual([]);

    // An install's images take it past 85%: bad once it persists, and one wake for it.
    await readNodeDisk(PATH, at(10 * 60_000), statfs(8), NODE);
    for (const m of [10, 15, 20, 25]) await sweep(m);
    expect(await state()).toMatchObject({ state: "bad", lastWokenState: "bad", label: `The hub's node ${NODE} disk 87% full` });
    expect(woken).toHaveLength(1);

    // Image GC frees room: it comes back, and the ops manager hears so once.
    await readNodeDisk(PATH, at(30 * 60_000), statfs(20), NODE);
    for (const m of [30, 35, 40]) await sweep(m);
    expect(await state()).toMatchObject({ state: "ok", lastWokenState: "ok" });
    expect(woken).toHaveLength(2);
  });

  // Where no ops manager hears it, the Admins' Inbox does (AFK-10028).
  describe("the Admins' item where no ops manager hears it", () => {
    it("lists the disk once it reads full, naming how full and where to look, and drops it once it reads under", async () => {
      await readNodeDisk(PATH, T0, statfs(21), NODE);
      nodeDisk()!.heard = false;
      expect(nodeDiskAlert(nodeDisk(), T0)).toBeNull();

      await readNodeDisk(PATH, at(5 * 60_000), statfs(8), NODE);
      await readNodeDisk(PATH, at(10 * 60_000), statfs(7), NODE);
      const item = nodeDiskAlert(nodeDisk(), at(10 * 60_000))!;
      expect(item).toMatchObject({
        key: "alert:node-disk",
        kind: "alert",
        product: null,
        client: null,
        title: `The hub's node ${NODE} disk is 89% full`,
        subject: "Node disk 89% full",
        snippet: "7.0 GiB free of 61.0 GiB.",
        // When it first read full, so a later reading pushes nothing new.
        at: at(5 * 60_000).toISOString(),
      });
      const body = item.alert!.body;
      expect(body[0]).toBe(`The disk under the hub's node ${NODE} is 89% full: 54.0 GiB used of 61.0 GiB, 7.0 GiB free. Once it fills, nothing on it can write.`);
      // Any hub's node: its images, finished pods and claims, with how to read each; nothing of the sample's.
      expect(body.join("\n")).toContain("kubectl get node <node> -o yaml");
      expect(body.join("\n")).toContain("kubectl get pods -A --field-selector=status.phase!=Running");
      expect(body.join("\n")).toContain("`kubectl get pvc -A`");
      expect(body.join("\n")).not.toMatch(/buildx|up\.sh|INSTALL-local/);
      expect(body.at(-1)).toBe("This leaves the Inbox once the disk is under 85% again.");
      // An alert about the machine: the installation's Admins, at All clients.
      expect(addressOf(item, {})).toEqual({ kind: "admins", scope: { kind: "all" } });

      await readNodeDisk(PATH, at(15 * 60_000), statfs(20), NODE);
      expect(nodeDiskAlert(nodeDisk(), at(15 * 60_000))).toBeNull();
      expect(nodeDisk()!.fullSince).toBeNull();
    });

    it("on the local sample's node, names its images, the builder's cache and the claims, with how to read and free each", async () => {
      await readNodeDisk(PATH, T0, statfs(7), LOCAL_SAMPLE_NODE);
      nodeDisk()!.heard = false;
      const item = nodeDiskAlert(nodeDisk(), T0)!;
      expect(item.title).toBe(`The hub's node ${LOCAL_SAMPLE_NODE} disk is 89% full`);
      const body = item.alert!.body.join("\n");
      for (const where of [
        "docker exec afk-local-control-plane crictl images",
        "`deploy/local/up.sh` removes those no container uses at each upgrade",
        "docker buildx du --builder afk-local",
        "run `docker buildx prune --builder afk-local --all --force`",
        "kubectl --context kind-afk-local get pvc -A",
        "docs/INSTALL-local.md's Its disk",
        "never shrink",
      ]) {
        expect(body).toContain(where);
      }
      expect(item.alert!.body.at(-1)).toBe("This leaves the Inbox once the disk is under 85% again.");
    });

    it("names the inodes where they run short", async () => {
      await readNodeDisk(PATH, T0, statfs(21, { files: 1_000_000, ffree: 50_000 }), NODE);
      nodeDisk()!.heard = false;
      expect(nodeDiskAlert(nodeDisk(), T0)).toMatchObject({ subject: "Node disk 95% of its inodes used" });
    });

    it("lists nothing where an ops manager hears it, before the tick has read whether one does, or once the figures are old", async () => {
      await readNodeDisk(PATH, T0, statfs(7), NODE);
      expect(nodeDiskAlert(nodeDisk(), T0)).toBeNull();
      nodeDisk()!.heard = true;
      expect(nodeDiskAlert(nodeDisk(), T0)).toBeNull();
      nodeDisk()!.heard = false;
      expect(nodeDiskAlert(nodeDisk(), T0)).not.toBeNull();
      expect(nodeDiskAlert(nodeDisk(), at(NODE_DISK_SILENT_MS + 1))).toBeNull();
      expect(nodeDiskListed(nodeDisk(), at(NODE_DISK_SILENT_MS + 1))).toBe(false);
    });

    it("an ops manager hears it only through an enabled hub_server source on a product with the ops manager on", async () => {
      for (const p of await listProducts("active")) await setProductRole(p.id, "ops_manager", false);
      expect(await opsManagerHears()).toBe(false);
      // A client's own product with its ops manager on, but no hub_server source: the local sample's case.
      const own = await createProduct(`client product ${Math.random()}`);
      await setProductRole(own.id, "ops_manager", true);
      expect(await opsManagerHears()).toBe(false);
      const afk = await createProduct(`afk ${Math.random()}`);
      await upsertAlertSource({ productId: afk.id, kind: "hub_server", label: "The hub's server processes" });
      expect(await opsManagerHears()).toBe(false);
      await setProductRole(afk.id, "ops_manager", true);
      expect(await opsManagerHears()).toBe(true);
      await upsertAlertSource({ productId: afk.id, kind: "hub_server", label: "The hub's server processes", enabled: false });
      expect(await opsManagerHears()).toBe(false);
    });
  });
});
