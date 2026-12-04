import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { mendPictures, transcriptPath } from "./cli-transcript.ts";
import { StoreAway, withMemorySync, type MemorySync, type MemoryTrouble } from "./memory-sync.ts";
import { away, GaveUp, type ServerChannel } from "./runner-channel.ts";
import type { MemoryReply } from "./runner-protocol.ts";

/**
 * What a runner does between its first hello and its CLI's start
 * (`runner/runner.mts`), each step awaited, never synchronous (AFK-4626).
 * The runner's hellos and inbox polls run on the same event loop, and a hub
 * that hears nothing for `PULL_SILENT_MS` calls the runner dead, so a step
 * that blocks the loop for long kills the session before its first turn.
 * A pod's runner used to clone its product's repos and run its toolchain's
 * setup here; the session now clones what it needs itself, once it has
 * started.
 *
 * - **Its workspace**, made where the pod's disk has none yet: the CLI is
 *   spawned in it, and fails to launch where it is missing.
 * - **Its scratch directory**, `AFK_SCRATCH`, made with mode 700 where the
 *   pod has none, as on every boot: a cell pod's is on its own disk
 *   (AFK-8121), which a fresh pod's disk doesn't have yet (AFK-3972).
 * - **Its memory**, its folder filled before its CLI reads it, and synced
 *   after every call that can write to it (AFK-657) and at each turn's end.
 *   An exchange the server doesn't answer within {@link MEMORY_EXCHANGE_MS}
 *   is given up on, and a spell of failed exchanges goes to `onTrouble`
 *   (AFK-3937): a server that did not answer, or could not be reached, as
 *   {@link StoreAway}, which is told only once the spell outlasts a cell
 *   agent's upgrade gap (AFK-8564).
 * - **Its transcript**, where the pod's disk doesn't have it, which is a
 *   revive in another cell: the hub's copy, put where the CLI resumes from
 *   (AFK-639), each picture an older redaction cut into swapped for a line
 *   saying afk lost it (`mendPictures`, AFK-12822), since the API refuses
 *   the whole conversation while one is in it.
 */
/** How long one memory exchange waits for a server that is away before it is given up on (AFK-3937). */
export const MEMORY_EXCHANGE_MS = 30_000;

export async function beforeCli<O extends Options>(opts: {
  options: O;
  channel: Pick<ServerChannel, "until" | "request">;
  /** Whether the server keeps the CLI's transcript, so a revive takes the hub's copy. */
  keepsTranscript: boolean;
  /** The CLI's config folder, where it keeps its transcripts. */
  configDir: string;
  log: (...args: unknown[]) => void;
  /** Told when memory exchanges start failing, and when they work again. */
  onTrouble?: (trouble: MemoryTrouble) => void;
}): Promise<{ options: O; sync: MemorySync | null }> {
  const { options, channel, log } = opts;
  const { cwd, resume } = options;
  if (cwd) await mkdir(cwd, { recursive: true });
  const scratch = options.env?.AFK_SCRATCH;
  if (scratch) {
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    await chmod(scratch, 0o700);
  }
  const memory = await withMemorySync(
    options,
    async (req) => {
      try {
        return (await channel.until("memory", req, {}, { giveUpMs: MEMORY_EXCHANGE_MS })) as MemoryReply;
      } catch (e) {
        if (e instanceof GaveUp || away(e)) throw new StoreAway((e as Error).message, { cause: e });
        throw e;
      }
    },
    log,
    opts.onTrouble,
  );
  if (opts.keepsTranscript && cwd && resume && !transcriptPath(cwd, resume)) await restoreTranscript(opts, cwd, resume);
  return memory;
}

/** The hub's copy of the CLI's transcript, mended, put where the CLI resumes from; nothing where the hub keeps none. */
async function restoreTranscript(
  { channel, configDir, log }: { channel: Pick<ServerChannel, "request">; configDir: string; log: (...args: unknown[]) => void },
  cwd: string,
  resume: string,
): Promise<void> {
  const reply = await channel.request("GET", `transcript?cli=${encodeURIComponent(resume)}`, "").catch(() => null);
  if (reply?.status !== 200) return;
  const file = path.join(/*turbopackIgnore: true*/ configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${resume}.jsonl`);
  await mkdir(path.dirname(file), { recursive: true });
  const mended = mendPictures(reply.body);
  await writeFile(file, mended.text, { mode: 0o600 });
  log(`its transcript came from the hub (${reply.body.length} bytes)`);
  if (mended.count) log(`${mended.count} picture${mended.count === 1 ? "" : "s"} in it cut by an older redaction became a line saying afk lost it`);
}

/** One command a runner runs to its end, rejecting where it fails: the runner's own spawn, which a test stands in for. */
export type RunCommand = (command: string, args: string[]) => Promise<void>;

/**
 * The read-only clone afk's go-ahead check reads (AFK-10942, Decided 19 of
 * AFK-10876's plan): afk's remote at main, cloned shallow into `clone.dir`
 * through the session's own git config, then every file and directory in it
 * made read-only, before the CLI starts. Awaited, never synchronous, so the
 * runner's hellos go on (AFK-4626). A directory already there is a revive's,
 * made so already. A clone that fails throws, and the session fails to
 * start: the check then never reads a tree it could change.
 */
export async function makeReadOnlyClone(server: string, clone: { path: string; dir: string }, run: RunCommand): Promise<void> {
  if (existsSync(clone.dir)) return;
  await mkdir(path.dirname(clone.dir), { recursive: true });
  // The remote's HEAD is main (`mainRefOf`), so a clone with no branch named checks main out.
  await run("git", ["clone", "--quiet", "--depth", "1", `${server.replace(/\/+$/, "")}${clone.path}`, clone.dir]);
  await run("chmod", ["-R", "a-w", clone.dir]);
}
