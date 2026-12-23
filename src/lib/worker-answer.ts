import { Worker } from "node:worker_threads";

/**
 * A worker thread's one answer (AFK-14849, from the doc anchors check's
 * worker, AFK-12957): `module` started under an old-generation heap of
 * `heapMb`, and a young generation of `youngMb` where it names one, with
 * `data`, its first message read by `read`, which throws on a message
 * saying it failed, and the worker ended exactly once: at its answer, its
 * error or exit, or at `signal`. The gates before a Verify round that read
 * a change off the server's thread run their workers through it.
 */
export function workerAnswer<T>(module: string, o: { data: unknown; heapMb: number; youngMb?: number; signal: AbortSignal; read: (message: unknown) => T }): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    const w = new Worker(module, {
      workerData: o.data,
      resourceLimits: { maxOldGenerationSizeMb: o.heapMb, ...(o.youngMb === undefined ? {} : { maxYoungGenerationSizeMb: o.youngMb }) },
      // The worker's .ts imports, under a package.json with no "type", print a warning on each start; it says nothing a reader needs.
      execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"],
    });
    const end = (f: () => void) => {
      if (done) return;
      done = true;
      o.signal.removeEventListener("abort", stop);
      w.terminate().catch(() => {});
      f();
    };
    const stop = () => end(() => reject(new Error("past its bound")));
    o.signal.addEventListener("abort", stop);
    w.on("message", (m: unknown) =>
      end(() => {
        try {
          resolve(o.read(m));
        } catch (e) {
          reject(e);
        }
      }),
    );
    w.on("error", (e: Error) => end(() => reject(e)));
    w.on("exit", (code) => end(() => reject(new Error(`the worker exited ${code} before it answered`))));
  });
}
