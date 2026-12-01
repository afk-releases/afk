import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * A ref's icon sits on the middle of its ref's capitals, as painted, in
 * Safari's engine and in Chromium at pixel ratios 1, 2 and 3 (AFK-2534).
 *
 * A browser rounds the text's baseline and the icon's box when it paints,
 * and with `1.1em` and `-0.2em` they rounded apart: on a line at the wrong
 * fraction of a pixel the ref was drawn 1px lower than its icon. Layout's
 * rects never show it, so this reads the pixels. Each case is drawn on 40
 * lines, each a fortieth of a pixel lower than the last, with
 * `.ref-icon-inline` as `globals.css` has it and Geist Mono: the icon's box
 * painted #f0f, the ref's letters #fff on black. `ref-icon.render.swift`
 * draws the page in a WKWebView, the system WebKit Safari runs on, and reads
 * the painted top and bottom of each, weighting an edge row by its coverage;
 * Chromium is playwright-core's, where it is on the machine.
 *
 * It needs a Mac with Swift, and is skipped elsewhere, as in the lander's
 * container; Chromium's half also needs playwright-core and its browser
 * (`AFK_PLAYWRIGHT_CORE` picks a core, as `design-origin.browser.test.ts`).
 */

function findSwiftc(): boolean {
  if (process.platform !== "darwin") return false;
  // As design-origin.safari.test.ts: never offer to install the tools.
  const dev = spawnSync("xcode-select", ["-p"], { encoding: "utf8" });
  if (dev.status !== 0 || !existsSync(dev.stdout.trim())) return false;
  const found = spawnSync("xcrun", ["--find", "swiftc"], { encoding: "utf8" });
  return found.status === 0 && existsSync(found.stdout.trim());
}

function findCore(): string | null {
  if (process.env.AFK_PLAYWRIGHT_CORE) return process.env.AFK_PLAYWRIGHT_CORE;
  const npx = path.join(homedir(), ".npm", "_npx");
  if (!existsSync(npx)) return null;
  for (const d of readdirSync(npx)) {
    const f = path.join(npx, d, "node_modules", "playwright-core", "index.mjs");
    if (existsSync(f)) return f;
  }
  return null;
}

function findChromium(): string | null {
  const cache = path.join(homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()) {
    const f = path.join(cache, d, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
    if (existsSync(f)) return f;
  }
  return null;
}

const SWIFT = findSwiftc();
const CORE = findCore();
const CHROMIUM = findChromium();

const root = path.join(__dirname, "..", "..");
/** The rule as globals.css has it, so the page draws what the app draws. */
function iconRule(): string {
  const css = readFileSync(path.join(root, "src", "app", "globals.css"), "utf8");
  const rule = css.match(/\.ref-pill \.ref-icon,\s*\.ref-icon-inline \{[^}]*\}/);
  if (!rule) throw new Error("globals.css has no `.ref-pill .ref-icon, .ref-icon-inline` rule");
  return rule[0];
}

/** Each place a ref's icon rides its text: its size, the text's and its line's. */
const CASES = [
  { name: "the prose pill at 17px", font: "14.62px", line: "26.35px", size: "" },
  { name: "the prose pill at 14px", font: "12.04px", line: "22.1px", size: "" },
  { name: "a chip at 11px", font: "11px", line: "16px", size: "14px" },
  { name: "a chip at the phone's 13px", font: "13px", line: "16px", size: "14px" },
  { name: "NeedsMark's 12px icon at 11px", font: "11px", line: "1.5", size: "12px" },
  { name: "NeedsMark's 12px icon at 13px", font: "13px", line: "1.5", size: "12px" },
  { name: "a ref in a run of text", font: "11px", line: "1.5", size: "1.15em" },
];
const LINES = 40;
const DPRS = [1, 2, 3];

function page(): string {
  const rows = CASES.flatMap((c, i) =>
    Array.from({ length: LINES }, (_, k) => {
      const size = c.size ? `--ref-icon-size:${c.size}` : "";
      return `<div class="row" style="font-size:${c.font};line-height:${c.line};padding-top:${(k / LINES).toFixed(4)}px"><span class="ref-icon-inline" data-case="${i}" style="${size}"></span><span class="t"><span class="caps">AFKT</span>-1</span></div>`;
    }),
  );
  return `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: GeistMono; src: url(/GeistMono.woff2) format("woff2"); }
html, body { margin: 0; background: #000; }
body { display: grid; grid-template-columns: repeat(${CASES.length}, 1fr); grid-auto-flow: column; grid-template-rows: repeat(${LINES}, auto); }
.row { font-family: GeistMono; white-space: nowrap; height: 28px; padding-left: 4px; }
${iconRule()}
.ref-icon-inline { background: #f0f; margin-right: 4px; }
.t { color: #fff; }
</style><body>${rows.join("")}<script>
document.fonts.load('16px GeistMono').then(() => setTimeout(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; };
  window.rects = [...document.querySelectorAll('.row')].map((row) => ({
    icon: box(row.querySelector('.ref-icon-inline')),
    caps: box(row.querySelector('.caps')),
  }));
}, 50));
</script>`;
}

