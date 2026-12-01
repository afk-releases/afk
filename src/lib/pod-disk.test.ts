import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { cleanDisk, DISK_FULL_FREE_SHARE, DISK_TELL_FREE_SHARE, DiskWatch, diskBand, freeShare, readPodDisk, walkDisk, type PodDisk } from "./pod-disk";

const GiB = 1024 ** 3;
/** A 16 GiB disk with `free` GiB left and `freeFiles` of its 1,048,576 inodes. */
const disk = (free: number, freeFiles = 1_000_000): PodDisk => ({ sizeBytes: 16 * GiB, freeBytes: free * GiB, files: 1_048_576, freeFiles });

describe("a cell session's own disk (AFK-9717)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("is read only where the template says it is a claim of the pod's own, as what the session's user may still write", () => {
    const stat = () => ({ blocks: 4_000_000, bavail: 1_000_000, bfree: 1_200_000, bsize: 4096, files: 1_048_576, ffree: 900_000 });
    expect(readPodDisk({ AFK_DISK_CLAIM: "1" }, "/afk-disk", stat)).toEqual({ sizeBytes: 4_000_000 * 4096, freeBytes: 1_000_000 * 4096, files: 1_048_576, freeFiles: 900_000 });
    // A sessions.local pod, or one an agent made before the move, carries no such variable.
    expect(readPodDisk({}, "/afk-disk", stat)).toBeNull();
    expect(readPodDisk({ AFK_DISK_CLAIM: "1" }, "/afk-disk", () => {
      throw new Error("ENOENT");
    })).toBeNull();
  });

  it("is filling below a quarter free and full below 2%, of its bytes or its inodes, whichever runs shorter", () => {
    expect([DISK_TELL_FREE_SHARE, DISK_FULL_FREE_SHARE]).toEqual([0.25, 0.02]);
    expect(diskBand(disk(8))).toBe("ok");
    expect(diskBand(disk(3.9))).toBe("filling");
    expect(diskBand(disk(0.3))).toBe("full");
    // Plenty of bytes, but its inodes all but gone: a write fails as ENOSPC all the same.
    expect(diskBand(disk(8, 200_000))).toBe("filling");
    expect(diskBand(disk(8, 10_000))).toBe("full");
    expect(freeShare(disk(8, 200_000))).toBeCloseTo(200_000 / 1_048_576);
  });

  it("takes from a report only what is a disk", () => {
    expect(cleanDisk({ ...disk(2), parts: { tmp: { bytes: 5, files: 2 }, scratch: { bytes: -1, files: 1 }, home: "lots" } })).toEqual({ ...disk(2), parts: { tmp: { bytes: 5, files: 2 } } });
    expect(cleanDisk({ sizeBytes: 0, freeBytes: 0, files: 0, freeFiles: 0 })).toBeNull();
    expect(cleanDisk({ sizeBytes: 10 })).toBeNull();
    expect(cleanDisk("nonsense")).toBeNull();
    // Never more free than there is.
    expect(cleanDisk({ sizeBytes: 10, freeBytes: 20, files: 5, freeFiles: 9 })).toEqual({ sizeBytes: 10, freeBytes: 10, files: 5, freeFiles: 5 });
  });

  it("walks each top-level directory off the runner's thread, counting a file linked twice once, as du does", async () => {
    const root = mkdtempSync(`${tmpdir()}/afk-9717-`);
    dirs.push(root);
    mkdirSync(`${root}/tmp/deep`, { recursive: true });
    mkdirSync(`${root}/scratch/clone/node_modules`, { recursive: true });
    writeFileSync(`${root}/tmp/deep/big`, Buffer.alloc(1024 * 1024, 1));
    writeFileSync(`${root}/scratch/store-file`, Buffer.alloc(512 * 1024, 1));
    // pnpm hardlinks its store into node_modules: one file, counted once.
    linkSync(`${root}/scratch/store-file`, `${root}/scratch/clone/node_modules/linked`);
    const parts = (await walkDisk(root, 10_000))!;
    expect(Object.keys(parts).sort()).toEqual(["scratch", "tmp"]);
    expect(parts.tmp.bytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(parts.tmp.files).toBe(3);
    expect(parts.scratch.bytes).toBeGreaterThanOrEqual(512 * 1024);
    expect(parts.scratch.bytes).toBeLessThan(1024 * 1024);
    expect(parts.scratch.files).toBe(4);
  });

  it("gives up a walk past its deadline, so the report goes without it", async () => {
    const root = mkdtempSync(`${tmpdir()}/afk-9717-`);
    dirs.push(root);
    mkdirSync(`${root}/tmp`);
    expect(await walkDisk(root, 0)).toBeNull();
    expect(await walkDisk(`${root}/missing`, 10_000)).toBeNull();
  });

  it("walks only where a reading's band rises, and again once a report that carried one never reached the hub", async () => {
    let walks = 0;
    const watch = new DiskWatch(async () => {
      walks++;
      return { tmp: { bytes: 1, files: 1 } };
    });
    expect(await watch.reading(disk(8))).toEqual(disk(8));
    expect(await watch.reading(disk(3))).toEqual({ ...disk(3), parts: { tmp: { bytes: 1, files: 1 } } });
    expect(await watch.reading(disk(2.5))).toEqual(disk(2.5));
    expect(walks).toBe(1);
    expect((await watch.reading(disk(0.1)))!.parts).toBeDefined();
    watch.unsent();
    expect((await watch.reading(disk(0.1)))!.parts).toBeDefined();
    expect(walks).toBe(3);
    // Back under the share, then past it again: a fresh crossing.
    await watch.reading(disk(8));
    expect((await watch.reading(disk(3)))!.parts).toBeDefined();
    expect(walks).toBe(4);
    expect(await watch.reading(null)).toBeNull();
  });
});
