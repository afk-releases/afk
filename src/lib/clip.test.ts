import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// `repo-path.ts` reads AFK_HOME at load, so it is set before anything imports it.
const home = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const p = require("node:path") as typeof import("node:path");
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), "afk-clip-home-"));
  process.env.AFK_HOME = dir;
  return dir;
});

const { createDeck, addSlide, getSlide, holdCurrentDeck, recordSlideClip } = await import("./store/bound/decks");
const { createProduct } = await import("./store/bound/products");
const { sweepClips } = await import("./clip-retention-sweep");
const { planCuts, remap, spans, composeClip, fitLabel, stretches, cutFilter, markerSpans, markerFilters } = await import("./clip-compose");
const { fitLabel: fitLabelWith, firstFrameAt, placeFirstFrame, tapTimings } = await import("./clip-core");
const { parseRange } = await import("./http-range");
const { clipFileName, clipPath, CLIPS_ROOT, deckClipsDir } = await import("./repo-path");

/**
 * A journey slide's clip (AFK-518): composed, served and swept. Since
 * AFK-1853 a deck records none, so a clip here is a past deck's.
 * The store's half is in `store/decks.test.ts`.
 */

describe("planCuts / remap", () => {
  it("cuts a still and silent stretch to a second, keeping half a second each side", () => {
    expect(planCuts([[10, 20]], [[9, 21]], [0])).toEqual([[10.5, 19.5]]);
  });

  it("cuts nothing that is still but not silent", () => {
    expect(planCuts([[10, 20]], [], [0])).toEqual([]);
  });

  it("never cuts a step's lead-in, from 0.2 s before its mark to 2 s after", () => {
    expect(planCuts([[10, 20]], [[10, 20]], [14])).toEqual([[10.5, 13.8], [16, 19.5]]);
  });

  it("never cuts a hold, though the still stretch it ends is cut (AFK-3686)", () => {
    // A session starting, still from 10 s to 20 s, then the step's 2 s hold to 22 s, then the next step at 22.5 s.
    expect(planCuts([[10, 22.4]], [[10, 22.4]], [22.5], [[20, 22]])).toEqual([[10.5, 20]]);
  });

  it("still cuts a long wait that holds nothing", () => {
    expect(planCuts([[10, 20]], [[10, 20]], [0], [[30, 32]])).toEqual([[10.5, 19.5]]);
  });

  it("remaps a time through the cuts before it", () => {
    const cuts: [number, number][] = [[2, 5], [10, 12]];
    expect(remap(1, cuts)).toBe(1);
    expect(remap(8, cuts)).toBe(5);
    expect(remap(15, cuts)).toBe(10);
  });

  it("reads the detectors' spans, one left open running to the end", () => {
    const log = "freeze_start: 1.2\nfreeze_end: 4.5\nfreeze_start: 9";
    expect(spans(log, "freeze_start", "freeze_end", 12)).toEqual([[1.2, 4.5], [9, 12]]);
  });
});

