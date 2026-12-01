/**
 * A session's mise tools, kept apart by the architecture they were installed
 * for (AFK-5535). A session's `MISE_DATA_DIR` is on its own disk
 * (`pod-boot.ts`), which goes with it when its pod is remade on a node of
 * another architecture, as Dev Squad's cell moves its sessions from arm64 to
 * x86. mise counts a tool already in its data dir as installed, whatever it
 * was built for, so a moved session would run an arm64 Node on x86 and
 * `mise install` would never replace it. The hub writes the boot without
 * knowing the node its pod lands on, so the runner, which runs there, moves
 * the data dir, and the shims that head `PATH`, into a folder of the pod's
 * own architecture. Pure: the runner hands it the boot's env and
 * `process.arch`.
 */
export function miseForArch(env: Record<string, string>, arch: string): Record<string, string> {
  const dir = env.MISE_DATA_DIR?.replace(/\/+$/, "");
  if (!dir || !arch) return env;
  const own = `${dir}/${arch}`;
  const shims = `${dir}/shims`;
  const out: Record<string, string> = { ...env, MISE_DATA_DIR: own };
  if (env.PATH) out.PATH = env.PATH.split(":").map((p) => (p === shims ? `${own}/shims` : p)).join(":");
  return out;
}
