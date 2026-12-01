import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldThread } from "node:timers/promises";
import { createGzip } from "node:zlib";
import { readChangeRecord, type ChangeRecord, type RecordReading } from "./change-record";
import { CHANGE_RECORD_HTML_TAIL, changeHtml, changeRecordHtmlHead } from "./change-record-html";
import { nudge } from "./live";
import { log } from "./log";
import { redactValue, type Rules } from "./redaction";
import { currentRules } from "./redaction-rules";
import { removeTree } from "./remove-tree";
import { AFK_HOME } from "./repo-path";
import type { Product } from "./domain/products";

/**
 * The record of changes, built behind the press (AFK-5444). A month of
 * afk's changes took about 75 s to build, past the door's 15 s cut, and
 * redacting and serialising it whole held the server's thread 7.3 s. So
 * Audit's press starts a build here and is answered at once; the page reads
 * the build's step back from `GET /api/audit/changes` until the build is
 * ready, then downloads it, or says why it failed.
 *
 * The build reads the month once (`readChangeRecord`), then joins, redacts
 * and serialises one change at a time, giving the thread back between
 * changes, into a gzipped file, so the month's record, its redacted copy and
 * its JSON are never in memory together. The file is the record already
 * redacted by afk's rules as they stood when it was built.
 *
 * Kept as the Security lead's answer on AFK-5444 has it: each person holds at
 * most one build per product, listed in this server's memory under a random
 * id. The file lives in a directory of this server's own under the
 * machine's temporary directory (mode 700, the file 600), named by the
 * server, never by the request. Only the person who asked fetches it, and
 * the route checks again that they are an Admin of the product. It goes 10
 * minutes after the build ends, when a build fails, when the same person
 * asks again for the same product, and at boot (`clearChangeRecordFiles`).
 * A takeover loses the list, and the old pod's disk goes with the pod.
 */

/** How long a built record waits to be fetched, and a failure stays listed. */
export const RECORD_KEPT_MS = 10 * 60_000;

export type RecordFormat = "json" | "html";

/** A build as the page reads it. */
export interface RecordBuild {
  id: string;
  month: string;
  format: RecordFormat;
  startedAt: string;
  /** What the build is doing now, in words, while it runs. */
  step: string | null;
  /** Why it failed, in words. */
  failed: string | null;
  /** When it was ready to fetch. */
  readyAt: string | null;
  /** The record's size before and after compression, once ready. */
  bytes: number | null;
  compressedBytes: number | null;
}

interface Held {
  build: RecordBuild;
  personId: string;
  productId: string;
  file: string | null;
  name: string;
  timer: NodeJS.Timeout | null;
}

const g = globalThis as unknown as { __afkRecordBuilds?: Map<string, Held> };
const held = (g.__afkRecordBuilds ??= new Map<string, Held>());

const keyOf = (personId: string, productId: string) => `${personId}\n${productId}`;

/** This server's own directory for built records: one per afk home, so a tier on the same machine never clears the board's. */
export function changeRecordDir(): string {
  const home = createHash("sha256").update(AFK_HOME).digest("hex").slice(0, 12);
  return path.join(/*turbopackIgnore: true*/ os.tmpdir(), `afk-change-records-${home}`);
}

async function drop(h: Held): Promise<void> {
  if (h.timer) clearTimeout(h.timer);
  h.timer = null;
  const file = h.file;
  h.file = null;
  if (file) await unlink(/*turbopackIgnore: true*/ file).catch(() => {});
}

/** Forget a build, and delete its file. */
async function forget(key: string, h: Held): Promise<void> {
  if (held.get(key) === h) held.delete(key);
  await drop(h);
  nudge();
}

/** At boot: delete every built record an earlier process left. */
export async function clearChangeRecordFiles(): Promise<void> {
  await removeTree(/*turbopackIgnore: true*/ changeRecordDir());
}

const indent = (json: string, by: number) => json.replace(/\n/g, `\n${" ".repeat(by)}`);

/**
 * The record as text, a change at a time, redacted, with the thread given
 * back before each change: JSON exactly as `JSON.stringify(record, null, 2)`
 * would write it, or the page `changeRecordHtml` would.
 */
