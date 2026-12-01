import { afterEach, describe, expect, it } from "vitest";
import { pack } from "../delivery/delivery-job";
import { bytesOfLengths, CLAIM_MS, claimCopyMap, forgetCopyMapClaims, mapSweepWords, mountedMaps, sweepMapsIn } from "./copy-maps";
import { mapsNs } from "./copy-maps.fixture";

const NS = "afk-sandbox";
const source = { "afk.dev/copy-install": "source" };
/** A map of `bytes` bytes of tree, as a pack makes one. */
const made = (ns: ReturnType<typeof mapsNs>, name: string, bytes = 3000, labels: Record<string, string> = source) =>
  ns.maps.set(name, { labels, binaryData: { "tree.tgz": Buffer.alloc(bytes, 7).toString("base64") } });

afterEach(() => forgetCopyMapClaims());

describe("the copies' install maps' sweep (AFK-11706)", () => {
  it("deletes each map no Job mounts and nothing claimed, sized without its data, and leaves every other ConfigMap", async () => {
    const ns = mapsNs();
    made(ns, "copy-src-stale");
    made(ns, "copy-move-stale", 1500);
    made(ns, "copy-src-mounted");
    made(ns, "copy-src-ended");
    made(ns, "root-at-a-commit", 3000, { "afk.dev/terraform-root": "hub-infra" });
    // A running Job and an ended one with labels of its own: every Job there is read, whatever its labels.
    ns.jobs.set("copy-base-a-1", ["copy-src-mounted"]);
    ns.jobs.set("throwaway-apply-b", ["copy-src-ended"]);
    const s = await sweepMapsIn(ns.k, NS);
    expect(s).toEqual({ found: 4, deleted: 2, bytes: 4500, mounted: 2, claimed: 0, left: 0 });
    expect([...ns.maps.keys()].sort()).toEqual(["copy-src-ended", "copy-src-mounted", "root-at-a-commit"]);
    // The list is kubectl's table, and each map is sized by the template alone: no map's data is read.
    expect(ns.calls.filter((c) => c.includes("configmaps") || c.includes("configmap")).every((c) => !c.includes("json") && !c.includes("yaml"))).toBe(true);
  });

  it("keeps a map a live copy at the same commit reuses, from its pack's read on, and deletes it once its claim is a day old and no Job mounts it", async () => {
    const ns = mapsNs();
    const make = async () => ({ labels: source, binaryData: { "tree.tgz": Buffer.from("tree").toString("base64") } });
    // A copy a lifetime before packed it; this lifetime's copy at the commit claims it, then finds it there and reuses it.
    await pack(ns.k, NS, "copy-src-shared", "packing tree.tgz", make);
    forgetCopyMapClaims();
    const at = Date.now();
    await claimCopyMap("copy-src-shared", at);
    await pack(ns.k, NS, "copy-src-shared", "packing tree.tgz", make);
    expect(ns.calls.filter((c) => c[0] === "create")).toHaveLength(1);
    expect(await sweepMapsIn(ns.k, NS, at + 60_000)).toMatchObject({ found: 1, deleted: 0, claimed: 1 });
    // Its Job mounts it past the claim's day; once that Job is gone, the map goes.
    ns.jobs.set("copy-rest-b-1", ["copy-src-shared"]);
    expect(await sweepMapsIn(ns.k, NS, at + CLAIM_MS)).toMatchObject({ deleted: 0, mounted: 1 });
    ns.jobs.clear();
    expect(await sweepMapsIn(ns.k, NS, at + CLAIM_MS)).toMatchObject({ deleted: 1, claimed: 0 });
    expect(ns.maps.size).toBe(0);
  });

  it("keeps each of a move's maps a group once its packs claim them (AFK-11730's split)", async () => {
    const ns = mapsNs();
    for (const name of ["copy-move-group-1", "copy-move-group-2", "copy-move-older"]) made(ns, name);
    await claimCopyMap("copy-move-group-1");
    await claimCopyMap("copy-move-group-2");
    expect(await sweepMapsIn(ns.k, NS)).toMatchObject({ found: 3, deleted: 1, claimed: 2 });
    expect([...ns.maps.keys()].sort()).toEqual(["copy-move-group-1", "copy-move-group-2"]);
  });

  it("lets a claim made while a delete is under way take its turn after it, so the pack that claimed makes the map again", async () => {
    const ns = mapsNs();
    made(ns, "copy-src-a");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = (async (args: string[], input?: string) => {
      if (args.includes("delete")) await held;
      return ns.k(args, input);
    }) as typeof ns.k;
    const sweeping = sweepMapsIn(slow, NS);
    await new Promise((r) => setTimeout(r, 10));
    let claimedAt = 0;
    const claiming = claimCopyMap("copy-src-a").then(() => (claimedAt = ns.maps.size + 1));
    await new Promise((r) => setTimeout(r, 10));
    expect(claimedAt).toBe(0);
    release();
    await Promise.all([sweeping, claiming]);
    // The claim landed after the delete, so the pack after it reads no map and makes it again.
    expect(claimedAt).toBe(1);
    await pack(ns.k, NS, "copy-src-a", "packing tree.tgz", async () => ({ labels: source, binaryData: { "tree.tgz": "dHJlZQ==" } }));
    expect(ns.maps.has("copy-src-a")).toBe(true);
    expect(await sweepMapsIn(ns.k, NS)).toMatchObject({ deleted: 0, claimed: 1 });
  });

  it("deletes at most its cap a sweep and says how many are left, so a backlog drains over sweeps", async () => {
    const ns = mapsNs();
    for (const n of [1, 2, 3, 4, 5]) made(ns, `copy-src-${n}`, 1536);
    const first = await sweepMapsIn(ns.k, NS, Date.now(), 2);
    expect(first).toEqual({ found: 5, deleted: 2, bytes: 3072, mounted: 0, claimed: 0, left: 3 });
    expect(mapSweepWords("afk", NS, first)).toBe("afk: 5 install maps found in afk-sandbox, 2 deleted (3 KiB), 0 kept (0 mounted by a Job, 0 claimed), 3 left for the next sweep");
    expect(await sweepMapsIn(ns.k, NS, Date.now(), 2)).toMatchObject({ found: 3, deleted: 2, left: 1 });
    expect(await sweepMapsIn(ns.k, NS, Date.now(), 2)).toMatchObject({ found: 1, deleted: 1, left: 0 });
  });

  it("fails whole where the maps or the Jobs can't be read, deleting nothing", async () => {
    const ns = mapsNs();
    made(ns, "copy-src-a");
    const refused = (async (args: string[]) => (args.includes("jobs") ? { ok: false, code: 1, out: "Forbidden", stdout: "", stderr: "Forbidden" } : ns.k(args))) as typeof ns.k;
    await expect(sweepMapsIn(refused, NS)).rejects.toThrow("the Jobs in afk-sandbox couldn't be read: Forbidden");
    expect(ns.maps.size).toBe(1);
  });

  it("reads a projected volume's maps as mounted, and binaryData's base64 as three quarters of its length", () => {
    const jobs = { items: [{ spec: { template: { spec: { volumes: [{ projected: { sources: [{ configMap: { name: "copy-src-p" } }, { secret: {} }] } }, { emptyDir: {} }] } } } }] };
    expect([...mountedMaps(JSON.stringify(jobs))]).toEqual(["copy-src-p"]);
    expect(bytesOfLengths("b4 b8 d5 ")).toBe(3 + 6 + 5);
  });
});
