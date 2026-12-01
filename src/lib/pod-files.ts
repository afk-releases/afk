/**
 * A session's mid-session files in its pod (AFK-3581): what a tool minted
 * for it while it runs, such as a throwaway's kubeconfig, which reaches it
 * as a file of mode 600 and never in a reply (the Security standard's
 * AFK-3527). The hub hands one over on the runner's inbox (`/file`); the
 * runner writes it here, as the pod's own user, who is its CLI's. Node's
 * own modules only, and only erasable TypeScript: the runner imports it
 * with node's type stripping.
 */
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SESSION_FILE_NAME, type RunnerFile, type RunnerFileReply } from "./runner-protocol.ts";

/**
 * Write or remove one file under `dir`. Refused where its name is not one
 * plain segment, or where what stands at its path is not a file of its own:
 * written beside it and renamed over it, so a link put there is replaced
 * rather than followed, and a reader never sees half of it.
 */
export function writePodFile(dir: string, file: RunnerFile): RunnerFileReply {
  if (typeof file?.name !== "string" || !SESSION_FILE_NAME.test(file.name)) {
    return { error: "a session's file is named by one plain path segment" };
  }
  if (file.content !== null && typeof file.content !== "string") return { error: "a session's file is text, or null to remove it" };
  const at = path.join(/*turbopackIgnore: true*/ dir, file.name);
  if (path.dirname(at) !== dir) return { error: "that path leaves the session's files dir" };
  if (file.content === null) {
    rmSync(at, { force: true });
    return { path: at };
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(/*turbopackIgnore: true*/ dir).isSymbolicLink()) return { error: "the session's files dir is a link" };
  const beside = path.join(/*turbopackIgnore: true*/ dir, `.${file.name}.${process.pid}.${Date.now()}`);
  try {
    writeFileSync(beside, file.content, { mode: 0o600, flag: "wx" });
    // The mode a umask may have narrowed or a file put there widened.
    chmodSync(beside, 0o600);
    renameSync(beside, at);
  } catch (e) {
    rmSync(beside, { force: true });
    return { error: `it could not be written: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { path: at };
}
