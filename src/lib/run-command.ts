import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { promisify } from "node:util";

/**
 * A command run to its end, for the lander and the places its checks run
 * (AFK-1101): what it printed, and whether it exited 0. Never throws.
 */

const exec = promisify(execFile);

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export async function run(cmd: string, args: string[], cwd?: string, env?: Record<string, string>, timeout = 300_000): Promise<RunResult> {
  try {
    const { stdout, stderr } = await exec(cmd, args, {
      cwd,
      timeout,
      maxBuffer: CHILD_OUTPUT_BYTES,
      env: env ? ({ ...process.env, ...env } as NodeJS.ProcessEnv) : process.env,
    }).catch(rethrowNamed);
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    return { ok: false, stdout: (err.stdout ?? "").trim(), stderr: (err.stderr || err.message).trim() };
  }
}

/** git's stdout, throwing on a non-zero exit. */
export async function git(args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
  const r = await run("git", args, cwd, env);
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout;
}
