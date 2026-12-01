import { mkdir, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { composeClip, sharpLabelsOf, type SharpLike } from "./clip-core.ts";
import { COMPOSED_CLIP, COMPOSED_RESULT, composeRecording, type RecordingResult, type SurfaceLabels } from "./journey-blob.ts";

/*
 * A simulator journey's recording, composed inside its own Mac job
 * (AFK-3651): in the throwaway VM on a VM host, or as the repo's build user
 * on a host, once the journey's run has ended. It reads what the product's
 * code left in the record directory, composes the clip with the ffmpeg afk
 * pins in /opt/afk and labels drawn by the sharp it pins beside it, and
 * writes only the clip and what it came to into the composed directory,
 * which is all the Mac agent sends back. So a client's files are parsed
 * inside the job that made them, never on a shared hub, as a cell's
 * `compose` container does for a pod's (AFK-3519).
 *
 * The agent runs this file from the kit it was handed for the job, with
 * the place's own node, which strips its types: so it and what it imports
 * are erasable TypeScript, every import carrying its `.ts`
 * (`COMPOSE_FILES` in `journey-kit.ts`).
 */

/** What composing is told, by the agent, in its env. */
export interface JobComposeEnv {
  /** What the run left: the kit's pages, the simulator's video, taps and sound, the blob report. */
  record: string;
  /** Where the clip and result.json go. */
  composed: string;
  test: { file: string; name: string };
  labels: SurfaceLabels;
  /** Whether the run itself ended 0. */
  passed: boolean;
  /** The folder afk's ffmpeg is in, and the one sharp is installed under, its node_modules beside a package.json. */
  ffmpeg: string;
  sharp: string;
}

/** The env, read; throws on anything missing. */
export function jobComposeEnvOf(env: Record<string, string | undefined>): JobComposeEnv {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is not set`);
    return v;
  };
  const test = JSON.parse(need("AFK_COMPOSE_TEST")) as { file?: unknown; name?: unknown };
  if (typeof test?.file !== "string" || typeof test?.name !== "string") throw new Error("AFK_COMPOSE_TEST names no test");
  const s = JSON.parse(need("AFK_COMPOSE_LABELS")) as { browser?: unknown; simulator?: unknown };
  const name = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    record: need("AFK_COMPOSE_RECORD"),
    composed: need("AFK_COMPOSE_OUT"),
    test: { file: test.file, name: test.name },
    labels: { browser: name(s?.browser), simulator: name(s?.simulator) },
    passed: need("AFK_COMPOSE_PASSED") === "1",
    ffmpeg: need("AFK_COMPOSE_FFMPEG"),
    sharp: need("AFK_COMPOSE_SHARP"),
  };
}

/** What result.json holds: what the run came to, or why it couldn't be composed. */
export type JobComposed = RecordingResult | { error: string };

/** Compose, and write result.json last and whole, so the agent never brings out half of one. It always writes one. */
export async function composeInJob(env: JobComposeEnv, compose = composeClip): Promise<JobComposed> {
  await mkdir(env.composed, { recursive: true });
  const require = createRequire(path.join(/*turbopackIgnore: true*/ env.sharp, "package.json"));
  const labels = sharpLabelsOf(async () => require("sharp") as SharpLike);
  let result: JobComposed;
  try {
    result = await composeRecording(env.record, env.test, path.join(/*turbopackIgnore: true*/ env.composed, COMPOSED_CLIP), env.passed, (input) => compose(input, labels), env.labels);
  } catch (e) {
    result = { error: `the clip couldn't be composed on the Mac: ${(e as Error).message}`.slice(0, 4_000) };
  }
  const tmp = path.join(/*turbopackIgnore: true*/ env.composed, `${COMPOSED_RESULT}.tmp`);
  await writeFile(tmp, JSON.stringify(result));
  await rename(tmp, path.join(/*turbopackIgnore: true*/ env.composed, COMPOSED_RESULT));
  return result;
}

if (process.argv[1] && path.basename(process.argv[1]) === "job-compose.ts" && !process.env.VITEST) {
  const env = jobComposeEnvOf(process.env);
  // clip-core runs `ffmpeg` by name: afk's pinned one, ahead of anything the place's PATH holds.
  process.env.PATH = `${env.ffmpeg}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`;
  composeInJob(env).then(
    (r) => console.log("kind" in r ? `the recording came to ${r.kind}` : r.error),
    (e: Error) => {
      console.error(`the recording couldn't be composed: ${e.message}`);
      process.exit(1);
    },
  );
}
