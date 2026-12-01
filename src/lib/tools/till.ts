import { z } from "zod";
import { outsideCall } from "../call-via";
import { holdJob, jobReport } from "../mac-service/session-jobs";
import { closeTill, onTill, poolTills, requestTill, tillScreenshot } from "../mac-service/tills";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * Physical tills (AFK-645): iPhones and iPads paired with one of afk's Macs,
 * leased from the Mac service as printers are (`mac-service/tills.ts`). A
 * session never runs `devicectl` or `xcodebuild` itself: it builds with
 * development signing it never holds (`mac_build` with `signing`), installs
 * through `install_app`, launches and terminates through `till`, and sees
 * the screen as a still. Taps stay with a person at the venue.
 */
export function tillTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "open_till",
      "Lease a physical till (an iPhone or iPad paired with one of afk's Macs), so you can install a device build on it (install_app), launch and terminate apps and see the screen (till); never run devicectl yourself. Name it with `till`, or leave it out where the pool has only one. The lease is yours alone until you close it or your session ends, and it shows in your session's screens as a still that refreshes; nobody taps it but a person holding it. While another session holds it the call blocks, up to 20 minutes, then hands back a job to wait on with mac_job; a till no Mac has paired, or one that serves another client, is refused at once, and the refusal lists the tills that serve yours.",
      { till: z.string().min(1).max(200).optional().describe("The till's name, as the Macs card shows it") },
      async ({ till }) => {
        const job = await outsideCall(() => requestTill(sessionId, till));
        const held = (await holdJob(job.id)) ?? job;
        if (held.state === "queued") {
          return JSON.stringify({ ...(await jobReport(held)), note: "Another session holds this till. Call mac_job with this job to keep waiting." });
        }
        return JSON.stringify({
          ...(await jobReport(held)),
          note: "Yours, and in your session's screens. Build for it with mac_build and `signing`, put the build on it with install_app, then till launch.",
        });
      },
    ),
    defTool(
      "till",
      "Act on a till you leased with open_till (your newest unless `lease` is named), through the Mac it is paired with: `launch` an app by bundle id (terminating one already running), `terminate` it, list what is `apps` installed (or one, by bundle id), or take a `screenshot`, which comes back as a path to a PNG you can read. A locked till refuses a launch, and one whose display is asleep shows black: someone at the till unlocks it (Auto-Lock set to Never keeps it awake). Taps are a person's.",
      {
        op: z.enum(["launch", "terminate", "apps", "screenshot"]),
        bundle_id: z.string().min(1).max(200).optional().describe("The app's bundle id, e.g. com.example.till"),
        lease: z.string().min(1).max(100).optional().describe("The lease open_till returned"),
      },
      async ({ op, bundle_id, lease }) =>
        JSON.stringify(op === "screenshot" ? await tillScreenshot(sessionId, lease) : await onTill(sessionId, { lease, op, bundleId: bundle_id })),
    ),
    defTool(
      "close_till",
      "Give back a till lease, so the next session in line gets it. What is installed on it stays. Without `lease`, every till you hold or wait for.",
      { lease: z.string().min(1).max(100).optional().describe("The lease open_till returned") },
      async ({ lease }) => {
        const closed = await closeTill(sessionId, lease);
        return JSON.stringify(closed.length > 0 ? { closed } : { closed: [], note: "you hold no till", tills: await poolTills(sessionId) });
      },
    ),
  ];
}
