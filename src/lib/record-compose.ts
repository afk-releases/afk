import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { composeClip, type ClipLabels, type ComposeInput, type ComposeResult } from "./clip-core.ts";
import { Cdp } from "./design-render.ts";
import { COMPOSED_CLIP, COMPOSED_RESULT, COMPOSED_STILL, composeRecording, takeStillFrom, type RecordingResult, type StillResult } from "./journey-blob.ts";
import { COMPOSED_RUN, readRunIn, readRunJson } from "./record-read.ts";
import { browserLabels, launchOne, type PodTools } from "./runner-uploads.ts";

/*
 * A record pod's `compose` container (AFK-3519): on afk's runner image, in
 * the cell the run ran in, once the check has ended. It reads what the
 * product's code left in the record directory, composes the clip with the
 * image's own ffmpeg and labels drawn by its own Chromium, and writes only
 * the clip and what it came to into the composed directory, which is all
 * that goes back to the hub. A still's run (AFK-1866) is read the same
 * way: the attachment it names is taken out of its blob report, and only
 * that image goes back. So a client's files are parsed inside that client's
 * fence, never on a shared hub. A terminal or http journey's run (AFK-3699)
 * is read here too, its terminal, blob report and exchanges written as
 * afk's own JSON to run.json (`record-read.ts`), and the hub re-times it:
 * result.json then says `read`, or the clip's result where a browser's
 * pages are composed beside the exchanges.
 */

/** What the composed directory's result.json holds: what the run came to, or why it couldn't be read. */
export type ComposedFile = RecordingResult | StillResult | { error: string };

export interface ComposeEnv {
  /** The check's exit code, as its container writes it on ending. */
  code: string;
  /** What the product's code left: screencasts, the kit's lists, the blob report. */
  record: string;
  /** Where the clip and result.json go. */
  composed: string;
  /** The journey's test, as its declaration names it, or the still's. */
  test: { file: string; name: string };
  /** A still's attachment, by its name: the run is a still's, and no clip is composed. */
  attachment: string | null;
  /** What the journey records besides pages (AFK-3699), or null for a browser's alone. */
  surfaces?: { terminal: boolean; http: boolean; browser: boolean } | null;
  tools: PodTools;
}

/** The env the container is given, read; throws on anything missing. */
export function composeEnvOf(env: Record<string, string | undefined>): ComposeEnv {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is not set`);
    return v;
  };
  const test = JSON.parse(need("RECORD_TEST")) as { file?: unknown; name?: unknown };
  if (typeof test?.file !== "string" || typeof test?.name !== "string") throw new Error("RECORD_TEST names no test");
  return {
    code: need("RECORD_CODE"),
    record: need("RECORD_DIR"),
    composed: need("COMPOSED_DIR"),
    test: { file: test.file, name: test.name },
    attachment: env.RECORD_ATTACHMENT || null,
    surfaces: surfacesOf(env.RECORD_SURFACES),
    tools: { root: env.AFK_ROOT ?? "/opt/afk" },
  };
}

/**
 * The PATH the container composes under: the image's own bin first. Its
 * node is started by full path, but clip-core runs ffmpeg and ffprobe by
 * name, and the container's PATH is busybox's, without /opt/afk/bin.
 */
export function composePath(tools: PodTools, path: string | undefined): string {
  return [`${tools.root}/bin`, ...(path ? [path] : [])].join(":");
}

function surfacesOf(raw: string | undefined): ComposeEnv["surfaces"] {
  if (!raw) return null;
  const s = JSON.parse(raw) as Record<string, unknown>;
  return { terminal: s.terminal === true, http: s.http === true, browser: s.browser === true };
}

/** Labels drawn by a browser launched only once a clip is composed: a failed run never starts one. */
function lazyLabels(tools: PodTools): { labels: ClipLabels; close: () => Promise<void> } {
  let ready: Promise<{ labels: ClipLabels; close: () => Promise<void> }> | null = null;
  const get = () =>
    (ready ??= (async () => {
      const browser = await launchOne(tools);
      const cdp = await Cdp.open(browser.socket);
      const drawn = await browserLabels(cdp);
      return {
        labels: drawn.labels,
        close: async () => {
          await drawn.close();
          cdp.close();
          browser.done();
        },
      };
    })());
  return {
    labels: { inkWidth: async (svg) => (await get()).labels.inkWidth(svg), png: async (svg, out) => (await get()).labels.png(svg, out) },
    close: async () => {
      if (ready) await (await ready).close();
    },
  };
}

/**
 * Wait for the check to end, read and compose what it left, and write
 * result.json last, whole, so whoever waits for it never reads it half
 * written. It always writes one, saying why where it couldn't read the run.
 */
export async function composeInPod(env: ComposeEnv, compose: (input: ComposeInput, labels: ClipLabels) => Promise<ComposeResult> = composeClip): Promise<ComposedFile> {
  while (!existsSync(/*turbopackIgnore: true*/ env.code)) await new Promise((r) => setTimeout(r, 1000));
  const ended = (await readFile(/*turbopackIgnore: true*/ env.code, "utf8")).trim();
  let result: ComposedFile;
  if (env.attachment !== null) {
    result = await takeStillFrom(env.record, env.test, env.attachment, path.join(/*turbopackIgnore: true*/ env.composed, COMPOSED_STILL), (file, bytes) => writeFile(file, bytes)).catch((e: Error) => ({
      error: `the still couldn't be taken in the cell: ${e.message}`.slice(0, 4_000),
    }));
    return await finish(env, result);
  }
  // A terminal or http run is read here and re-timed on the hub (AFK-3699); a browser's pages beside http are still composed.
  if (env.surfaces && (env.surfaces.terminal || env.surfaces.http)) {
    const surfaces = env.surfaces;
    const read = await readRunIn(env.record, env.test, surfaces).then(
      (r) => writeFile(path.join(/*turbopackIgnore: true*/ env.composed, COMPOSED_RUN), readRunJson(r)).then(() => null),
      (e: Error) => ({ error: `the run couldn't be read in the cell: ${e.message}`.slice(0, 4_000) }),
    );
    if (read) return await finish(env, read);
    if (surfaces.terminal || !surfaces.browser) return await finish(env, { kind: "read" });
  }
  const drawn = lazyLabels(env.tools);
  try {
    result = await composeRecording(env.record, env.test, path.join(/*turbopackIgnore: true*/ env.composed, COMPOSED_CLIP), ended === "0", (input) => compose(input, drawn.labels));
  } catch (e) {
    result = { error: `the clip couldn't be composed in the cell: ${(e as Error).message}`.slice(0, 4_000) };
  } finally {
    await drawn.close().catch(() => {});
  }
  return await finish(env, result);
}

/** result.json, written whole and last. */
async function finish(env: ComposeEnv, result: ComposedFile): Promise<ComposedFile> {
  const tmp = path.join(/*turbopackIgnore: true*/ env.composed, `${COMPOSED_RESULT}.tmp`);
  await writeFile(tmp, JSON.stringify(result));
  await rename(tmp, path.join(/*turbopackIgnore: true*/ env.composed, COMPOSED_RESULT));
  return result;
}