describe("cutFilter", () => {
  it("drops every cut through a chain of selects of at most 50 each (AFK-1249)", () => {
    const cuts = Array.from({ length: 120 }, (_, i) => [i, i + 0.5] as [number, number]);
    const chain = cutFilter("aselect", cuts).split(",aselect=");
    expect(chain).toHaveLength(3);
    expect(chain.map((f) => f.match(/between\(/g)?.length)).toEqual([50, 50, 20]);
    expect(chain[2]).toMatch(/between\(t,119,119\.5\)\)'$/);
  });

  it("keeps everything where nothing is cut", () => {
    expect(cutFilter("select", [])).toBe("select='not(0)'");
  });
});

describe("stretches", () => {
  const T0 = 1_000_000;
  it("is one stretch for a fixed rotate or no turns", () => {
    expect(stretches({ rotate: "left", turns: [{ at: T0 + 2000, rotate: "none" }] }, T0, 10)).toEqual([
      { start: 0, end: 10, rotate: "left" },
    ]);
    expect(stretches({}, T0, 10)).toEqual([{ start: 0, end: 10, rotate: "none" }]);
  });

  it("opens on the last turn before the window and splits at each turn after, on a frame", () => {
    const turns = [
      { at: T0 - 60_000, rotate: "none" as const },
      { at: T0 + 4013, rotate: "left" as const },
      { at: T0 + 8000, rotate: "none" as const },
    ];
    expect(stretches({ turns }, T0, 10)).toEqual([
      { start: 0, end: 4, rotate: "none" },
      { start: 4, end: 8, rotate: "left" },
      { start: 8, end: 10, rotate: "none" },
    ]);
  });

  it("merges a turn to the same picture, keeps the later of two in one frame, and ignores turns past the window", () => {
    const turns = [
      { at: T0 - 5, rotate: "left" as const },
      { at: T0 + 2000, rotate: "left" as const },
      { at: T0 + 5000, rotate: "right" as const },
      { at: T0 + 5010, rotate: "none" as const },
      { at: T0 + 12_000, rotate: "flip" as const },
    ];
    expect(stretches({ turns }, T0, 10)).toEqual([
      { start: 0, end: 5, rotate: "left" },
      { start: 5, end: 10, rotate: "none" },
    ]);
  });
});

describe("the tap marker (AFK-1864)", () => {
  const T0 = 1_800_000_000_000;
  it("glides to a tap from the last while it still shows, appears where it had faded, and goes idle after its rest", () => {
    const spans = markerSpans(
      [
        { at: T0 + 1000, x: 10, y: 20 },
        { at: T0 + 2000, x: 50, y: 60 },
        { at: T0 + 9000, x: 5, y: 5 },
      ],
      T0,
      30,
    );
    expect(spans).toEqual([
      { start: 0.55, end: 1.55, from: [10, 20], to: [10, 20], tap: 1 },
      { start: 1.55, end: 4.5, from: [10, 20], to: [50, 60], tap: 2 },
      { start: 8.55, end: 11.5, from: [5, 5], to: [5, 5], tap: 9 },
    ]);
  });

  it("drops taps outside the clip's window", () => {
    expect(markerSpans([{ at: T0 - 5000, x: 1, y: 1 }, { at: T0 + 60_000, x: 1, y: 1 }], T0, 30)).toEqual([]);
  });

  it("draws a long drive's taps in overlays of at most 20, each expression within what ffmpeg parses (AFK-1249)", () => {
    const spans = markerSpans(Array.from({ length: 45 }, (_, i) => ({ at: T0 + i * 1000, x: i, y: i })), T0, 60);
    const chains = markerFilters(spans, { ox: 100, oy: 200, scale: 2, size: 52, marker: "mk0", pulse: "pk0", in: "t0", out: "v", tag: "s0" });
    expect(chains[0]).toBe("[mk0]split=3[s0m0][s0m1][s0m2]");
    expect(chains.filter((c) => c.includes("overlay="))).toHaveLength(6);
    expect(chains.at(-1)).toMatch(/\[v\]$/);
    for (const c of chains) expect((c.match(/between/g) ?? []).length).toBeLessThanOrEqual(60);
  });
});

describe("fitLabel", () => {
  it("keeps 22 px where the label fits its surface", async () => {
    expect(await fitLabel("Till · iPhone 16", 700)).toEqual({ text: "Till · iPhone 16", font: 22 });
  });

  /**
   * Measured by a stub, half a font size a character: the search renders up
   * to fifteen labels, which through `sharp` ran past the 5 s timeout in a
   * loaded suite (AFK-590). The test above keeps `sharp`'s own measure.
   */
  const stub = {
    async inkWidth(svg: string) {
      const font = Number(/font-size="(\d+)"/.exec(svg)![1]);
      const text = /<text[^>]*>(.*)<\/text>/.exec(svg)![1];
      return [...text].length * font * 0.5;
    },
    async png() {},
  };

  it("shrinks over a narrower surface, then ellipsises at 14 px", async () => {
    expect(await fitLabelWith("Kitchen screen · browser", 220, stub)).toEqual({ text: "Kitchen screen · browser", font: 18 });
    expect(await fitLabelWith("Kitchen screen · browser on the pass", 120, stub)).toEqual({ text: "Kitchen screen ·…", font: 14 });
  });
});

describe("parseRange", () => {
  it("reads what Safari sends: a probe, then the rest", () => {
    expect(parseRange("bytes=0-1", 1000)).toEqual([0, 1]);
    expect(parseRange("bytes=0-999", 1000)).toEqual([0, 999]);
  });

  it("reads an open end and a suffix, clamped to the file", () => {
    expect(parseRange("bytes=500-", 1000)).toEqual([500, 999]);
    expect(parseRange("bytes=-100", 1000)).toEqual([900, 999]);
    expect(parseRange("bytes=0-5000", 1000)).toEqual([0, 999]);
  });

  it("answers no header, or one it does not read, with the whole file", () => {
    expect(parseRange(null, 1000)).toBeNull();
    expect(parseRange("bytes=0-1,5-6", 1000)).toBeNull();
  });

  it("refuses a range past the end", () => {
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=5-2", 1000)).toBe("unsatisfiable");
  });
});

async function journeyDeck() {
  const product = await createProduct(`clips ${Math.random()}`);
  const deck = await createDeck(product.id);
  const slide = await addSlide(deck.id, { kind: "journey", title: "Kitchen", line: "l", steps: ["Send", "Start"] });
  return { product, deck, slide };
}

/** A clip a past deck's rehearsal attached: its file in place, and recorded on its slide. */
async function pastClip(deckId: string, slideId: string): Promise<void> {
  mkdirSync(deckClipsDir(deckId), { recursive: true });
  writeFileSync(clipPath(deckId, clipFileName(slideId)), "mp4");
  await recordSlideClip(deckId, slideId, { file: clipFileName(slideId), durationMs: 7000, marks: [{ step: 1, offsetMs: 500 }, { step: 2, offsetMs: 5500 }] });
}

describe("sweepClips", () => {
  it("deletes a held deck's clips once its 30 days are up, and stamps each slide", async () => {
    const { product, deck, slide } = await journeyDeck();
    await pastClip(deck.id, slide.id);
    await holdCurrentDeck(product.id);
    const file = clipPath(deck.id, `${slide.id}.mp4`);
    expect(await sweepClips(new Date(Date.now() + 29 * 86_400_000))).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(await sweepClips(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.join(CLIPS_ROOT, deck.id))).toBe(false);
    expect((await getSlide(slide.id))!.clip).toMatchObject({ durationMs: 7000 });
    expect((await getSlide(slide.id))!.clip!.deletedAt).not.toBeNull();
    expect(home).toBe(process.env.AFK_HOME);
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("composeClip, with the machine's ffmpeg", () => {
  it.skipIf(!hasFfmpeg())(
    "lays two surfaces out on a 1920×1080 frame, rotates one, cuts a still and silent stretch and remaps the marks",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-real-"));
      const zero = 1_800_000_000_000;
      // A 3 s moving landscape surface, then 9 s still; and a portrait one, held still throughout.
      const web = path.join(dir, "web.webm");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x200:r=25:d=3", "-f", "lavfi",
        "-i", "color=c=gray:s=320x200:r=25:d=9", "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", web], { cwd: tmpdir() });
      const sim = path.join(dir, "sim.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=200x400:r=25:d=12", "-c:v", "libx264", sim], { cwd: tmpdir() });
      const out = path.join(dir, "clip.mp4");
      const result = await composeClip({
        video: [
          { path: sim, label: "Till · iPhone 16", zero, rotate: "left", scale: 2 },
          { path: web, label: "Kitchen screen · browser", zero, scale: 2 },
        ],
        audio: [],
        marks: [{ step: 1, at: zero + 1000 }, { step: 2, at: zero + 10_000 }],
        out,
      });
      // Window: 0.5 s .. 14 s (13.5 s); still from 3 s; guarded 0.8–3 s and 9.8–12 s.
      expect(result.cuts.length).toBeGreaterThan(0);
      expect(result.durationMs).toBeLessThan(13_000);
      expect(result.marks[0]).toEqual({ step: 1, offsetMs: 500 });
      expect(result.marks[1].offsetMs).toBeLessThan(9500);
      expect(result.size).toEqual([1920, 1080]);
      const head = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", out], { cwd: tmpdir() }).toString();
      expect(head).toContain("1920,1080");
      expect(head).toContain("h264");
      expect(head).toContain("aac");
    },
    60_000,
  );

  it.skipIf(!hasFfmpeg())(
    "draws the marker at a simulator's taps, gliding between them, and leaves the screen clean once idle (AFK-1864)",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-taps-"));
      const zero = 1_800_000_000_000;
      const sim = path.join(dir, "sim.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=200x400:r=25:d=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", sim], { cwd: tmpdir() });
      const out = path.join(dir, "clip.mp4");
      const result = await composeClip({
        video: [{ path: sim, label: "Till · iPhone 17", zero, scale: 2, taps: [{ at: zero + 1000, x: 50, y: 100 }, { at: zero + 2000, x: 25, y: 50 }] }],
        audio: [],
        marks: [{ step: 1, at: zero + 1000 }, { step: 2, at: zero + 8000 }],
        out,
      });
      // 100×200 pt at 2×: 200×400 px, centred, its label above: at (860, 360). A tap at (50, 100) pt is (960, 560).
      const pixel = (t: number, x: number, y: number) => {
        const [r, g, b] = execFileSync("ffmpeg", ["-v", "error", "-ss", t.toFixed(3), "-i", out, "-frames:v", "1",
          "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { cwd: tmpdir() });
        return b > 180 && r < 80 && g < 80 ? "blue" : r > 180 ? "marker" : `${r},${g},${b}`;
      };
      const at = (s: number) => remap(s, result.cuts);
      // The window opens 0.5 s before step 1, so the first tap lands at 0.5 s: its ring 16 px out from the point.
      expect(pixel(at(0.6), 960 + 16, 560)).toBe("marker");
      expect(pixel(at(0.6), 960 + 60, 560)).toBe("blue");
      // The second tap, at (25, 50) pt, (910, 460), reached by its glide.
      expect(pixel(at(1.6), 910 + 16, 460)).toBe("marker");
      expect(pixel(at(1.6), 960 + 16, 560)).toBe("blue");
      // Idle 2.5 s after its last tap, the marker is gone.
      expect(pixel(at(5.5), 910 + 16, 460)).toBe("blue");
    },
    60_000,
  );

  it.skipIf(!hasFfmpeg())(
    "keeps a step's hold through the cuts, still cuts a long wait, and runs past the last hold (AFK-3686)",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-holds-"));
      const zero = 1_800_000_000_000;
      // 1 s moving, 10 s still (a session starting), 1 s moving, then still to 20 s.
      const web = path.join(dir, "web.webm");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x200:r=25:d=1", "-f", "lavfi", "-i", "color=c=gray:s=320x200:r=25:d=10",
        "-f", "lavfi", "-i", "testsrc2=s=320x200:r=25:d=1", "-f", "lavfi", "-i", "color=c=gray:s=320x200:r=25:d=8",
        "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1[v]", "-map", "[v]", web], { cwd: tmpdir() });
      const result = await composeClip({
        video: [{ path: web, label: "Desk", zero, scale: 2 }],
        audio: [],
        // Step 2 starts as the page moves again; its 3 s hold from 12 s outlasts the 4 s tail after its mark at 11 s.
        marks: [{ step: 1, at: zero + 500 }, { step: 2, at: zero + 11_000 }],
        holds: [{ at: zero + 8_000, ms: 3_000 }, { at: zero + 12_000, ms: 3_000 }],
        out: path.join(dir, "clip.mp4"),
      });
      // The window runs 0–16 s: the last hold ends at 15 s, a second kept after it.
      const off = (ms: number) => ms / 1000;
      // The wait's first stretch, 2.5–8 s, is cut; the hold before step 2, 8–11 s, is not.
      expect(result.cuts.some(([s, e]) => s < off(7_000) && e >= off(7_500))).toBe(true);
      for (const [s, e] of result.cuts) {
        expect(e <= off(8_000) || s >= off(11_000)).toBe(true);
        expect(e <= off(12_000) || s >= off(15_000)).toBe(true);
      }
      // Step 2's own stretch, from its mark to its hold's end, is in the clip whole, with half a second after.
      expect(result.durationMs - result.marks[1].offsetMs).toBeGreaterThanOrEqual(4_400);
    },
    60_000,
  );

  it.skipIf(!hasFfmpeg())(
    "drops more cuts than one select takes — a long drive's (AFK-1249)",
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-cuts-"));
      const src = path.join(dir, "src.mkv");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x48:r=25:d=300", "-c:v", "libx264",
        "-preset", "ultrafast", src], { cwd: tmpdir() });
      // 250 cuts of 0.6 s, one a second: over twice what ffmpeg parses in one expression.
      const cuts = Array.from({ length: 250 }, (_, i) => [i + 0.2, i + 0.8] as [number, number]);
      const out = path.join(dir, "cut.mkv");
      execFileSync("ffmpeg", ["-v", "error", "-i", src, "-vf", `${cutFilter("select", cuts)},setpts=N/25/TB`, out], { cwd: tmpdir() });
      const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { cwd: tmpdir() }));
      // Each cut drops 15 or 16 frames of 25, as its ends round onto frames.
      expect(duration).toBeGreaterThanOrEqual(300 - 250 * 0.64);
      expect(duration).toBeLessThanOrEqual(300 - 250 * 0.6);
    },
    60_000,
  );

  it.skipIf(!hasFfmpeg())(
    "plays a simulator that turns mid-recording upright in every stretch, each centred in one box (AFK-677)",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-turn-"));
      const zero = 1_800_000_000_000;
      // Portrait-framed, as simctl writes it: red over blue, 12 s.
      const sim = path.join(dir, "sim.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=200x200:r=25:d=12", "-f", "lavfi",
        "-i", "color=c=blue:s=200x200:r=25:d=12", "-filter_complex", "[0:v][1:v]vstack[v]", "-map", "[v]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", sim], { cwd: tmpdir() });
      const out = path.join(dir, "clip.mp4");
      const result = await composeClip({
        video: [{
          path: sim, label: "Till · iPhone 16", zero, scale: 2,
          turns: [{ at: zero - 30_000, rotate: "none" }, { at: zero + 6000, rotate: "left" }],
        }],
        audio: [],
        marks: [{ step: 1, at: zero + 1000 }, { step: 2, at: zero + 7000 }],
        out,
      });
      // One surface, 100×200 pt upright and 200×100 pt turned: a 200×200 pt box at 2×, 400×400 px, centred.
      const box = { x: 760, y: 360 };
      const pixel = (t: number, x: number, y: number) => {
        const [r, g, b] = execFileSync("ffmpeg", ["-v", "error", "-ss", t.toFixed(3), "-i", out, "-frames:v", "1",
          "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { cwd: tmpdir() });
        return r > 180 && g < 80 && b < 80 ? "red" : b > 180 && r < 80 && g < 80 ? "blue" : r < 60 && g < 60 && b < 60 ? "ground" : `${r},${g},${b}`;
      };
      // Upright, 1 s in (the window opens 0.5 s before step 1): red above blue, ground at the box's sides.
      const before = remap(1.0, result.cuts);
      expect(pixel(before, box.x + 200, box.y + 50)).toBe("red");
      expect(pixel(before, box.x + 200, box.y + 350)).toBe("blue");
      expect(pixel(before, box.x + 20, box.y + 200)).toBe("ground");
      // Turned left from 6 s: the device's top, red, is on the left; ground above and below.
      const after = remap(7.0, result.cuts);
      expect(pixel(after, box.x + 50, box.y + 200)).toBe("red");
      expect(pixel(after, box.x + 350, box.y + 200)).toBe("blue");
      expect(pixel(after, box.x + 200, box.y + 20)).toBe("ground");
    },
    60_000,
  );

  it.skipIf(!hasFfmpeg())(
    "places a simulator by its file's own end where simtaps says when it stopped, so a late start line can't put the picture ahead of its taps (AFK-3885)",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-anchor-"));
      const zero = 1_800_000_000_000;
      // 20 s recorded from `zero`: blue until a tap at 8 s turns it red.
      const sim = path.join(dir, "sim.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=200x400:r=25:d=8", "-f", "lavfi",
        "-i", "color=c=red:s=200x400:r=25:d=12", "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", sim], { cwd: tmpdir() });
      const out = path.join(dir, "clip.mp4");
      // simctl said it started 3 s late, as a VM's did; it was stopped at the file's end.
      const result = await composeClip({
        video: [{ path: sim, label: "Trip · iPhone 17", zero: zero + 3000, stopped: zero + 20_000, scale: 2, taps: [{ at: zero + 8000, x: 50, y: 100 }] }],
        audio: [],
        marks: [{ step: 1, at: zero + 500 }, { step: 2, at: zero + 16_000 }],
        out,
      });
      // Both still stretches are cut, the blue one before the tap among them.
      expect(result.cuts.some(([s, e]) => s < 7 && e > 3)).toBe(true);
      const pixel = (t: number, x: number, y: number) => {
        const [r, g, b] = execFileSync("ffmpeg", ["-v", "error", "-ss", t.toFixed(3), "-i", out, "-frames:v", "1",
          "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { cwd: tmpdir() });
        return b > 180 && r < 80 && g < 80 ? "blue" : r > 180 && g < 80 && b < 80 ? "red" : `${r},${g},${b}`;
      };
      // The tap, through the cuts: blue just before it and red just after, away from the marker.
      const tap = remap(8, result.cuts);
      expect(pixel(tap - 0.12, 900, 400)).toBe("blue");
      expect(pixel(tap + 0.12, 900, 400)).toBe("red");
      // The marker reaches the tap's point (960, 560) as the picture changes there: its ring 16 px out.
      expect(pixel(tap - 0.12, 960 + 16, 560)).not.toBe("blue");
      expect(pixel(tap - 0.12, 960 + 60, 560)).toBe("blue");
    },
    60_000,
  );

  it.skipIf(!hasFfmpeg())(
    "reads a source's first frame from its file, and keeps the start line where the file's end is far from it (AFK-3885)",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-clip-first-"));
      const zero = 1_800_000_000_000;
      const sim = path.join(dir, "sim.mp4");
      // 10 s whose first frame is at 2 s into its own timeline.
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=25:d=10", "-c:v", "libx264", "-output_ts_offset", "2", sim], { cwd: tmpdir() });
      const start = Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time", "-of", "csv=p=0", sim], { cwd: tmpdir() }));
      const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", sim], { cwd: tmpdir() }));
      expect(start).toBeGreaterThan(1.9);
      expect(await firstFrameAt({ path: sim, zero })).toBe(zero);
      const stopped = zero + 15_000;
      expect(await firstFrameAt({ path: sim, zero, stopped })).toBeCloseTo(stopped - duration * 1000 + start * 1000, 0);
      expect(await firstFrameAt({ path: sim, zero: zero - 60_000, stopped })).toBeCloseTo(zero - 60_000 + start * 1000, 0);
      // Which anchor placed it (AFK-12848).
      expect((await placeFirstFrame({ path: sim, zero })).anchor).toBe("zero");
      expect((await placeFirstFrame({ path: sim, zero, stopped })).anchor).toBe("stopped");
      expect((await placeFirstFrame({ path: sim, zero: zero - 60_000, stopped })).anchor).toBe("zero");
    },
    60_000,
  );

  it("reads each tap's gap to the first change after it, null where it comes at the next tap's press or never (AFK-12848)", () => {
    const tap = (at: number) => ({ at, x: 1, y: 1 });
    expect(tapTimings([tap(1000.4), tap(1100), tap(2000), tap(3000)], [2080, 1300, 1990, 2010.6])).toEqual([
      { down: 1000, changed: null, gapMs: null },
      { down: 1100, changed: 1300, gapMs: 200 },
      { down: 2000, changed: 2011, gapMs: 11 },
      { down: 3000, changed: null, gapMs: null },
    ]);
    expect(tapTimings([], [1000])).toEqual([]);
  });

  it("says ffprobe isn't on PATH where it can't be started, rather than an empty reason (AFK-5273)", async () => {
    const was = process.env.PATH;
    process.env.PATH = mkdtempSync(path.join(tmpdir(), "afk-clip-nopath-"));
    try {
      await expect(firstFrameAt({ path: "/afk-record/w0-p1-1.webm", zero: 0, stopped: 1 })).rejects.toThrow("ffprobe is not on this machine's PATH");
    } finally {
      process.env.PATH = was;
    }
  });
});
