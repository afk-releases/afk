import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { standInsAllowed } from "./afk-tools/types";
import type { RepoRead } from "./connections/types";
import { gitIncludeEnv } from "./git-remote";
import { LOOPBACK_HOST, sshCommand } from "./git-hosts";
import { SECRETS_DIR } from "./repo-path";

/**
 * Git against a code host a connection reaches: the read-only mirror's
 * fetches (AFK-2651) and a Git over HTTPS connection's check (AFK-9786).
 * Only https leaves afk, plain http only to a loopback host (a fixture an
 * Admin at All clients named), ssh only for a deploy key's read
 * (AFK-10066), and file too where stand-ins play, for the test adapter's
 * local repos. No credential helper or prompt is asked, the header goes in
 * a mode-600 file the environment includes by path, never argv, the
 * environment or the URL, and the read's own config (redirects off, the
 * address it was checked at) goes as `-c` pairs. A deploy key goes the
 * same way: the key and the pinned known_hosts line as mode-600 files, and
 * the ssh that names them, trusting nothing else, as `core.sshCommand` in
 * the included config. Every file goes once the call ends. They are made,
 * written and removed through `node:fs/promises`: on a hub SECRETS_DIR is on
 * the replicas' shared volume, where a new leader's first calls wait seconds
 * (AFK-14252).
 */

const exec = promisify(execFile);

/** A host that is this machine, as git-hosts.ts decides it (AFK-9811): re-exported for the code hosts' readers. */
export { LOOPBACK_HOST };

/** Whether a URL is plain HTTP to this machine. */
export function loopbackHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && LOOPBACK_HOST.test(u.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

/** Where a fetch runs bounded: its address space in KiB on Linux, and git's own bounds. */
export interface UpstreamBound {
  memoryKb: number;
  config: readonly string[];
}

export async function gitUpstream(args: string[], cwd: string, read: RepoRead, timeoutMs: number, bound: UpstreamBound | null = null): Promise<string> {
  const files: string[] = [];
  const protocols = ["https", ...(loopbackHttp(read.url) ? ["http"] : []), ...(read.ssh ? ["ssh"] : []), ...(standInsAllowed() ? ["file"] : [])];
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: protocols.join(":") };
  try {
    if (read.header || read.ssh) {
      const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "mirror");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const stem = path.join(/*turbopackIgnore: true*/ dir, randomBytes(8).toString("hex"));
      const put = async (file: string, text: string) => {
        files.push(file);
        await writeFile(file, text, { mode: 0o600 });
        await chmod(file, 0o600);
      };
      let config = "";
      if (read.header) config += `[http ${JSON.stringify(read.url)}]\n\textraHeader = ${read.header}\n`;
      if (read.ssh) {
        await put(`${stem}.key`, read.ssh.privateKey);
        await put(`${stem}.known_hosts`, read.ssh.knownHosts);
        const ssh = sshCommand(`${stem}.key`, `${stem}.known_hosts`, read.ssh.type, { host: read.ssh.host, address: read.ssh.address });
        config += `[core]\n\tsshCommand = "${ssh.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\n`;
        // Either would win over core.sshCommand, and no prompt may ask for a passphrase.
        delete env.GIT_SSH_COMMAND;
        delete env.GIT_SSH;
        Object.assign(env, { GIT_ASKPASS: "", SSH_ASKPASS: "" });
      }
      await put(`${stem}.gitconfig`, config);
      Object.assign(env, gitIncludeEnv(`${stem}.gitconfig`, env));
    }
    // A fetch runs inside its bound on Linux, where the hub's server does; elsewhere (a Mac's dev server) unbounded.
    const limit = bound && process.platform === "linux" ? `ulimit -v ${bound.memoryKb} || exit 125; ` : "";
    const config = [...(bound?.config ?? []), ...(read.config ?? [])].flatMap((kv) => ["-c", kv]);
    const { stdout } = await exec("/bin/sh", ["-c", `${limit}exec git "$@"`, "git", "-c", "credential.helper=", ...config, ...args], {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: CHILD_OUTPUT_BYTES,
    }).catch(rethrowNamed);
    return stdout.trim();
  } finally {
    await Promise.all(files.map((f) => rm(f, { force: true })));
  }
}
