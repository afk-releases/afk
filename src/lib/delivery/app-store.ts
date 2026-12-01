import type { ChangeItem } from "../domain/declared-tools";
import type { AppStoreTargetSpec } from "../domain/releases";
import { awaitJob, stopJob, submit } from "../mac-service/coordinator";
import { JOB_ENDED, type MacJob } from "../mac-service/types";
import { repoDirName } from "../repo-path";
import { api, appId, newestBuild, setAscFetchForTests, type Build } from "./app-store-api";
import { NeverRan, type DeliveryContext, type TargetAdapter } from "./types";

/**
 * TestFlight, as a delivery (AFK-645, P19 and P28 of AFK-634's plan): an
 * `app-store` target. The workshop builds the version; App Store Connect is
 * the delivered side, reached only with its own key.
 *
 * - **Evaluate** reads App Store Connect: the app by its bundle id and the
 *   newest build it has. The change set is one line, that build to the next
 *   build number, of the version's commit; the number is pinned.
 * - **Execute** archives the version on afk's Mac service at that number,
 *   signed with the target's distribution identity, which the job's Mac
 *   fetches for that job alone and deletes when it ends, so no Mac keeps an
 *   identity. It exports for App Store Connect and uploads with the
 *   target's key, or with `upload: false` only validates and uploads
 *   nothing (how AFK-645 proved it; the first real upload was a client Do's).
 * - **Verify** reads App Store Connect again until it has processed that
 *   build (VALID), since an upload's exit code is not the effect.
 */

/** How long an archive may run on the Mac service, from when a Mac takes its job (AFK-8886). */
export const ARCHIVE_MS = 60 * 60_000;
/** How long an archive's job may wait in the Mac service's line for a Mac to take it: as long as an archive ahead of it could hold the Mac, and half an hour more. */
export const ARCHIVE_ROOM_MS = ARCHIVE_MS + 30 * 60_000;
/** How long App Store Connect may take to process an upload. */
const PROCESSING_MS = 45 * 60_000;

let sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The suite's App Store Connect, and a clock that does not wait. */
export function setAppStoreForTests(f: typeof fetch | null, wait?: (ms: number) => Promise<unknown>): void {
  setAscFetchForTests(f);
  sleep = wait ? async (ms) => void (await wait(ms)) : (ms) => new Promise((r) => setTimeout(r, ms));
}

function specOf(ctx: DeliveryContext): AppStoreTargetSpec {
  if (ctx.target.spec.kind !== "app-store") throw new Error(`${ctx.target.name} is not an App Store target`);
  return ctx.target.spec;
}

/** The build number after this one: CFBundleVersion's last part, plus one. */
export function nextBuildNumber(current: string | null): string {
  if (!current) return "1";
  const parts = current.split(".");
  const last = Number(parts.at(-1));
  if (!Number.isInteger(last)) throw new Error(`the newest build's number, ${current}, is not one afk can count on from`);
  return [...parts.slice(0, -1), String(last + 1)].join(".");
}

function item(spec: AppStoreTargetSpec, ctx: DeliveryContext, newest: Build | null, next: string): ChangeItem {
  return {
    adapter: "testflight",
    what: spec.bundleId,
    where: "App Store Connect",
    from: newest ? `build ${newest.attributes.version}` : null,
    to: `build ${next} of ${ctx.version.slice(0, 7)}${spec.upload ? "" : " (validated only, not uploaded)"}`,
    detail: [
      `archived from ${spec.repo} (${spec.scheme}, ${spec.configuration}) on afk's Mac service`,
      `signed with ${spec.identity}, fetched for that job alone and deleted after`,
    ],
  };
}

/**
 * An archive's job held to its end (AFK-8886): first in the Mac service's
 * line until a Mac takes it, within {@link ARCHIVE_ROOM_MS}, then for
 * {@link ARCHIVE_MS} counted from when the Mac took it (`startedAt`), so a
 * wait in the line never spends the archive's own time. One no Mac took
 * ends the delivery `interrupted` ({@link NeverRan}), never `failed`. The job once it is
 * done; a job still live as the step ends, however it ends, is stopped, so
 * it never holds a Mac for a delivery that has moved on.
 */