export async function* recordChunks(reading: RecordReading, format: RecordFormat, rules: Rules, step: (s: string) => void = () => {}): AsyncGenerator<string> {
  const total = reading.landings.length;
  const head = redactValue(reading.head, rules).value;
  const unread = redactValue(reading.unread, rules).value;
  if (format === "html") yield changeRecordHtmlHead(head, total, reading.delivered, unread);
  else yield `{\n${Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${indent(JSON.stringify(v, null, 2), 2)}`).join(",\n")},\n  "changes": [`;
  for (let i = 0; i < total; i++) {
    await yieldThread();
    step(`writing change ${(i + 1).toLocaleString("en-GB")} of ${total.toLocaleString("en-GB")}`);
    const change = redactValue(reading.join(reading.landings[i]), rules).value;
    if (format === "html") yield `${i ? "\n" : ""}${changeHtml(change)}`;
    else yield `${i ? "," : ""}\n    ${indent(JSON.stringify(change, null, 2), 4)}`;
  }
  if (format === "html") yield CHANGE_RECORD_HTML_TAIL;
  else yield `${total ? "\n  " : ""}],\n  "unread": ${indent(JSON.stringify(unread, null, 2), 2)}\n}`;
}

/** Write the chunks through gzip into `file`, counting the bytes before compression. */
export async function writeGzipped(chunks: AsyncIterable<string>, file: string): Promise<number> {
  let bytes = 0;
  const counted = async function* () {
    for await (const c of chunks) {
      const b = Buffer.from(c, "utf8");
      bytes += b.length;
      yield b;
    }
  };
  await pipeline(Readable.from(counted()), createGzip(), createWriteStream(/*turbopackIgnore: true*/ file, { mode: 0o600, flags: "wx" }));
  return bytes;
}

/** The build itself, swapped in tests to one that never ends. */
export type BuildRecord = (step: (s: string) => void, file: string) => Promise<number>;

function realBuild(product: Product, window: { month: string; since: string; until: string }, takenBy: ChangeRecord["takenBy"], format: RecordFormat): BuildRecord {
  return async (step, file) => {
    const reading = await readChangeRecord(product, window, takenBy, { step });
    return writeGzipped(recordChunks(reading, format, await currentRules(), step), file);
  };
}

/**
 * Start building a product's record for a month, for the person asking, and
 * answer at once with the build. A build of theirs for the product already
 * listed, under way or done, is forgotten and its file deleted first.
 */
export function startRecordBuild(
  ask: { personId: string; product: Product; window: { month: string; since: string; until: string }; takenBy: ChangeRecord["takenBy"]; format: RecordFormat; name: string },
  build: BuildRecord = realBuild(ask.product, ask.window, ask.takenBy, ask.format),
): RecordBuild {
  const key = keyOf(ask.personId, ask.product.id);
  const before = held.get(key);
  if (before) void drop(before);
  const id = randomUUID();
  const h: Held = {
    build: { id, month: ask.window.month, format: ask.format, startedAt: new Date().toISOString(), step: "starting", failed: null, readyAt: null, bytes: null, compressedBytes: null },
    personId: ask.personId,
    productId: ask.product.id,
    file: null,
    name: ask.name,
    timer: null,
  };
  held.set(key, h);
  nudge();
  const started = Date.now();
  const ended = () => {
    h.timer = setTimeout(() => void forget(key, h), RECORD_KEPT_MS);
    h.timer.unref?.();
    nudge();
  };
  // Named by the server alone (the Security lead's term on AFK-5444).
  const file = path.join(/*turbopackIgnore: true*/ changeRecordDir(), `${id}.${ask.format}.gz`);
  const current = () => held.get(key) === h;
  void (async () => {
    await mkdir(/*turbopackIgnore: true*/ changeRecordDir(), { recursive: true, mode: 0o700 });
    const bytes = await build((s) => {
      // A build asked again over stops at its next step.
      if (!current()) throw new Error("asked for again");
      h.build.step = s;
    }, file);
    return { bytes, compressed: (await stat(/*turbopackIgnore: true*/ file)).size };
  })().then(
    ({ bytes, compressed }) => {
      if (!current()) return void unlink(/*turbopackIgnore: true*/ file).catch(() => {});
      h.file = file;
      Object.assign(h.build, { step: null, readyAt: new Date().toISOString(), bytes, compressedBytes: compressed });
      log.info("audit", `the record of changes of ${ask.product.name} for ${ask.window.month} as ${ask.format} was built in ${((Date.now() - started) / 1000).toFixed(1)} s: ${bytes} bytes, ${compressed} gzipped`);
      ended();
    },
    (e: unknown) => {
      void unlink(/*turbopackIgnore: true*/ file).catch(() => {});
      if (!current()) return;
      const why = e instanceof Error ? e.message : String(e);
      Object.assign(h.build, { step: null, failed: `The record couldn't be built: ${why}` });
      log.error("audit", `the record of changes of ${ask.product.name} for ${ask.window.month} failed after ${((Date.now() - started) / 1000).toFixed(1)} s`, e);
      ended();
    },
  );
  return { ...h.build };
}

/** The person's builds for the product, as the page lists them: at most one. */
export function recordBuildsOf(personId: string, productId: string): RecordBuild[] {
  const h = held.get(keyOf(personId, productId));
  return h ? [{ ...h.build }] : [];
}

/**
 * The file of a ready build, where `id` is the person's own build for this
 * product: the id finds it, and the person and product must match too.
 */
export function readyRecord(personId: string, productId: string, id: string): { file: string; name: string; month: string; format: RecordFormat; compressedBytes: number } | null {
  const h = held.get(keyOf(personId, productId));
  if (!h || h.build.id !== id || !h.build.readyAt || !h.file || h.build.compressedBytes === null) return null;
  return { file: h.file, name: h.name, month: h.build.month, format: h.build.format, compressedBytes: h.build.compressedBytes };
}

/** Forget every build: for tests. */
export async function forgetRecordBuilds(): Promise<void> {
  for (const [key, h] of [...held]) await forget(key, h);
}
