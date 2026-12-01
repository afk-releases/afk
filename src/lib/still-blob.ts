/* ---------------------------------------------------------------------------
 * A still's attachment, read from a Playwright blob report (AFK-1866): the
 * named test's last attempt, how it ended, and the attachment it made by a
 * name, inline or a file in the report's zip. Pure, and erasable TypeScript
 * loading only `journey-test.ts`, which is the same, so wherever a blob report is read can read it: the
 * stills sweep on a Mac, and a cell's record pod (AFK-3519).
 * ------------------------------------------------------------------------- */

import { declaredTestIds, type BlobEntry } from "./journey-test.ts";

interface BlobEvent {
  method: string;
  params?: Record<string, unknown>;
}

/** An attachment as the blob report carries it: inline, or a file in the report's zip under `resources/`. */
export interface BlobAttachment {
  name: string;
  contentType: string;
  base64?: string;
  path?: string;
}

/** What the run says of the named test's last attempt: how it ended, and the attachment by that name. */
export interface StillRun {
  status: string;
  errors: string[];
  attachment: BlobAttachment | null;
}

/**
 * Read the named test's last attempt from a blob report's events: its
 * status, its errors, and the last attachment it made by `name`. Null where
 * no test by that name ran.
 */
export function readStillRun(events: BlobEvent[], test: { file: string; name: string }, name: string): StillRun | null {
  const projects = events.filter((e) => e.method === "onProject").map((e) => (e.params as { project?: { suites?: BlobEntry[] } }).project ?? {});
  // Which test is the journey's, as a landing's report reads it (AFK-3754).
  const ids = declaredTestIds(projects, test);
  const begun = events.filter((e) => e.method === "onTestBegin" && ids.has((e.params as { testId: string }).testId));
  const last = begun.at(-1);
  if (!last) return null;
  const resultId = (last.params as { result: { id: string } }).result.id;
  const ended = events.find((e) => e.method === "onTestEnd" && (e.params as { result: { id: string } }).result.id === resultId);
  const end = ended ? (ended.params as { result: { status: string; errors?: { message?: string }[]; attachments?: BlobAttachment[] } }).result : null;
  const attached: BlobAttachment[] = [];
  for (const e of events) {
    if (e.method !== "onAttach") continue;
    const p = e.params as { resultId: string; attachments?: BlobAttachment[] };
    if (p.resultId === resultId) attached.push(...(p.attachments ?? []));
  }
  // An older Playwright carries them on the test's end instead.
  attached.push(...(end?.attachments ?? []));
  const attachment = attached.filter((a) => a && a.name === name).at(-1) ?? null;
  return {
    status: end?.status ?? "interrupted",
    errors: (end?.errors ?? []).map((x) => x.message ?? "").filter(Boolean),
    attachment,
  };
}

/** The most of one screenshot afk keeps. */
export const STILL_MAX = 16 * 1024 ** 2;

/** The image kinds a still may be, by their first bytes, so a file is kept as what it is rather than what it claims. */
export function imageKind(b: Buffer): { ext: string; mediaType: string } | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mediaType: "image/png" };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", mediaType: "image/jpeg" };
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return { ext: "webp", mediaType: "image/webp" };
  return null;
}

/** Whether an attachment's file is one the report's zip holds by a plain name under `resources/`, never a path the run chose. */
export function isStillResource(p: unknown): p is string {
  return typeof p === "string" && /^resources\/[A-Za-z0-9._-]+$/.test(p);
}
