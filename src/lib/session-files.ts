import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { liveLink, type RunnerLink } from "./runner-link";
import { POD_FILES_DIR, SESSION_FILE_NAME } from "./runner-protocol";
import { sessionSecretsDir } from "./session-secrets";

/**
 * A file a tool mints for a session while it runs (AFK-3581), such as a
 * throwaway's kubeconfig: the Security standard's AFK-3527 has it reach the
 * session as a file of mode 600, and never on argv, in an environment
 * variable or in a tool's reply. The tool's reply names only the path these
 * hand back.
 *
 * Kept on the hub under the session's secrets dir at `files/<name>`, mode
 * 600: where the session runs on afk's own machine that is the file it
 * reads, and in a cell it is what a revive's boot carries into its next pod
 * (`pod-boot.ts`). A session in a pod is also handed it on its runner's
 * inbox, which reaches only that session's pod, through its cell agent's
 * forwarder, with that session's own token; its runner writes it under
 * {@link POD_FILES_DIR}. Both go when the session does: the secrets dir with
 * its end (`endSessionSecrets`), and the pod's in-memory copy with its pod.
 *
 * Only afk's server writes one, and only for a session it is serving now:
 * no route takes a session's file from outside.
 */

/** The most a session's file may be: a kubeconfig is a few KB, and a credential at most 256 KB. */
export const SESSION_FILE_MAX_BYTES = 256 * 1024;

/** How long a pod's runner has to answer before the put is refused; its next poll is at most 25 s off. */
const ANSWER_MS = 60_000;

export type SessionFileResult = { path: string } | { refused: string };

/** Where the hub keeps a session's files. */
export function sessionFilesDir(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ sessionSecretsDir(sessionId), "files");
}

/** What a session's runner is told, swapped in tests. */
interface Deps {
  link: (sessionId: string) => Pick<RunnerLink, "pull" | "putFile"> | undefined;
  answerMs: number;
  /** Where a pod's runner writes it, as `podBoot` names it. */
  podDir: string;
}
const DEPS: Deps = { link: liveLink, answerMs: ANSWER_MS, podDir: POD_FILES_DIR };
const deps: Deps = { ...DEPS };

export function setSessionFileDeps(over: Partial<Deps> | null): void {
  Object.assign(deps, over ?? DEPS);
}

/**
 * Hand `sessionId` the file `name`, replacing any it holds by that name.
 * Answers the path the session reads it at, or why not: a session this
 * server isn't serving, a runner that has gone, or a pod's runner that
 * refused it, didn't answer, or is from before this route. A refused file is
 * not kept, so nothing reaches a later boot that the session was told it
 * doesn't have.
 */
export async function putSessionFile(sessionId: string, name: string, content: string): Promise<SessionFileResult> {
  if (!SESSION_FILE_NAME.test(name)) return { refused: "a session's file is named by one plain path segment" };
  if (Buffer.byteLength(content, "utf8") > SESSION_FILE_MAX_BYTES) return { refused: "that is larger than a credential file should be (256 KB)" };
  const link = deps.link(sessionId);
  if (!link) return { refused: "afk isn't serving that session here, so it hands it no file" };
  const kept = await keep(sessionId, name, content);
  if (!link.pull) return { path: kept };
  const told = await answered(link, name, content);
  if (told.path === path.join(/*turbopackIgnore: true*/ deps.podDir, name)) return { path: told.path };
  await rm(kept, { force: true });
  return { refused: `the runner in its pod didn't write it: ${told.error ?? `it answered ${JSON.stringify(told)}`}` };
}

/**
 * Take a session's file back: removed here, and from its pod where it runs
 * in one. True where its pod said so, or it runs on afk's own machine; false
 * where its pod didn't answer, which keeps the copy it holds until it goes.
 */
export async function withdrawSessionFile(sessionId: string, name: string): Promise<boolean> {
  if (!SESSION_FILE_NAME.test(name)) return false;
  await rm(path.join(/*turbopackIgnore: true*/ sessionFilesDir(sessionId), name), { force: true });
  const link = deps.link(sessionId);
  if (!link?.pull) return true;
  return !(await answered(link, name, null)).error;
}

/** The hub's copy, written beside and renamed over, mode 600 in a dir of 700, off the thread (AFK-14253). */
async function keep(sessionId: string, name: string, content: string): Promise<string> {
  const dir = sessionFilesDir(sessionId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const at = path.join(/*turbopackIgnore: true*/ dir, name);
  const beside = path.join(/*turbopackIgnore: true*/ dir, `.${name}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`);
  await writeFile(beside, content, { mode: 0o600, flag: "wx" });
  await chmod(beside, 0o600);
  await rename(beside, at);
  return at;
}

/** A pod's runner's answer to a file, or why there was none. */
async function answered(link: Pick<RunnerLink, "putFile">, name: string, content: string | null): Promise<{ path?: string; error?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: "its runner didn't answer" }), deps.answerMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([link.putFile(name, content).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })), late]);
  } finally {
    clearTimeout(timer);
  }
}
