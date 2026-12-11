import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PREPARED_ENV, prepareKubeApi, UNPREPARED_ENV } from "./kube-api.fixture.ts";

/**
 * The `kube` project's global setup (AFK-13947): one server's etcd data directory, prepared once a run under the
 * run's own TMPDIR, that every file's server starts from a copy of, as `PREPARED_ENV` names it to the workers. A
 * prepare that fails aborts nothing: it names why in `UNPREPARED_ENV`, and each file's `startKubeApi` throws it, so
 * every kube case fails rather than skips, and a run of the other projects beside it goes on.
 */
export default async function setup(): Promise<() => void> {
  const dir = mkdtempSync(path.join(tmpdir(), "kube-api-prepared-"));
  try {
    await prepareKubeApi(path.join(dir, "etcd"));
    process.env[PREPARED_ENV] = path.join(dir, "etcd");
  } catch (e) {
    process.env[UNPREPARED_ENV] = (e as Error).message;
  }
  return () => rmSync(dir, { recursive: true, force: true });
}
