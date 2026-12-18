import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { ClipLabels } from "./clip-core.ts";
import { readDesignFolder } from "./design-folder.ts";
import { mintDesignToken, useDesignKey } from "./design-links.ts";
import { handleDesignRequest, type DesignOriginStore } from "./design-origin.ts";
import { useDesignFonts } from "./design-pages.ts";
import { Cdp, launch, renderVersion, stillsBrowsers, type LaunchOptions, type Launched } from "./design-render.ts";
import { designTypeOf, hashOf, type DesignVersion } from "./designs.ts";
import { takeExport, writeExport } from "./docs-export.ts";
import { namedPaths, UPLOAD_MAX_BYTES, UPLOADS_META, type UploadedFile, type UploadEntry, type UploadedRender } from "./upload-protocol.ts";

/**
 * The runner's half of a pod's uploads (AFK-962): a tool call naming files
 * on the pod's disk leaves with their bytes in `_meta` (`upload-protocol.ts`),
 * since the hub can't read them.
 *
 * What would run a session's own work on the hub runs here instead, beside
 * the files: a design's stills and PDF are drawn by a browser the runner
 * launches, through a design origin of its own over the folder, so an
 * agent-written page never reaches a parser on the hub.
 */

/** Where the runner image's own tools are: `/opt/afk` in a pod. */
export interface PodTools {
  root: string;
}

/** A call made ready to send, and what to do once its answer is in: a string it returns is the answer the CLI gets instead. */
export interface Prepared {
  message: unknown;
  after: (answer: string) => Promise<string | void>;
}

type Call = { id?: unknown; method?: string; params?: { name?: unknown; arguments?: unknown; _meta?: Record<string, unknown> } };

/** How a browser is launched in the pod: the image's Chromium and fonts, without Chrome's own sandbox. */
function launchOptions(tools: PodTools): LaunchOptions {
  const fonts = path.join(/*turbopackIgnore: true*/ tools.root, "etc/fonts/fonts.conf");
  return {
    noSandbox: true,
    env: {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(/*turbopackIgnore: true*/ tools.root, "ms-playwright"),
      ...(existsSync(/*turbopackIgnore: true*/ fonts) ? { FONTCONFIG_FILE: fonts } : {}),
    },
  };
}

/** The first browser that starts, or why none did. */
export async function launchOne(tools: PodTools): Promise<Launched> {
  const opts = launchOptions(tools);
  const failures: string[] = [];
  for (const exe of stillsBrowsers(opts.env)) {
    try {
      return await launch(exe, opts);
    } catch (e) {
      failures.push((e as Error).message);
    }
  }
  throw new Error(`no browser in this pod would start${failures.length ? ` (${failures.join("; ")})` : ""}`);
}

/** Every file under `dir` a design folder holds, hidden ones skipped, as `readDesignFolder` reads it. */
async function folderFiles(dir: string): Promise<{ rel: string; file: string; size: number }[]> {
  const out: { rel: string; file: string; size: number }[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(path.join(/*turbopackIgnore: true*/ dir, rel), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(relPath);
      else if (entry.isFile()) {
        const file = path.join(/*turbopackIgnore: true*/ dir, relPath);
        out.push({ rel: relPath, file, size: (await stat(/*turbopackIgnore: true*/ file)).size });
      }
    }
  };
  await walk("");
  return out;
}

/** One file the tool names, read whole. */
async function oneFile(at: string): Promise<{ size: number; bytes: () => Promise<Buffer> }> {
  if (!path.isAbsolute(at)) throw new Error(`${at} is not an absolute path — this tool reads the file from disk, so it needs the whole path`);
  const info = await stat(/*turbopackIgnore: true*/ at).catch(() => null);
  if (!info?.isFile()) throw new Error(`cannot read ${at} — no such file, or it is not readable`);
  return { size: info.size, bytes: () => readFile(/*turbopackIgnore: true*/ at) };
}

let keyed = false;

/**
 * Draw a design folder's stills and PDF here (AFK-846, AFK-973), as the
 * server would on a Mac: its boards served by a design origin of the
 * runner's own on loopback, which signs its own links. A folder the server
 * would refuse is drawn not at all, and the server says why.
 */
