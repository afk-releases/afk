import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, isOverrun, namedOverrun } from "../child-output";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { shellEnv } from "../shell-env";
import type { EksReach } from "../domain/releases";
import { eksKubeconfig } from "./eks";
import { isMinted, mintedStale, writeMinted, type MintedKubeconfig } from "./minted";
import { readDeliverySecret } from "./secrets";
import { removeTree } from "../remove-tree";

/** A command's outcome: whether it exited 0, its exit code, and stdout then stderr. */
export interface Ran {
  ok: boolean;
  code: number | null;
  out: string;
  stdout: string;
}

/**
 * The shell's environment for `run`, asked of the shell at most once a
 * minute and shared while a probe is on its way (AFK-1672). Each probe forks
 * a login shell for a second or so, and Releases' gates run git through here
 * once per range and pin on every look, which held afk's page for minutes. A
 * `.zshrc` edit reaches a delivery's commands within the minute.
 */
const SHELL_KEEP_MS = 60_000;
let shell: { at: number; env: Promise<Record<string, string>> } | null = null;

function runEnv(): Promise<Record<string, string>> {
  if (shell && Date.now() - shell.at < SHELL_KEEP_MS) return shell.env;
  const env = shellEnv().catch(() => ({ ...(process.env as Record<string, string>) }));
  shell = { at: Date.now(), env };
  return env;
}

/** The environment `run` gives a command, for one a delivery spawns and holds open itself (a port-forward). */
export const commandEnv = (): Promise<Record<string, string>> => runEnv();

/** What a delivery reads of a command's end: its exit, and its output with stderr after stdout. */
export function ranOf(err: (Error & { code?: unknown }) | null, stdout: string | undefined, stderr: string | undefined): Ran {
  const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
  const said = `${stdout ?? ""}${stderr ? `\n${stderr}` : ""}`.trim();
  // An overrun says so first, since what the command printed before it was stopped reads as a whole answer.
  const out = isOverrun(err) ? `${namedOverrun(err).message}${said ? `\n${said}` : ""}` : said;
  return { ok: !err, code, out: err && !out ? err.message : out, stdout: stdout ?? "" };
}

/**
 * Run a command for a delivery, in the user's shell environment (where
 * kubectl, helm, oras, argocd and az are). `env` is added to it, for a
 * credential handed to one command only. Never throws: a delivery reads
 * every exit, since `kubectl diff` exits 1 to say there is a difference.
 * A command starts in `cwd`, or in the system's temporary directory where
 * the caller names none (`cwd: undefined` included), never in the server's
 * own working directory: no caller acts on a path relative to it, and a
 * test's child started there holds the whole repo as a root (AFK-12981).
 */
export async function run(
  cmd: string,
  args: string[],
  opts: { input?: string | Buffer; cwd?: string; timeout?: number; env?: Record<string, string> } = {},
): Promise<Ran> {
  const env = await runEnv();
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { env: { ...env, ...opts.env } as NodeJS.ProcessEnv, cwd: opts.cwd ?? tmpdir(), timeout: opts.timeout ?? 15 * 60_000, maxBuffer: CHILD_OUTPUT_BYTES, encoding: "utf8" },
      (err, stdout, stderr) => {
        resolve(ranOf(err, stdout, stderr));
      },
    );
    if (opts.input !== undefined) {
      // A command that exits without reading its input (a refusal, an error) closes the pipe under us: its exit says what happened.
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input);
    }
  });
}

/** Run it, and throw with what it said where it fails. */
export async function must(cmd: string, args: string[], what: string, opts: Parameters<typeof run>[2] = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (!r.ok) throw new Error(`${what} failed: ${r.out.slice(-2000)}`);
  return r.stdout.trim();
}

/** The command a tool is run as: its `AFK_<NAME>` override (a test's stand-in), or itself. */
export function tool(name: "kubectl" | "helm" | "oras" | "argocd" | "az" | "git"): string {
  return process.env[`AFK_${name.toUpperCase()}`] ?? name;
}

/** A target's cluster as a delivery reaches it: its context, its credential, its EKS cluster, and its name for an EKS role session. */
export interface KubeReach {
  context: string;
  credential: string | null;
  eks?: EksReach | null;
  target?: string;
}

/**
 * Write the kubeconfig a target is delivered by into `dir`: built from EKS
 * where it is on EKS, over a token minted for its deliverer where its
 * credential names one (AFK-2443), else its credential's kubeconfig. Null
 * where it names neither, being reached by afk's own. `minted` collects a
 * minted one, which `kubeAs` mints again before a call once it runs low.
 */
