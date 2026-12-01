import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitLabel } from "./clip-core";
import { Cdp, launch, stillsBrowsers } from "./design-render";
import { browserLabels, prepareCall } from "./runner-uploads";
import { UPLOADS_META, type UploadEntry } from "./upload-protocol";

/**
 * The runner's half of a pod's uploads (AFK-962), for real: a file read into
 * the call, a design drawn in a launched headless browser through the
 * runner's own design origin, and a browser's label strips. The browser parts
 * are skipped where this machine has none, as in the lander's container.
 */

const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
const browsers = () => stillsBrowsers({ ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? cache });
const hasBrowser = browsers().length > 0;
const tools = { root: mkdtempSync(path.join(os.tmpdir(), "afk-pod-tools-")) };
const call = (name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
const entriesOf = (m: unknown) => (m as { params: { _meta: Record<string, UploadEntry[]> } }).params._meta[UPLOADS_META];

afterEach(() => vi.unstubAllEnvs());

describe("prepareCall", () => {
  it("reads the file a tool names into the call", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "afk-up-"));
    writeFileSync(path.join(dir, "log.txt"), "hello");
    const { message } = await prepareCall(call("add_asset", { path: path.join(dir, "log.txt") }), tools);
    expect(entriesOf(message)).toEqual([{ at: path.join(dir, "log.txt"), kind: "file", files: [{ rel: "", data: Buffer.from("hello").toString("base64") }] }]);
    expect((message as { params: { arguments: unknown } }).params.arguments).toEqual({ path: path.join(dir, "log.txt") });
  });

  it("refuses a file it can't read, before anything leaves", async () => {
    await expect(prepareCall(call("add_asset", { path: "/no/such/file.png" }), tools)).rejects.toThrow(/cannot read/);
    await expect(prepareCall(call("print_on", { path: "relative.pdf" }), tools)).rejects.toThrow(/not an absolute path/);
  });

  it("leaves a call that names no file as it came", async () => {
    const msg = call("read_todo", { todo_id: "AFK-1" });
    expect((await prepareCall(msg, tools)).message).toBe(msg);
  });

  it.skipIf(!hasBrowser)(
    "draws a design's stills and PDF in a browser it launches, through a design origin of its own",
    async () => {
      vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", process.env.PLAYWRIGHT_BROWSERS_PATH ?? cache);
      const dir = mkdtempSync(path.join(os.tmpdir(), "afk-up-design-"));
      mkdirSync(path.join(dir, "screens"));
      writeFileSync(
        path.join(dir, "design.json"),
        JSON.stringify({ title: "T", boards: [{ file: "screens/a.html", title: "A", frame: "desk", w: 400, h: 300 }], notes: [] }),
      );
      writeFileSync(path.join(dir, "screens/a.html"), `<body style="margin:0"><div style="height:300px;background:rgb(0,128,0)"></div></body>`);
      writeFileSync(path.join(dir, ".hidden"), "skipped");
      const { message } = await prepareCall(call("publish_design", { dir, note: "n" }), tools);
      const [entry] = entriesOf(message);
      expect(entry.kind).toBe("dir");
      expect(entry.files.map((f) => f.rel).sort()).toEqual(["design.json", "screens/a.html"]);
      expect(entry.rendered!.missing).toEqual([]);
      const still = entry.rendered!.stills.find((s) => s.board === "screens/a.html")!;
      const { data, info } = await sharp(Buffer.from(still.data, "base64")).raw().toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([800, 600]);
      expect([data[0], data[1], data[2]]).toEqual([0, 128, 0]);
      expect(Buffer.from(entry.rendered!.pdf!, "base64").subarray(0, 5).toString()).toBe("%PDF-");
    },
    60_000,
  );
});

describe("browserLabels", () => {
  it.skipIf(!hasBrowser)("fits a label as sharp does", async () => {
    const browser = await launch(browsers()[0]);
    const cdp = await Cdp.open(browser.socket);
    try {
      const { labels, close } = await browserLabels(cdp);
      expect(await fitLabel("Till · iPhone 16", 700, labels)).toEqual({ text: "Till · iPhone 16", font: 22 });
      const cut = await fitLabel("Kitchen screen · browser on the pass", 120, labels);
      expect(cut.font).toBe(14);
      expect(cut.text.endsWith("…")).toBe(true);
      await close();
    } finally {
      cdp.close();
      browser.done();
    }
  }, 30_000);
});