describe.skipIf(!SWIFT)("a ref's icon on its capitals, as painted", () => {
  let server: Server;
  let url = "";
  let dir = "";
  let tool = "";

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-ref-icon-"));
    tool = path.join(dir, "ref-icon-render");
    const built = spawnSync("xcrun", ["swiftc", "-O", path.join(__dirname, "ref-icon.render.swift"), "-o", tool], { encoding: "utf8" });
    if (built.status !== 0) throw new Error(`swiftc failed: ${built.stderr}`);
    const html = page();
    const font = readFileSync(path.join(root, "design-fonts", "GeistMono.woff2"));
    server = createServer((req, res) => {
      if (req.url === "/GeistMono.woff2") {
        res.writeHead(200, { "content-type": "font/woff2" }).end(font);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  }, 180_000);

  afterAll(async () => {
    await new Promise((ok) => server?.close(ok));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** Each case's readings: the icon's centre less the capitals' middle, a line each. */
  function readings(png: string, dpr: number, rects: string): number[][] {
    const file = `${png}.json`;
    writeFileSync(file, rects);
    const out = spawnSync(tool, ["ink", png, String(dpr), file], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`ink failed: ${out.stderr} (rects ${rects.slice(0, 120)})`);
    const offs = JSON.parse(out.stdout) as (number | null)[];
    return CASES.map((_, i) => offs.slice(i * LINES, (i + 1) * LINES).map((o) => o ?? NaN));
  }

  function expectCentred(engine: string, dpr: number, byCase: number[][]) {
    byCase.forEach((offs, i) => {
      const what = `${CASES[i].name} in ${engine} at ${dpr}x: ${offs.map((o) => o.toFixed(2)).join(" ")}`;
      expect(offs.every(Number.isFinite), what).toBe(true);
      // Within half a pixel, and the same on every line: what the rounding
      // used to move by a whole pixel. The page's Geist Mono is the design
      // origin's copy (`design-fonts/`), whose capitals read up to 0.25px
      // further off than the app's own Geist Mono does, so the bound is the
      // design system's half a pixel rather than the rule's quarter.
      expect(Math.max(...offs.map(Math.abs)), what).toBeLessThanOrEqual(0.5);
      expect(Math.max(...offs) - Math.min(...offs), what).toBeLessThanOrEqual(0.05);
    });
  }

  for (const dpr of DPRS) {
    it(`in Safari's WebKit at ${dpr}x`, async () => {
      const png = path.join(dir, `webkit-${dpr}.png`);
      const run = spawn(tool, ["snap", url, "1200", String(dpr), png]);
      let rects = "";
      run.stdout.on("data", (d) => (rects += d));
      const code = await new Promise<number | null>((ok) => run.on("exit", ok));
      expect(code, "the WKWebView never drew the page").toBe(0);
      expectCentred("WebKit", dpr, readings(png, dpr, rects));
    }, 60_000);
  }

  describe.skipIf(!CORE || !CHROMIUM)("and in Chromium", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let browser: any;
    beforeAll(async () => {
      const pw = await import(/* @vite-ignore */ CORE!);
      browser = await pw.chromium.launch({ headless: true, executablePath: CHROMIUM! });
    }, 60_000);
    afterAll(async () => {
      await browser?.close();
    });

    for (const dpr of DPRS) {
      it(`at ${dpr}x`, async () => {
        const page = await browser.newPage({ viewport: { width: 1200, height: 1200 }, deviceScaleFactor: dpr });
        await page.goto(url);
        await page.waitForFunction(() => (window as unknown as { rects?: unknown }).rects);
        const rects = await page.evaluate(() => JSON.stringify((window as unknown as { rects: unknown }).rects));
        const png = path.join(dir, `chromium-${dpr}.png`);
        await page.screenshot({ path: png });
        await page.close();
        expectCentred("Chromium", dpr, readings(png, dpr, rects));
      }, 60_000);
    }
  });
});
