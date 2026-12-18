import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleDesignRequest, type DesignOriginStore } from "./design-origin";
import { renderVersion } from "./design-render";
import { renderStills, stillsBrowsers } from "./design-stills";
import { hashOf, type DesignVersion } from "./designs";
import { closeScreen, registerScreen } from "./screens";

/**
 * Stills rendered for real (AFK-846): each board alone, through the design
 * origin, in a sandboxed frame at its manifest size, 2×, in a headless
 * browser afk launches. Runs where a browser is installed (this Mac's
 * Playwright cache, Google Chrome, or `AFK_STILLS_BROWSER`) and is skipped
 * where none is, as in the lander's container.
 */

const designId = "3a0c1e2f-1111-4222-8333-444455556666";
const board = "http://127.0.0.1:2350";
const version: DesignVersion = {
  designId,
  version: 1,
  note: "",
  sessionId: null,
  createdAt: "",
  files: [],
  manifest: {
    title: "T",
    boards: [
      { file: "a.html", title: "Fits", frame: "desk", w: 400, h: 300 },
      { file: "screens/b.html", title: "Too tall", frame: "phone", w: 200, h: 300 },
    ],
    notes: [],
  },
};
const files: Record<string, { type: string; body: string }> = {
  "a.html": {
    type: "text/html; charset=utf-8",
    body: `<link rel="stylesheet" href="design.css"><body><div class="box"></div><script>document.body.dataset.ran="1";document.querySelector('.box').style.background='rgb(0, 128, 0)'</script></body>`,
  },
  "design.css": { type: "text/css; charset=utf-8", body: "html,body{margin:0;height:300px}.box{height:300px;background:red}" },
  "screens/b.html": { type: "text/html; charset=utf-8", body: `<body style="margin:0"><div style="height:520px;background:#00f"></div></body>` },
};
// AFK-975: a dark full-bleed board, its colour on the root, as a Mocha board has it.
const dark: DesignVersion = {
  ...version,
  version: 2,
  manifest: { title: "Dark", boards: [{ file: "dark.html", title: "Dark", frame: "desk", w: 400, h: 300 }], notes: [] },
};
const darkFiles: Record<string, { type: string; body: string }> = {
  "dark.html": {
    type: "text/html; charset=utf-8",
    body: `<html style="background:rgb(30, 30, 46);color:rgb(205, 214, 244)"><body style="margin:0"><p>Dark</p></body></html>`,
  },
};
// AFK-2820: a board the manifest names whose file the origin hasn't got.
const lost: DesignVersion = {
  ...version,
  version: 3,
  manifest: { title: "Lost", boards: [{ file: "lost.html", title: "Lost", frame: "desk", w: 400, h: 300 }], notes: [] },
};
const store: DesignOriginStore = {
  getDesignVersion: async (_id, v) => (v === 3 ? lost : v === 2 ? dark : version),
  getDesignFile: async (_id, v, file) => {
    const f = v === 3 ? undefined : (v === 2 ? darkFiles : files)[file];
    return f ? { hash: hashOf(Buffer.from(f.body)), mediaType: f.type, size: Buffer.byteLength(f.body), bytes: Buffer.from(f.body) } : null;
  },
  getDesignShare: async () => null,
  hasDesignPdf: async () => false,
  getDesignPdf: async () => null,
  getArtefactShare: async () => null,
  getDocVersion: async () => null,
  artefactDiagramHashes: async () => [],
  getArtefactDiagram: async () => null,
};

const browsers = stillsBrowsers();
let server: Server;
let origin = "";

beforeAll(async () => {
  process.env.AFK_BOARD_ORIGIN = board;
  if (browsers.length === 0) return;
  server = createServer((req, res) => void handleDesignRequest(req, res, store));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  delete process.env.AFK_BOARD_ORIGIN;
  if (server) await new Promise((ok) => server.close(ok));
});

/** Every colour a PDF's content streams fill with, as `r g b` in 0–255. */
function fills(pdf: Buffer): string[] {
  const out = new Set<string>();
  const text = pdf.toString("latin1");
  for (const m of text.matchAll(/\/FlateDecode[^]*?stream\r?\n/g)) {
    const start = m.index! + m[0].length;
    const end = text.indexOf("endstream", start);
    let body: string;
    try {
      body = inflateSync(pdf.subarray(start, end)).toString("latin1");
    } catch {
      continue;
    }
    for (const c of body.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) rg\b/g)) {
      out.add([c[1], c[2], c[3]].map((n) => Math.round(Number(n) * 255)).join(" "));
    }
  }
  return [...out];
}