async function archived(id: string): Promise<MacJob> {
  let live = true;
  try {
    const taken = await awaitJob(id, (j) => j.state !== "queued", ARCHIVE_ROOM_MS);
    if (taken?.state === "queued") throw new NeverRan(`no Mac took the archive job ${id} within ${ARCHIVE_ROOM_MS / 60_000} minutes, so nothing ran; deliver again`);
    const ran = taken?.startedAt ? Date.now() - Date.parse(taken.startedAt) : 0;
    const ended = taken && !JOB_ENDED.has(taken.state) ? await awaitJob(id, (j) => JOB_ENDED.has(j.state), Math.max(0, ARCHIVE_MS - ran)) : taken;
    if (ended && JOB_ENDED.has(ended.state)) live = false;
    if (!ended || ended.state !== "done") {
      const why = ended?.error ?? (ended ? `it was still ${ended.state} ${ARCHIVE_MS / 60_000} minutes after a Mac took it` : "it is gone");
      const tail = ended?.log?.split("\n").slice(-30).join("\n") ?? "";
      throw new Error(`the archive job ${id} did not finish: ${why}${tail ? `\n${tail}` : ""}`);
    }
    return ended;
  } finally {
    if (live) await stopJob(id).catch(() => {});
  }
}

export const appStoreTarget: TargetAdapter = {
  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const a = await api(spec);
    const app = await appId(a, spec);
    const newest = await newestBuild(a, app);
    // A target that moved (another upload) counts on from where it is now,
    // so the text differs and the delivery is evaluated afresh.
    const next = nextBuildNumber(newest?.attributes.version ?? null);
    void recheck;
    ctx.log(`App Store Connect: ${spec.bundleId} is app ${app}; newest build ${newest?.attributes.version ?? "none"}`);
    return { items: [item(spec, ctx, newest, next)], pins: { app, buildNumber: next } };
  },

  async execute(ctx, judged) {
    const spec = specOf(ctx);
    const buildNumber = judged.pins.buildNumber;
    if (!buildNumber) throw new Error("the judged change set pins no build number");
    const repo = ctx.product.repos.find((r) => r.name === spec.repo);
    if (!repo) throw new Error(`${ctx.product.name} has no repo ${spec.repo}`);
    const name = repoDirName(repo.name);
    const job = await submit({
      kind: "build",
      sessionId: null,
      label: `TestFlight · ${spec.bundleId} build ${buildNumber}${spec.upload ? "" : " (validate)"}`,
      needs: spec.xcode ? { xcode: spec.xcode } : {},
      spec: {
        repo: { slug: ctx.product.slug, name, remotePath: `/git/${ctx.product.slug}/${name}.git` },
        ref: ctx.version,
        steps: spec.steps,
        project: spec.project,
        workspace: spec.workspace,
        scheme: spec.scheme,
        configuration: spec.configuration,
        sdk: "iphoneos",
        destination: "generic/platform=iOS",
        swiftPackage: null,
        extraArgs: [],
        signing: { source: "delivery", identity: spec.identity, ascKey: spec.apiKey, ...(spec.files ? { files: spec.files } : {}) },
        archive: { buildNumber, upload: spec.upload },
      },
    });
    ctx.log(`archiving on afk's Mac service as job ${job.id}`);
    const result = (await archived(job.id)).result ?? {};
    if (spec.upload ? result.uploaded !== true : result.validated !== true) throw new Error(`the archive job ${job.id} says it was not ${spec.upload ? "uploaded" : "validated"}`);
    ctx.log(`${spec.upload ? "uploaded" : "validated"} build ${buildNumber} (${String(result.version ?? "?")}), signed as ${String(result.signedAs ?? "?")}: ${String(result.said ?? "")}`);
  },

  async verify(ctx, judged) {
    const spec = specOf(ctx);
    if (!spec.upload) return;
    const a = await api(spec);
    const want = judged.pins.buildNumber;
    const until = Date.now() + PROCESSING_MS;
    for (;;) {
      const res = await a<{ data: Build[] }>(`/v1/builds?filter[app]=${judged.pins.app}&filter[version]=${encodeURIComponent(want)}&limit=1&fields[builds]=version,processingState`);
      const state = res.data[0]?.attributes.processingState ?? null;
      if (state === "VALID") return void ctx.log(`App Store Connect processed build ${want}: VALID`);
      if (state === "FAILED" || state === "INVALID") throw new Error(`App Store Connect processed build ${want} as ${state}`);
      if (Date.now() > until) throw new Error(`App Store Connect has not processed build ${want} in ${PROCESSING_MS / 60_000} minutes (${state ?? "not listed yet"})`);
      await sleep(30_000);
    }
  },
};
