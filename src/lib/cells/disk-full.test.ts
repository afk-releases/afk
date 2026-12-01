import { afterEach, describe, expect, it } from "vitest";
import type { PodDisk } from "../pod-disk";
import { carriesStamp } from "../told-stamp";
import { DISK_EASE_MS, DISK_GAP_MS, decideDisk, diskFullAtEnd, forgetDisks, noteDisk, tmpFrees, type DiskWorld } from "./disk-full";
import { diskEndLine, holdsWords } from "./disk-words";

const GiB = 1024 ** 3;
const MIN = 60_000;
const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const disk = (free: number, parts?: PodDisk["parts"]): PodDisk => ({ sizeBytes: 16 * GiB, freeBytes: free * GiB, files: 1_048_576, freeFiles: 1_000_000, ...(parts ? { parts } : {}) });
const part = (gib: number, files = 1000) => ({ bytes: gib * GiB, files });

/** A world whose store is a list of events, whose live sessions hear what they are told, and whose cell moves what it is asked. */
function world(opts: { live?: boolean; moves?: boolean } = {}) {
  const events: { session: string; type: string; payload: Record<string, unknown> }[] = [];
  const told: { session: string; message: string; type: string }[] = [];
  const moved: { session: string; words: string }[] = [];
  const w: DiskWorld = {
    async lastDiskEvent(sessionId) {
      const e = events.filter((x) => x.session === sessionId && (x.type === "disk_filling" || x.type === "disk_eased")).at(-1);
      return e ? { type: e.type, payload: e.payload, at: new Date(T0).toISOString() } : null;
    },
    async record(session, type, payload) {
      events.push({ session, type, payload: payload as Record<string, unknown> });
    },
    async tell(session, message, event) {
      if (opts.live === false) return false;
      told.push({ session, message: String(message), type: event.type });
      events.push({ session, type: event.type, payload: event.payload as Record<string, unknown> });
      return true;
    },
    async move(session, words) {
      if (opts.moves === false) return false;
      moved.push({ session, words });
      return true;
    },
  };
  return { w, events, told, moved };
}