export async function drawDesign(dir: string, tools: PodTools): Promise<UploadedRender | null> {
  let folder: Awaited<ReturnType<typeof readDesignFolder>>;
  try {
    folder = await readDesignFolder(dir);
  } catch {
    return null;
  }
  if (!keyed) {
    useDesignKey(randomBytes(32));
    useDesignFonts(path.join(/*turbopackIgnore: true*/ tools.root, "app/design-fonts"));
    keyed = true;
  }
  const version: DesignVersion = {
    designId: "pod",
    version: 1,
    manifest: folder.manifest,
    note: "",
    sessionId: null,
    createdAt: new Date().toISOString(),
    files: [...folder.files].map(([p, bytes]) => ({ path: p, hash: hashOf(bytes), mediaType: designTypeOf(p)!, size: bytes.length })),
  };
  const store: DesignOriginStore = {
    getDesignVersion: async () => version,
    getDesignFile: async (_id, _v, p) => {
      const bytes = folder.files.get(p);
      return bytes ? { hash: hashOf(bytes), mediaType: designTypeOf(p)!, size: bytes.length, bytes } : null;
    },
    getDesignShare: async () => null,
    hasDesignPdf: async () => false,
    getDesignPdf: async () => null,
    getArtefactShare: async () => null,
    getDocVersion: async () => null,
    artefactDiagramHashes: async () => [],
    getArtefactDiagram: async () => null,
  };
  const origin = http.createServer((req, res) => {
    handleDesignRequest(req, res, store).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  try {
    const port = (origin.address() as { port: number }).port;
    const token = mintDesignToken({ designId: version.designId, version: version.version, expires: Date.now() + 30 * 60_000 });
    const out = await renderVersion(version, {
      origin: `http://127.0.0.1:${port}`,
      token,
      want: { stills: true, pdf: true },
      launch: launchOptions(tools),
    });
    return {
      stills: out.stills.map((s) => ({ board: s.board, data: s.bytes.toString("base64") })),
      pdf: out.pdf ? out.pdf.toString("base64") : null,
      heights: out.heights,
      missing: out.missing,
      noPdf: out.noPdf,
    };
  } finally {
    origin.close();
  }
}

/**
 * Label strips drawn by a browser (AFK-962): the label's SVG in a page, its
 * ink measured by its box and its picture taken at its own size. The pod has
 * no `sharp`, and it already carries a Chromium.
 */
export async function browserLabels(cdp: Cdp): Promise<{ labels: ClipLabels; close: () => Promise<void> }> {
  const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const show = async (svg: string): Promise<{ w: number; h: number; ink: number }> => {
    const { result } = await cdp.send<{ result: { value?: { w: number; h: number; ink: number } } }>(
      "Runtime.evaluate",
      {
        expression: `(() => { document.documentElement.style.background = "transparent";
          document.body.style.margin = "0"; document.body.innerHTML = ${JSON.stringify(svg)};
          const s = document.querySelector("svg"), t = document.querySelector("text"), b = t ? t.getBBox() : { x: 0, width: 0 };
          return { w: +s.getAttribute("width"), h: +s.getAttribute("height"), ink: Math.ceil(b.x + b.width) }; })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    if (!result.value) throw new Error("the browser drew no label");
    return result.value;
  };
  const labels: ClipLabels = {
    async inkWidth(svg) {
      return (await show(svg)).ink;
    },
    async png(svg, out) {
      const { w, h } = await show(svg);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId);
      const { data } = await cdp.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "png", clip: { x: 0, y: 0, width: w, height: h, scale: 1 } },
        sessionId,
      );
      await writeFile(out, Buffer.from(data, "base64"));
    },
  };
  return {
    labels,
    close: async () => {
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    },
  };
}

/**
 * The other way (AFK-1194): `export_docs` on a hub hands its files back in
 * its answer, and they are written here, in the checkout the session named,
 * then taken out of the answer, so the CLI is told what was written and never
 * handed a document's body.
 */
async function writeHandedBack(answer: string): Promise<string | void> {
  let rpc: { result?: { content?: unknown[]; isError?: boolean } };
  try {
    rpc = JSON.parse(answer);
  } catch {
    return;
  }
  const content = rpc.result?.content;
  if (!Array.isArray(content)) return;
  const { handed, rest } = takeExport(content);
  if (!handed) return;
  try {
    await writeExport(handed.dir, handed.files);
    return JSON.stringify({ ...rpc, result: { ...rpc.result, content: rest } });
  } catch (e) {
    const text = `the hub exported ${handed.files.length} files, but they could not be written under ${handed.dir}: ${e instanceof Error ? e.message : String(e)}`;
    return JSON.stringify({ ...rpc, result: { content: [{ type: "text", text }], isError: true } });
  }
}

/**
 * Make a tool call ready to leave the pod: every file it names read into
 * `_meta`, and a design drawn here. A call naming none is
 * handed back as it came. Throws, for the CLI to read as the tool's own
 * refusal, where a file can't be read or the call would carry too much.
 */
export async function prepareCall(message: unknown, tools: PodTools): Promise<Prepared> {
  const call = message as Call;
  const none: Prepared = { message, after: async () => {} };
  if (call?.method !== "tools/call" || typeof call.params?.name !== "string") return none;
  const tool = call.params.name;
  if (tool === "export_docs") return { message, after: writeHandedBack };
  const args = (call.params.arguments ?? {}) as Record<string, unknown>;
  const named = namedPaths(tool, args);
  if (named.length === 0) return none;

  const entries: UploadEntry[] = [];
  let total = 0;
  const over = () => {
    if (total > UPLOAD_MAX_BYTES) throw new Error(`what this call names is ${(total / 1024 / 1024).toFixed(1)} MB — a call carries at most ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`);
  };
  for (const n of named) {
    if (n.kind === "file") {
      const f = await oneFile(n.at);
      total += f.size;
      over();
      entries.push({ at: n.at, kind: "file", files: [{ rel: "", data: (await f.bytes()).toString("base64") }] });
      continue;
    }
    if (!path.isAbsolute(n.at)) throw new Error(`${n.at} is not an absolute path — this tool reads the folder from disk`);
    if (!(await stat(/*turbopackIgnore: true*/ n.at).catch(() => null))?.isDirectory()) throw new Error(`cannot read ${n.at} — no such folder`);
    const listed = await folderFiles(n.at);
    total += listed.reduce((s, f) => s + f.size, 0);
    over();
    const files: UploadedFile[] = [];
    for (const f of listed) files.push({ rel: f.rel, data: (await readFile(/*turbopackIgnore: true*/ f.file)).toString("base64") });
    const rendered = tool === "publish_design" ? await drawDesign(n.at, tools) : null;
    entries.push({ at: n.at, kind: "dir", files, ...(rendered ? { rendered } : {}) });
  }
  const params = { ...call.params, _meta: { ...(call.params._meta ?? {}), [UPLOADS_META]: entries } };
  return { message: { ...call, params }, after: async () => {} };
}
