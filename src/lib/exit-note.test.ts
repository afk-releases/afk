import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uncleanServerEnds, writeServerReading } from "@/lib/store/bound/server-readings";
import type { ServerReadingWrite } from "@/lib/store/server-readings";
import { exitNotesDir, exitWords, NOTE_KEEP_MS, REASON_CHARS, takeExitNote, writeExitNote, type ExitNote } from "./exit-note";
import { HOLDER } from "./leader-holder";
import { takeSample, writeServerReadings } from "./server-readings";

// AFK-13589: a hub server that exits on a lost lease, or on a stop that
// couldn't finish, leaves a note in its pod, which the next process there
// carries onto the end it finds.

const GiB = 2 ** 30;
const H = "2026-12-09T16:00:00.000Z";
const dirs: string[] = [];
const aDir = () => {
  const d = mkdtempSync(path.join(tmpdir(), "afk-exit-notes-"));
  dirs.push(d);
  return d;
};
const g = globalThis as unknown as { __afkServerReadings?: unknown };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete g.__afkServerReadings;
  vi.unstubAllEnvs();
});

const note = (o: Partial<ExitNote> = {}): ExitNote => ({ holder: "afk-hub-a/1/aaaa", cause: "refused", reason: "another server holds the lease now", at: "2026-12-09T16:39:11.900Z", ...o });

/** A row of a process in `pod`, at ease, with no stop mark. */
const row = (pod: string, holder: string, o: Partial<ServerReadingWrite> = {}): ServerReadingWrite => ({
  hour: H,
  holder,
  role: "leader",
  pod,
  version: "test",
  started: H,
  readAt: "2026-12-09T16:39:00.000Z",
  rssBytes: GiB,
  rssPeak: GiB,
  heapBytes: GiB / 2,
  heapPeak: GiB / 2,
  heapLimit: 2 * GiB,
  cgBytes: GiB,
  cgPeak: GiB,
  cgMax: 2 * GiB,
  gitChildren: 0,
  gitChildrenPeak: 0,
  leaseFailures: 0,
  leaseFailedAt: null,
  leaseError: null,
  ...o,
});

/**
 * This process starting in `pod` after the process before it there: its
 * first write, as the server's clock makes it. Each case writes an hour of
 * its own, since this process's holder is the same in every case.
 */
let hours = 0;
async function startIn(pod: string) {
  vi.stubEnv("POD_NAME", pod);
  takeSample({ rss: GiB, heap: GiB / 2, heapLimit: 2 * GiB, cg: null });
  await writeServerReadings(new Date(Date.parse(H) + ++hours * 3_600_000), { role: "standby" });
  return (await uncleanServerEnds(H)).find((r) => r.pod === pod && r.holder === HOLDER) ?? null;
}

