import { randomBytes } from "node:crypto";
import { open, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { keepBundle, RECORDING_MAX_BYTES, unpack } from "../recording-bundle";
import { removeTree } from "../remove-tree";
import { plainTar } from "./plain-tar";

/**
 * A record run's route back from a cell (AFK-3519).
 *
 * On Colima a journey's slow run writes into a directory afk mounts, and
 * afk reads and composes it. On a hub it runs as a check's pod in a cell,
 * which the hub never reaches into, and what the product's code wrote is
 * read and composed there, by the pod's `compose` container
 * (`record-compose.ts`), so it is never parsed on a shared hub. Only the
 * clip and what the run came to come back, the way a cell's answers do: the
 * pod posts them to its cell's agent under a token of the pod's own, and the
 * agent streams them on to the hub, on its certificate and cell token, under
 * a token the hub minted for that one run in that one cell.
 *
 * What travels is a bundle of plain files only (`recording-bundle.ts`).
 */

export { RECORDING_MAX_BYTES, RECORDING_MAX_FILES, unpack } from "../recording-bundle";
/** How long a run's token stays open: past any record run's deadline, so a slow pool still makes it. */
const RECORDING_TTL_MS = 3 * 3_600_000;

type Expected =
  | { state: "waiting"; cellId: string; dir: string; expires: number }
  | { state: "receiving"; cellId: string; dir: string; expires: number }
  | { state: "received"; cellId: string; dir: string; expires: number; files: number; bytes: number }
  | { state: "refused"; cellId: string; dir: string; expires: number; error: string };

const g = globalThis as unknown as { __afkCellRecordings?: Map<string, Expected> };
const expected: Map<string, Expected> = (g.__afkCellRecordings ??= new Map());

/**
 * Expect one run's recording from one cell, into `dir`, which must exist
 * and be empty. The token goes to the cell in the run's task; nothing else
 * can fill `dir`.
 */
export function expectRecording(cellId: string, dir: string, ttlMs = RECORDING_TTL_MS): string {
  const now = Date.now();
  for (const [t, e] of expected) if (e.expires < now) expected.delete(t);
  const token = randomBytes(24).toString("base64url");
  expected.set(token, { state: "waiting", cellId, dir, expires: now + ttlMs });
  return token;
}

/** What came of a run's recording, as the hub received it, and the token closed. */
export function recordingOutcome(token: string): { received: { files: number; bytes: number } } | { error: string } {
  const e = expected.get(token);
  expected.delete(token);
  if (!e || e.state === "waiting") return { error: "its recording never reached the hub" };
  if (e.state === "receiving") return { error: "its recording was still arriving when its run ended" };
  if (e.state === "refused") return { error: e.error };
  return { received: { files: e.files, bytes: e.bytes } };
}

/**
 * Receive one run's recording from the cell that holds its token (the
 * route's caller), once: kept within the cap, then unpacked into the run's
 * directory. Answers with the status the agent passes back to its pod.
 */
export async function receiveRecording(cellId: string, token: string, body: ReadableStream<Uint8Array> | null): Promise<{ status: number; text: string }> {
  const e = expected.get(token);
  if (!e || e.cellId !== cellId || e.expires < Date.now() || e.state !== "waiting") {
    await drain(body);
    return { status: 404, text: "no run is waiting on that recording from this cell" };
  }
  expected.set(token, { ...e, state: "receiving" });
  const refuse = async (status: number, error: string) => {
    await clearDir(e.dir);
    expected.set(token, { state: "refused", cellId, dir: e.dir, expires: e.expires, error });
    return { status, text: error };
  };
  if (!body) return await refuse(400, "the recording came with no body");
  const bundle = `${e.dir}.bundle`;
  try {
    const kept = await keepBundle(body, bundle);
    if (!kept) return await refuse(413, `the recording was past the ${RECORDING_MAX_BYTES / 1024 ** 2} MiB a cell hands back`);
    const unpacked = await unpack(bundle, e.dir);
    if ("error" in unpacked) return await refuse(400, unpacked.error);
    expected.set(token, { state: "received", cellId, dir: e.dir, expires: e.expires, ...unpacked });
    return { status: 200, text: `kept ${unpacked.files} file(s), ${unpacked.bytes} bytes` };
  } catch (err) {
    return await refuse(500, `the hub couldn't keep the recording: ${(err as Error).message}`);
  } finally {
    await rm(bundle, { force: true });
  }
}

/**
 * A refused body read to its end, within the cap, and thrown away. Answered
 * before the body is read, a refusal closes the connection under the cell's
 * agent while it is still writing, and the agent hears `write EPIPE` in
 * place of the hub's reason (AFK-5880).
 */
async function drain(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > RECORDING_MAX_BYTES) return void (await reader.cancel());
    }
  } catch {
    // A body that broke off has nothing more to say.
  }
}

/** Everything in `dir` removed, `dir` itself kept, each by a child `rm -rf` off the server's thread (rule 2.20). */
async function clearDir(dir: string): Promise<void> {
  for (const name of await readdir(/*turbopackIgnore: true*/ dir).catch(() => [] as string[])) await removeTree(path.join(/*turbopackIgnore: true*/ dir, name));
}

/* ---------- the kit, offered as a tree is ---------- */

/**
 * A directory's plain files, flat, as a ustar archive (`plainTar`): how a
 * record run's pod is given afk's kit (AFK-3519), which its `tree`
 * container unpacks as it unpacks a candidate's tree.
 */
export async function kitArchive(dir: string): Promise<Buffer> {
  const files: { name: string; data: Buffer; mtimeMs: number }[] = [];
  for (const name of (await readdir(/*turbopackIgnore: true*/ dir)).sort()) {
    const full = path.join(/*turbopackIgnore: true*/ dir, name);
    const st = await stat(/*turbopackIgnore: true*/ full);
    if (!st.isFile() || Buffer.byteLength(name) > 99) continue;
    const fh = await open(full, "r");
    try {
      files.push({ name, data: await fh.readFile(), mtimeMs: st.mtimeMs });
    } finally {
      await fh.close();
    }
  }
  return plainTar(files);
}
