import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintDesignToken } from "./design-links";
import { handleDesignRequest, type DesignOriginStore } from "./design-origin";
import { hashOf, type Manifest } from "./designs";

/**
 * A design's own files load in Safari's engine (AFK-971).
 *
 * Safari 26.5 matches a sandboxed frame's `'self'` against its opaque origin,
 * so a CSP of `'self'` alone refused every stylesheet, font and image a
 * board linked, and boards rendered unstyled. Playwright's WebKit is a trunk
 * build that matches `'self'` as Chromium does, so the browser test beside
 * this one could not see it. This one loads a board, framed as the design
 * page frames it, in a WKWebView, which is the system WebKit Safari runs
 * on: `design-origin.safari.swift`, compiled here. The board reports what
 * loaded by navigating its own frame to `report`, which the CSP leaves open.
 *
 * It needs a Mac with Swift (the Command Line Tools or Xcode), and is
 * skipped elsewhere, as in the lander's container.
 */

function findSwiftc(): string | null {
  if (process.platform !== "darwin") return null;
  // `xcode-select -p` names the developer directory without offering to
  // install one; `swiftc` or `xcrun` would open the installer where there is
  // none. Where there is one, `xcrun` finds its swiftc, in Xcode's toolchain
  // or the Command Line Tools', and runs it with the macOS SDK.
  const dev = spawnSync("xcode-select", ["-p"], { encoding: "utf8" });
  if (dev.status !== 0 || !existsSync(dev.stdout.trim())) return null;
  const found = spawnSync("xcrun", ["--find", "swiftc"], { encoding: "utf8" });
  return found.status === 0 && existsSync(found.stdout.trim()) ? found.stdout.trim() : null;
}

const SWIFTC = findSwiftc();

const designId = "3a0c1e2f-1111-4222-8333-444455556666";
const manifest: Manifest = { title: "T", boards: [{ file: "a.html", title: "A", frame: "desk", w: 400, h: 300 }], notes: [] };
// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const BOARD = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/fonts/geist.css">
<link rel="stylesheet" href="style.css">
</head><body>
<p class="styled" style="font-family:Geist">Aa</p>
<img id="img" src="assets/dot.png" alt="">
<script>
addEventListener('load', async () => {
  let faces = [];
  try { faces = await document.fonts.load('16px Geist'); } catch (e) {}
  const r = {
    style: getComputedStyle(document.querySelector('.styled')).color,
    geist: String(faces.length > 0 && faces.every((f) => f.status === 'loaded')),
    img: String(document.getElementById('img').naturalWidth),
  };
  location.href = 'report?' + new URLSearchParams(r);
});
</script>
</body></html>`;
const files: Record<string, { type: string; body: Buffer }> = {
  "a.html": { type: "text/html; charset=utf-8", body: Buffer.from(BOARD) },
  "style.css": { type: "text/css; charset=utf-8", body: Buffer.from(".styled{color:rgb(1, 2, 3)}") },
  "assets/dot.png": { type: "image/png", body: PNG },
};
const store: DesignOriginStore = {
  getDesignVersion: async () => ({ designId, version: 1, manifest, note: "", sessionId: null, createdAt: "", files: [] }),
  getDesignFile: async (_id, version, file) => {
    const f = version === 1 ? files[file] : undefined;
    return f ? { hash: hashOf(f.body), mediaType: f.type, size: f.body.length, bytes: f.body } : null;
  },
  getDesignShare: async () => null,
  hasDesignPdf: async () => false,
  getDesignPdf: async () => null,
  getArtefactShare: async () => null,
  getDocVersion: async () => null,
  artefactDiagramHashes: async () => [],
  getArtefactDiagram: async () => null,
};

describe.skipIf(!SWIFTC)("the design origin in Safari's engine", () => {
  const servers: Server[] = [];
  let dir = "";
  let tool = "";
  let page = "";
  let reported: (q: URLSearchParams) => void = () => {};

  const listen = (srv: Server) =>
    new Promise<number>((ok) => {
      servers.push(srv);
      srv.listen(0, "127.0.0.1", () => ok((srv.address() as { port: number }).port));
    });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-safari-"));
    tool = path.join(dir, "safari-load");
    const built = spawnSync("xcrun", ["swiftc", "-O", path.join(__dirname, "design-origin.safari.swift"), "-o", tool], { encoding: "utf8" });
    if (built.status !== 0) throw new Error(`swiftc failed: ${built.stderr}`);

    let framed = "";
    const boardPort = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${framed}" width="400" height="300"></iframe>`);
      }),
    );
    process.env.AFK_BOARD_ORIGIN = `http://127.0.0.1:${boardPort}`;
    const designPort = await listen(
      createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://x");
        if (url.pathname.endsWith("/report")) {
          reported(url.searchParams);
          res.writeHead(204).end();
          return;
        }
        void handleDesignRequest(req, res, store);
      }),
    );
    framed = `http://127.0.0.1:${designPort}/d/${mintDesignToken({ designId, version: 1, expires: Date.now() + 120_000 })}/a.html`;
    page = `http://127.0.0.1:${boardPort}/`;
  }, 120_000);

  afterAll(async () => {
    delete process.env.AFK_BOARD_ORIGIN;
    await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("loads a board's own stylesheet, afk's Geist and an assets/ image", async () => {
    const run = spawn(tool, [page, "20"], { stdio: "ignore" });
    const q = await new Promise<URLSearchParams | null>((ok) => {
      reported = ok;
      run.on("exit", () => ok(null));
    }).finally(() => run.kill());
    expect(q, "the board never reported: its script did not run in the frame").not.toBeNull();
    expect(Object.fromEntries(q!)).toEqual({ style: "rgb(1, 2, 3)", geist: "true", img: "1" });
  }, 60_000);
});