describe("a server's exit note (AFK-13589)", () => {
  it("is taken back by the holder that wrote it, once, and goes with the take", async () => {
    const dir = aDir();
    writeExitNote("afk-hub-a", note(), dir);
    expect(await takeExitNote("afk-hub-a", "afk-hub-a/1/aaaa", Date.now(), dir)).toEqual(note());
    expect(await takeExitNote("afk-hub-a", "afk-hub-a/1/aaaa", Date.now(), dir)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never reads an older holder's note as the next end's, and removes it all the same", async () => {
    const dir = aDir();
    writeExitNote("afk-hub-a", note({ holder: "afk-hub-a/1/old" }), dir);
    expect(await takeExitNote("afk-hub-a", "afk-hub-a/2/next", Date.now(), dir)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    // Where no unclean end was found before it, a note there goes too.
    writeExitNote("afk-hub-a", note(), dir);
    expect(await takeExitNote("afk-hub-a", null, Date.now(), dir)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("keeps each pod's note apart on a home both servers share, and sweeps one no process came back to after a day", async () => {
    const dir = aDir();
    writeExitNote("afk-hub-a", note(), dir);
    writeExitNote("afk-hub-b", note({ holder: "afk-hub-b/1/bbbb" }), dir);
    writeExitNote("afk-hub-gone", note({ holder: "afk-hub-gone/1/cccc" }), dir);
    // Each note's time set against `now`, never left to the disk's clock, which a test's moved Date doesn't reach.
    const now = Date.now();
    const age = (name: string, ms: number) => utimesSync(path.join(dir, name), new Date(now - ms), new Date(now - ms));
    age("afk-hub-a.json", 0);
    age("afk-hub-b.json", NOTE_KEEP_MS - 60_000);
    age("afk-hub-gone.json", NOTE_KEEP_MS + 1_000);
    expect((await takeExitNote("afk-hub-a", "afk-hub-a/1/aaaa", now, dir))?.holder).toBe("afk-hub-a/1/aaaa");
    expect(readdirSync(dir)).toEqual(["afk-hub-b.json"]);
  });

  it("cuts a long reason, keeps a pod's name out of the path, and reads a note it can't parse as none", async () => {
    const dir = aDir();
    writeExitNote("../afk-hub-a", note({ reason: "x".repeat(REASON_CHARS + 50) }), dir);
    expect(readdirSync(dir)).toEqual([".._afk-hub-a.json"]);
    expect(JSON.parse(readFileSync(path.join(dir, ".._afk-hub-a.json"), "utf8")).reason).toHaveLength(REASON_CHARS);
    expect((await takeExitNote("../afk-hub-a", "afk-hub-a/1/aaaa", Date.now(), dir))?.reason).toHaveLength(REASON_CHARS);
    writeFileSync(path.join(dir, "afk-hub-a.json"), "{not json");
    expect(await takeExitNote("afk-hub-a", "afk-hub-a/1/aaaa", Date.now(), dir)).toBeNull();
    // A note missing a field, or holding one that isn't text, is none.
    writeFileSync(path.join(dir, "afk-hub-a.json"), JSON.stringify({ holder: "afk-hub-a/1/aaaa", cause: "refused", reason: 7, at: "2026-12-09T16:39:11.900Z" }));
    expect(await takeExitNote("afk-hub-a", "afk-hub-a/1/aaaa", Date.now(), dir)).toBeNull();
    expect(existsSync(path.join(dir, "afk-hub-a.json"))).toBe(false);
  });

  it("never throws where the note can't be removed, as where a directory stands at its name", async () => {
    const dir = aDir();
    mkdirSync(path.join(dir, "afk-hub-a.json", "inside"), { recursive: true });
    expect(await takeExitNote("afk-hub-a", "afk-hub-a/1/aaaa", Date.now(), dir)).toBeNull();
    expect(existsSync(path.join(dir, "afk-hub-a.json"))).toBe(true);
  });

  it("words a lost lease apart from a stop that couldn't finish", () => {
    expect(exitWords(note())).toBe("it lost its lease (refused): another server holds the lease now");
    expect(exitWords(note({ cause: "stop-deadline", reason: "the lease was not given up within its hold" }))).toBe(
      "its stop couldn't finish (stop-deadline): the lease was not given up within its hold",
    );
  });
});

describe("the next process in the pod, at its first write (AFK-13589)", () => {
  it("records the unclean end it finds with the note its holder left, and removes the note", async () => {
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    const ended = `${pod}/1/fenced`;
    await writeServerReading(row(pod, ended));
    writeExitNote(pod, note({ holder: ended, cause: "unrenewed", reason: "the lease has not been renewed for 10 s" }));
    const found = await startIn(pod);
    expect(found?.unclean).toMatchObject({ holder: ended, exitNote: { cause: "unrenewed", reason: "the lease has not been renewed for 10 s", at: "2026-12-09T16:39:11.900Z" } });
    expect(existsSync(path.join(exitNotesDir(), `${pod}.json`))).toBe(false);
  });

  it("records an end whose note an older holder in the pod left as having none, and a crash's as having none", async () => {
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await writeServerReading(row(pod, `${pod}/2/crashed`));
    writeExitNote(pod, note({ holder: `${pod}/1/older` }));
    const found = await startIn(pod);
    expect(found?.unclean).toMatchObject({ holder: `${pod}/2/crashed`, exitNote: null });
    expect(existsSync(path.join(exitNotesDir(), `${pod}.json`))).toBe(false);
  });

  it("still records the end, with no note, where the note can't be read or removed", async () => {
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await writeServerReading(row(pod, `${pod}/1/fenced`));
    const stuck = path.join(exitNotesDir(), `${pod}.json`);
    mkdirSync(path.join(stuck, "inside"), { recursive: true });
    try {
      const found = await startIn(pod);
      expect(found?.unclean).toMatchObject({ holder: `${pod}/1/fenced`, exitNote: null });
    } finally {
      rmSync(stuck, { recursive: true, force: true });
    }
  });

  it("finds no end after a clean stop, and drops whatever note stands in the pod", async () => {
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await writeServerReading(row(pod, `${pod}/1/stopped`, { stoppedAt: "2026-12-09T16:39:00.000Z", stopCode: 0 }));
    writeExitNote(pod, note({ holder: `${pod}/1/stopped` }));
    expect(await startIn(pod)).toBeNull();
    expect(existsSync(path.join(exitNotesDir(), `${pod}.json`))).toBe(false);
  });
});