/** A full Chrome, as a session's browser is: Chrome for Testing from Playwright's cache. */
function chromeForTesting(home = os.homedir()): string | null {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim() || path.join(home, "Library/Caches/ms-playwright");
  for (const arch of ["chrome-mac-arm64", "chrome-mac-x64"]) {
    const exe = path.join(cache, "chromium-1243", arch, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (existsSync(exe)) return exe;
  }
  return null;
}
const fullChrome = chromeForTesting();

describe.skipIf(browsers.length === 0)("design stills in a browser", () => {
  it("draws every board alone at 2×, runs its script, and reports the one taller than its h", async () => {
    const out = await renderStills(version, null, { design: origin });
    expect(out.missing).toEqual([]);
    expect(out.via).toBe("launched");
    expect(out.stills.map((s) => s.board)).toEqual(["a.html", "screens/b.html"]);
    const a = sharp(out.stills[0].bytes);
    expect(await a.metadata()).toMatchObject({ width: 800, height: 600 });
    // The board's own script ran in its sandbox and painted the box green.
    const { data } = await a.clone().raw().toBuffer({ resolveWithObject: true });
    expect([data[0], data[1], data[2]]).toEqual([0, 128, 0]);
    expect(await sharp(out.stills[1].bytes).metadata()).toMatchObject({ width: 400, height: 600 });
    expect(out.heights).toEqual([expect.stringMatching(/^screens\/b\.html: renders 520px tall/)]);
  }, 60_000);

  // AFK-2820: a design origin that can't read the token (another afk's, or
  // one whose key changed) answers the still page with a plain-text 404,
  // which a browser draws as readily as a board. That is no still.
  it("draws no still, and no PDF, from a still page the origin refused", async () => {
    const out = await renderVersion(version, { origin, token: `${designId}.1.not-afks`, want: { stills: true, pdf: true } });
    expect(out.stills).toEqual([]);
    expect(out.missing).toEqual([
      expect.stringMatching(/^a\.html: the still page answered 404 with text\/plain \("this link has expired or is not afk's"\), not a board/),
      expect.stringMatching(/^screens\/b\.html: the still page answered 404/),
    ]);
    expect(out.pdf).toBeNull();
    expect(out.noPdf).toMatch(/^the print page answered 404/);
  }, 60_000);

  it("draws no still of a board whose own file the origin refused", async () => {
    const out = await renderStills(lost, null, { design: origin });
    expect(out.stills).toEqual([]);
    expect(out.missing).toEqual([expect.stringMatching(/^lost\.html: the board answered (404 )?with text\/plain \("not found"\), not a board/)]);
  }, 60_000);

  // AFK-973: the same boards printed as one PDF, each a page at its own size
  // (CSS px at 96 dpi, so 0.75 pt a px, to Chromium's rounding of under a
  // px), titled with the design's title and bookmarked with the boards'.
  it("prints every board as a page of its own size, with the design's title and the boards' as bookmarks", async () => {
    const out = await renderStills(version, null, { design: origin }, { stills: false, pdf: true });
    expect(out.noPdf).toBeNull();
    expect(out.stills).toEqual([]);
    const pdf = out.pdf!.toString("latin1");
    expect(pdf.startsWith("%PDF-")).toBe(true);
    const boxes = [...pdf.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(boxes).toHaveLength(version.manifest.boards.length);
    for (const [i, b] of version.manifest.boards.entries()) {
      expect(Math.abs(boxes[i][0] - b.w * 0.75)).toBeLessThan(1);
      expect(Math.abs(boxes[i][1] - b.h * 0.75)).toBeLessThan(1);
    }
    expect(pdf).toContain(`/Title (${version.manifest.title})`);
    expect(pdf).toContain("/Type /Outlines");
    for (const b of version.manifest.boards) expect(pdf).toContain(`/Title (${b.title})`);
  }, 60_000);

  // AFK-975: a full Chrome prints a sandboxed frame with no backgrounds unless
  // its isolation is off, so a launched full Chrome must still print the
  // board's dark root.
  it.skipIf(!fullChrome)("prints a dark board's background in a full Chrome afk launches", async () => {
    const was = process.env.AFK_STILLS_BROWSER;
    process.env.AFK_STILLS_BROWSER = fullChrome!;
    try {
      const out = await renderStills(dark, null, { design: origin }, { stills: false, pdf: true });
      expect(out.noPdf).toBeNull();
      expect(fills(out.pdf!)).toContain("30 30 46");
    } finally {
      if (was === undefined) delete process.env.AFK_STILLS_BROWSER;
      else process.env.AFK_STILLS_BROWSER = was;
    }
  }, 60_000);

  // AFK-975: where the session has a browser of its own (a full Chrome), the
  // stills are drawn in it, and the PDF is printed in one afk launches.
  it.skipIf(!fullChrome)("draws the stills in the session's own browser and prints the PDF in a launched one", async () => {
    const profile = mkdtempSync(path.join(os.tmpdir(), "afk-session-browser-"));
    const child = spawn(fullChrome!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const sessionId = "afk-975-session";
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let buf = "";
        child.stderr!.on("data", (d) => {
          buf += String(d);
          const m = buf.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
          if (m) resolve(Number(m[1]));
        });
        child.once("exit", (code) => reject(new Error(`exited ${code}`)));
      });
      registerScreen(sessionId, port);
      const out = await renderStills(dark, sessionId, { design: origin }, { stills: true, pdf: true });
      expect(out.via).toBe("session");
      expect(out.missing).toEqual([]);
      const { data } = await sharp(out.stills[0].bytes).raw().toBuffer({ resolveWithObject: true });
      expect([data[0], data[1], data[2]]).toEqual([30, 30, 46]);
      expect(out.noPdf).toBeNull();
      expect(fills(out.pdf!)).toContain("30 30 46");
    } finally {
      closeScreen(sessionId);
      const gone = new Promise((ok) => child.once("exit", ok));
      child.kill("SIGKILL");
      await gone;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 90_000);
});