async function writeKubeconfig(spec: KubeReach, dir: () => string, minted: Minted[]): Promise<string | null> {
  if (spec.eks) return await eksKubeconfig({ context: spec.context, credential: spec.credential, eks: spec.eks }, spec.target ?? "kube", dir());
  if (!spec.credential) return null;
  if (isMinted(spec.credential)) {
    const credential = spec.credential;
    const file = path.join(/*turbopackIgnore: true*/ dir(), "config");
    minted.push({ ...(await writeMinted(credential, spec.context, file)), again: () => writeMinted(credential, spec.context, file) });
    return file;
  }
  const c = await readDeliverySecret(spec.credential);
  const kubeconfig = c.kubeconfig ?? c.value;
  if (!kubeconfig) throw new Error(`the credential ${spec.credential} has no kubeconfig`);
  const file = path.join(/*turbopackIgnore: true*/ dir(), "config");
  writeFileSync(file, kubeconfig, { mode: 0o600 });
  return file;
}

/** A kubeconfig over a minted token, and how to mint it again in place. */
interface Minted extends MintedKubeconfig {
  again: () => Promise<MintedKubeconfig>;
}

/** Mint again each minted kubeconfig with too little left for a call to start on. */
async function keepFresh(minted: Minted[]): Promise<void> {
  for (const m of minted) if (mintedStale(m)) m.expiresAt = (await m.again()).expiresAt;
}

/** afk's own kubeconfig, as kubectl finds it with none named: KUBECONFIG's files, or ~/.kube/config. */
async function ownKubeconfig(): Promise<string[]> {
  const env = await runEnv();
  const files = (env.KUBECONFIG ?? "").split(path.delimiter).filter(Boolean);
  return files.length ? files : [path.join(/*turbopackIgnore: true*/ env.HOME || homedir(), ".kube", "config")];
}

/**
 * kubectl against a target's cluster: its context, and its kubeconfig where
 * the target names one as a credential, written for this call alone. `env`
 * hands the same kubeconfig to a command of the target's own as KUBECONFIG.
 * A target on EKS (AFK-2146) has its kubeconfig written from the cluster as
 * STS and EKS describe it now, its credential being an IAM key, as
 * `target`'s role session.
 *
 * `also` names other targets' clusters an install script reaches beside its
 * own (a helm target's alsoReach, AFK-2146): each one's kubeconfig is written
 * as that target is delivered, beside the target's own in the same directory,
 * and `scriptEnv` hands the script KUBECONFIG as the list of them, the
 * target's own first, which kubectl and helm merge and the script's
 * `--context` picks from. afk's own calls, `k` and whatever is handed `env`,
 * name the target's own kubeconfig alone. Every file goes with the directory
 * when `fn` ends, thrown or not. A minted deliverer's token (AFK-2443) is
 * minted again before a `k` call once it runs low; a command `fn` runs
 * itself keeps the one it starts with, which lasts the hour.
 */
export async function kubeAs<T>(
  spec: KubeReach & { also?: KubeReach[] },
  fn: (k: (args: string[], input?: string, timeout?: number, env?: Record<string, string>) => ReturnType<typeof run>, env: Record<string, string>, scriptEnv: Record<string, string>) => Promise<T>,
): Promise<T> {
  const temp: { dir: string | null } = { dir: null };
  const tempDir = () => (temp.dir ??= mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-kube-")));
  const base = ["--context", spec.context];
  const env: Record<string, string> = {};
  let scriptEnv = env;
  const minted: Minted[] = [];
  try {
    const own = await writeKubeconfig(spec, tempDir, minted);
    if (own) {
      base.unshift("--kubeconfig", own);
      env.KUBECONFIG = own;
    }
    if (spec.also?.length) {
      const files = own ? [own] : await ownKubeconfig();
      for (const [i, other] of spec.also.entries()) {
        const sub = () => {
          const d = path.join(/*turbopackIgnore: true*/ tempDir(), `also-${i}`);
          mkdirSync(d, { recursive: true, mode: 0o700 });
          return d;
        };
        const file = await writeKubeconfig(other, sub, minted);
        for (const f of file ? [file] : await ownKubeconfig()) if (!files.includes(f)) files.push(f);
      }
      scriptEnv = { ...env, KUBECONFIG: files.join(path.delimiter) };
    }
    const k = async (args: string[], input?: string, timeout?: number, extra?: Record<string, string>) => {
      await keepFresh(minted);
      return run(tool("kubectl"), [...base, ...args], { input, timeout: timeout ?? 11 * 60_000, env: extra });
    };
    return await fn(k, env, scriptEnv);
  } finally {
    if (temp.dir) await removeTree(temp.dir);
  }
}
