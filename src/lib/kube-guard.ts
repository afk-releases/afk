import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { AFK_HOME } from "./repo-path";

/**
 * No default kube context for a session on the Mac (AFK-1084).
 *
 * The Mac's `~/.kube/config` is the user's: its current context is whichever
 * one `az aks get-credentials` last made, on 16 Oct 2026 `afk-devsquad`, the
 * hub on AKS, signed in as the user. A session handed the login shell's
 * environment read that file too, so a `kubectl` or `helm` with no
 * `--context`, from any product's session, reached the hub with the user's
 * rights, and only the classifier stood in the way. Everything afk runs
 * names its context, and every product's policy says to.
 *
 * So a session's `KUBECONFIG` lists a guard file before the shell's own
 * (or `~/.kube/config` where the shell names none). kubectl and helm take
 * the current context from the first file that sets one, so the session's
 * default is `afk-no-default`, whose server is under `.invalid` and fails
 * at once; every context in the user's files still answers to `--context`.
 * The user's own shell, and afk's own deploys, keep the file as it is.
 *
 * The guard is read-only, since kubectl writes a new context, and a
 * `use-context`, into the first file listed: a session that tries either
 * gets "permission denied" rather than moving the default for every session
 * after it. A session handed a `KUBECONFIG` credential keeps it as given.
 */
export const NO_DEFAULT_CONTEXT = "afk-no-default";

const GUARD = `# afk's guard (AFK-1084): first in every session's KUBECONFIG, so a kubectl or
# helm that names no --context reaches nothing. Name the context you mean.
apiVersion: v1
kind: Config
current-context: ${NO_DEFAULT_CONTEXT}
contexts:
- name: ${NO_DEFAULT_CONTEXT}
  context:
    cluster: ${NO_DEFAULT_CONTEXT}
    user: ${NO_DEFAULT_CONTEXT}
clusters:
- name: ${NO_DEFAULT_CONTEXT}
  cluster:
    server: https://name-a-context.invalid
users:
- name: ${NO_DEFAULT_CONTEXT}
  user:
    token: none
`;

/** Writes the guard where it is missing or differs, read-only, and returns its path. */
export function kubeGuardFile(dir: string = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-kube") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "kube")): string {
  const file = path.join(/*turbopackIgnore: true*/ dir, "no-default-context.yaml");
  let current: string | null = null;
  try {
    current = readFileSync(/*turbopackIgnore: true*/ file, "utf8");
  } catch {}
  if (current !== GUARD) {
    mkdirSync(dir, { recursive: true });
    if (current !== null) chmodSync(file, 0o644);
    writeFileSync(file, GUARD, { mode: 0o444 });
    chmodSync(file, 0o444);
  }
  return file;
}

/**
 * The `KUBECONFIG` a session is spawned with: the guard, then the shell's
 * own list or `~/.kube/config`. Nothing where its job was handed a
 * `KUBECONFIG` credential, which stands as given.
 */
export function kubeGuardEnv(
  shell: Record<string, string | undefined>,
  credentials: Record<string, string>,
  dir?: string,
): Record<string, string> {
  if (credentials.KUBECONFIG) return {};
  const own = shell.KUBECONFIG || path.join(/*turbopackIgnore: true*/ shell.HOME || homedir(), ".kube", "config");
  return { KUBECONFIG: `${kubeGuardFile(dir)}${path.delimiter}${own}` };
}