describe("a cell session whose own disk fills (AFK-9717)", () => {
  afterEach(() => forgetDisks());

  it("is told once as it passes the tell share, naming what holds it, with the told stamp the lost-tells sweep reads", async () => {
    const { w, told, events } = world();
    expect(await noteDisk("s", "r1", disk(8), T0, w)).toBeNull();
    expect(await noteDisk("s", "r1", disk(3.5, { scratch: part(7), tmp: part(4), home: part(1), mise: part(0.05) }), T0 + MIN, w)).toEqual({ kind: "tell", level: "filling" });
    for (let m = 2; m < 12; m++) expect(await noteDisk("s", "r1", disk(3), T0 + m * MIN, w)).toBeNull();
    expect(told).toHaveLength(1);
    expect(told[0].message).toContain("Your session's own disk, /afk-disk, is filling: 3.5 GiB of 16.0 GiB free.");
    expect(told[0].message).toContain("It holds /afk-disk/scratch 7.0 GiB, /tmp 4.0 GiB, /afk-disk/home 1.0 GiB.");
    const event = events.find((e) => e.type === "disk_filling")!;
    expect(carriesStamp(event)).toBe(true);
    expect(event.payload.told).toEqual({ kind: "disk", session: "s", since: new Date(T0 + MIN).toISOString(), level: "filling" });
    // The words aren't kept, so the transcript's line says what they were for.
    expect(event.payload.line).toBe("the session's disk is filling: 3.5 GiB of 16.0 GiB free, holding /afk-disk/scratch 7.0 GiB, /tmp 4.0 GiB, /afk-disk/home 1.0 GiB · told");
  });

  it("is moved once at the full share where emptying /tmp frees enough, and not again while that filling lasts", async () => {
    const { w, moved, told } = world();
    await noteDisk("s", "r1", disk(3, { tmp: part(5) }), T0, w);
    expect(await noteDisk("s", "r1", disk(0.2, { tmp: part(9), scratch: part(5) }), T0 + MIN, w)).toEqual({ kind: "move" });
    expect(moved).toEqual([{ session: "s", words: "it held /tmp 9.0 GiB, /afk-disk/scratch 5.0 GiB" }]);
    expect(told).toHaveLength(1);
    // The new pod's first report reads the filling back from the store, so a disk full again moves nothing.
    expect(await noteDisk("s", "r2", disk(0.1, { scratch: part(14) }), T0 + 3 * MIN, w)).toBeNull();
    expect(moved).toHaveLength(1);
  });

  it("is told again at the full share, and not moved, where a new pod would free nothing but /tmp", async () => {
    const { w, moved, told, events } = world();
    await noteDisk("s", "r1", disk(3), T0, w);
    expect(await noteDisk("s", "r1", disk(0.2, { scratch: part(13), tmp: part(1) }), T0 + MIN, w)).toEqual({ kind: "tell", level: "full" });
    expect(moved).toEqual([]);
    expect(told[1].message).toContain("is full: 0.2 GiB of 16.0 GiB free");
    expect(told[1].message).toContain("It holds /afk-disk/scratch 13.0 GiB, /tmp 1.0 GiB.");
    expect(told[1].message).toContain("so the platform has not moved you");
    expect(events.at(-1)!.payload.line).toBe("the session's disk is full: 0.2 GiB of 16.0 GiB free, holding /afk-disk/scratch 13.0 GiB, /tmp 1.0 GiB · told, and not moved, since a new pod would empty only /tmp");
    // Where the walk ran out of time, nothing shows a new pod frees room, so it is told, and says it couldn't read what holds it.
    const other = world();
    expect(await noteDisk("t", "r1", disk(0.1), T0, other.w)).toEqual({ kind: "tell", level: "full" });
    expect(other.told[0].message).toContain("What holds it could not be read in time.");
  });

  it("is told rather than moved on a cell that moves nothing", async () => {
    const { w, told, moved } = world({ moves: false });
    expect(await noteDisk("s", "r1", disk(0.2, { tmp: part(10) }), T0, w)).toEqual({ kind: "tell", level: "full" });
    expect(moved).toEqual([]);
    expect(told).toHaveLength(1);
  });

  it("is told at its next reading where it wasn't live to hear the first", async () => {
    const away = world({ live: false });
    expect(await noteDisk("s", "r1", disk(3), T0, away.w)).toBeNull();
    const back = world();
    expect(await noteDisk("s", "r1", disk(3), T0 + MIN, back.w)).toEqual({ kind: "tell", level: "filling" });
  });

  it("ends a filling only after ten minutes of readings back above the tell share, so a disk at the line is told once", async () => {
    const { w, told, events } = world();
    await noteDisk("s", "r1", disk(3), T0, w);
    // Back and forth across the line, ending under it: one filling.
    for (let m = 1; m <= 9; m++) await noteDisk("s", "r1", disk(m % 2 ? 3.9 : 4.5), T0 + m * MIN, w);
    expect(told).toHaveLength(1);
    for (let m = 10; m < 10 + DISK_EASE_MS / MIN; m++) expect(await noteDisk("s", "r1", disk(5), T0 + m * MIN, w)).toBeNull();
    expect(await noteDisk("s", "r1", disk(5), T0 + (10 + DISK_EASE_MS / MIN) * MIN, w)).toEqual({ kind: "eased" });
    expect(events.at(-1)!.type).toBe("disk_eased");
    expect(await noteDisk("s", "r1", disk(3), T0 + 30 * MIN, w)).toEqual({ kind: "tell", level: "filling" });
  });

  it("neither tells nor moves again across a restart within one filling", async () => {
    const { w, told } = world();
    await noteDisk("s", "r1", disk(3), T0, w);
    // A restart forgets this server's memory; the runner's next report reads the store.
    forgetDisks();
    expect(await noteDisk("s", "r1", disk(2.8), T0 + MIN, w)).toBeNull();
    expect(told).toHaveLength(1);
  });

  it("reads a session that ends with its disk full from its last report: freed by a new pod or not, and once", () => {
    const { w } = world();
    return (async () => {
      await noteDisk("frees", "r1", disk(0.1, { tmp: part(12) }), T0, { ...w, move: async () => false, tell: async () => true });
      await noteDisk("holds", "r1", disk(0.1, { scratch: part(15) }), T0, w);
      await noteDisk("fine", "r1", disk(3), T0, w);
      expect(diskFullAtEnd("frees", T0 + MIN)).toEqual({ frees: true, holds: "/tmp 12.0 GiB", moved: false });
      expect(diskFullAtEnd("frees", T0 + MIN)).toBeNull();
      expect(diskFullAtEnd("holds", T0 + MIN)).toEqual({ frees: false, holds: "/afk-disk/scratch 15.0 GiB", moved: false });
      // Moved once this filling, a session that fills /tmp again ends: a revive would fill it again (as on the full copy, 24 Nov 2026).
      await noteDisk("again", "r1", disk(0.1, { tmp: part(15) }), T0, w);
      expect(diskFullAtEnd("again", T0 + MIN)).toEqual({ frees: false, holds: "/tmp 15.0 GiB", moved: true });
      expect(diskFullAtEnd("fine", T0 + MIN)).toBeNull();
      // A last report older than three reports says nothing of the end.
      await noteDisk("old", "r1", disk(0.1), T0, w);
      expect(diskFullAtEnd("old", T0 + DISK_GAP_MS + 1)).toBeNull();
    })();
  });

  it("frees room only where emptying /tmp takes both bytes and inodes back above the tell share", () => {
    expect(tmpFrees(disk(0.1), { tmp: part(4) })).toBe(true);
    expect(tmpFrees(disk(0.1), { tmp: part(3) })).toBe(false);
    expect(tmpFrees({ ...disk(0.1), freeFiles: 1000 }, { tmp: part(10, 100_000) })).toBe(false);
    expect(tmpFrees(disk(0.1), null)).toBe(false);
    expect(decideDisk(null, disk(0.1, { tmp: part(10) }), T0).act).toEqual({ kind: "move" });
  });

  it("says what held a disk largest first, and why a full one was not revived", () => {
    expect(holdsWords({ workspace: part(0.5), lost: part(0.01), cache: part(2) })).toBe("/afk-disk/cache 2.0 GiB, /afk-disk/workspace 0.5 GiB");
    expect(holdsWords({})).toBeNull();
    expect(diskEndLine("/tmp 15.6 GiB", true)).toBe(
      "the session's disk filled again, holding /tmp 15.6 GiB, after the platform had moved the session to a new pod for this filling, so afk didn't revive it again: a message brings it back, so ask it there to delete what it no longer needs and keep large data out of /tmp",
    );
    expect(diskEndLine("/afk-disk/scratch 15.0 GiB")).toBe(
      "the session's disk filled, holding /afk-disk/scratch 15.0 GiB, and a new pod would empty only /tmp, which would not free enough, so afk didn't revive the session: a message brings it back, so ask it there to delete what it no longer needs",
    );
    // Only a Do's line names Start, which begins a fresh Do (AFK-9898).
    expect(diskEndLine("/afk-disk/scratch 15.0 GiB", false, true)).toBe(
      "the session's disk filled, holding /afk-disk/scratch 15.0 GiB, and a new pod would empty only /tmp, which would not free enough, so afk didn't revive the session: a message brings it back, so ask it there to delete what it no longer needs, or Start on the todo begins a fresh Do on an empty disk",
    );
    expect(diskEndLine(null, true, true)).toBe(
      "the session's disk filled again, after the platform had moved the session to a new pod for this filling, so afk didn't revive it again: a message brings it back, so ask it there to delete what it no longer needs and keep large data out of /tmp, or Start on the todo begins a fresh Do on an empty disk",
    );
  });
});
