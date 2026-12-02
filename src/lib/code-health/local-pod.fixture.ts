import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Check } from "../checks";
import type { ReadOutcome } from "../check-place/shared";
import { removeTree } from "../remove-tree";

/**
 * A reading's pod, run on this machine for the suite (AFK-10364): the tree
 * the hub offered is archived out of `gitDir` into a fresh /work, as the
 * cell's tree container unpacks it, and the check's own command runs with
 * /work in place of the pod's, from the temp dir.
 */
export async function runLocally(gitDir: string, tree: string, check: Pick<Check, "run" | "report">): Promise<ReadOutcome> {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-health-pod-"));
  try {
    execFileSync("sh", ["-c", `git archive --format=tar "$1" | tar -x -C "$2"`, "sh", tree, dir], { cwd: gitDir });
    const command = check.run!.replaceAll("/work/", `${dir}/`).replace("cd /tmp", `cd ${JSON.stringify(tmpdir())}`);
    const r = spawnSync("sh", ["-c", command], { cwd: tmpdir(), encoding: "utf8" });
    const at = path.join(dir, check.report!);
    const output = `${r.stdout}${r.stderr}`;
    const report = existsSync(at) ? { text: readFileSync(at, "utf8") } : { missing: `the check wrote no report at ${check.report}` };
    return r.status === 0 ? { state: "passed", output, report } : { state: "failed", output, report, exitCode: r.status ?? undefined };
  } finally {
    await removeTree(dir);
  }
}
