import { z } from "zod";
import { installBuild } from "../mac-service/session-jobs";
import { onSimulator, simScreenshotFile } from "../mac-service/sim-ops";
import { ensureScreen } from "../screens";
import { closeSimulator, openSimulator, takeLostLeases } from "../simulators";
import { openPageRelay } from "../sim-relay";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `open_simulator` (AFK-611), now a lease from the Mac service (AFK-646): the
 * coordinator places it on a Mac with a free simulator slot, whose agent
 * clones the device the session names, or makes one of a type, boots it with
 * no Simulator.app, and starts its companion; it shows in the session's
 * screens and every `idb` call reaches it. AFK-605 settled that the session
 * names its device: afk owns the device's life, the product what is on it.
 * `close_simulator` gives a lease back, and `install_app` puts a build from
 * `mac_build` on one.
 */

export const OPEN_SIMULATOR_DESCRIPTION =
  "Lease an iOS simulator from afk's Mac service, booted and shown in your session's screens. This is how a session gets a simulator; never `open -a Simulator`, never boot a shared one. Name a device to clone with `from` (a udid or a name of a shut-down device on the Mac; a clone comes with the installed apps and their data), or a device type with `device_type` (\"iPhone 17\") for a fresh one, onto which you install your build (install_app). A fresh device is on the iOS of the default Xcode there, or the newest that runs its type where that one can't, unless `runtime` names another (\"iOS 27\"); a device you already have, or a `from`, on another iOS than the one named is refused, and the answer's `runtime` is the iOS you got. Your lease is yours until you close it or your session ends: a rest or a park gives it back and leaves the device on the Mac, and your first `idb` or `simctl` call after a revive leases it again with everything on it (as does calling this again, whatever you pass). Calling it again returns the device you have; `another: true` leases a second one beside it, with a screen of its own; `fresh: true` throws your newest away and starts over. While every simulator slot is taken the call blocks until one frees, up to 20 minutes, then hands back a job to wait on with mac_job; a device no Mac in the pool can make is refused at once. Once it is up, `idb` reaches your newest lease with no `--udid`, since your environment's IDB_COMPANION is relayed to it; `idb --companion <companion>` reaches any lease by the socket this returns, or `idb --companion /tmp/idb/afkd-<udid>.sock` by udid (`--udid` alone does not: IDB_COMPANION wins over it, so name the socket for any device but your newest), and `IDB_<NAME>=… idb launch <bundle id>` hands the app <NAME> in the app environment. `inspector` is a socket tunnelled to the simulator's web inspector (webinspectord), for a driver that attaches to web views there. With `appium: true` the lease also runs Appium (XCUITest) bound to the device: `appium` is the endpoint, reached with your session's runner token as the bearer (WebdriverIO's `headers`), and where it is a path alone (a session in a cell) it is on `$AFK_URL`; never start Appium yourself. Where the answer includes a `set` (the lease is on the Mac afk runs on), `xcrun simctl --set \"$AFK_SIM_SET\" …` reaches it too; elsewhere use idb or install_app. Recording a rehearsal, `page.afk.sim` finds it by udid. While the user has control of your screens, your `idb` and `simctl` calls wait until they hand back.";

export function simulatorTools(sessionId: string, productId: string): HarnessTool[] {
  return [
    defTool(
      "open_simulator",
      OPEN_SIMULATOR_DESCRIPTION,
      {
        from: z.string().min(1).max(200).optional().describe("A shut-down device on the Mac to clone, by udid or by name"),
        device_type: z.string().min(1).max(200).optional().describe("A device type for a fresh device, e.g. iPhone 17"),
        runtime: z.string().min(1).max(30).optional().describe("The iOS it must be on, e.g. iOS 27"),
        another: z.boolean().optional().describe("true: lease a second device beside the one you have, from `from` or `device_type`"),
        fresh: z.boolean().optional().describe("true: throw your newest device away and make a new one from `from` or `device_type`"),
        appium: z.boolean().optional().describe("true: the lease also runs Appium bound to the leased device, at the `appium` endpoint returned"),
      },
      async ({ from, device_type, runtime, another, fresh, appium }) => {
        if ((fresh || another) && !from && !device_type) throw new Error("name `from` or `device_type` to make the new one from");
        ensureScreen(sessionId);
        const sim = await openSimulator(sessionId, { from, deviceType: device_type, runtime, fresh, another, appium });
        // A lease its Mac ended since the session last looked (AFK-681).
        const gone = takeLostLeases(sessionId);
        const lost = gone ? { lost: gone } : {};
        if ("queued" in sim) {
          return JSON.stringify({
            ...lost,
            job: sim.job,
            state: "queued",
            line: sim.line,
            note: "Every simulator slot is still taken. Call mac_job with this job to keep waiting; it is on the Macs card in Settings meanwhile.",
          });
        }
        return JSON.stringify({
          ...lost,
          lease: sim.lease,
          udid: sim.udid,
          name: sim.name,
          runtime: sim.runtime,
          companion: sim.companion,
          inspector: sim.inspector,
          ...(sim.appium ? { appium: sim.appium } : {}),
          set: sim.set,
          kept: sim.kept,
          note: sim.kept
            ? "Your device from before, booted again with what it held. It is in your session's screens."
            : sim.set
              ? "Booted, and in your session's screens. idb reaches it as it is; simctl needs --set \"$AFK_SIM_SET\"."
              : "Booted on another Mac, and in your session's screens. idb reaches it as it is, or with --companion; install builds with install_app.",
        });
      },
    ),
    defTool(
      "close_simulator",
      "Give back a simulator lease, so the slot goes to whoever is waiting. The device is shut down and left on the Mac for this session, unless `discard: true`. Without `lease`, your newest.",
      {
        lease: z.string().min(1).max(100).optional().describe("The lease open_simulator returned"),
        discard: z.boolean().optional().describe("true: delete the device rather than keep it"),
      },
      async ({ lease, discard }) => {
        const closed = await closeSimulator(sessionId, lease, { discard });
        return JSON.stringify(closed ? { closed: true } : { closed: false, note: "you have no such simulator up" });
      },
    ),
    defTool(
      "simulator",
      "Act on one of your leased simulators (your newest unless `lease` names a lease or a udid), through the Mac it runs on, with no `xcrun` of your own: `boot` it (it is booted when leased; this blocks until it is up), `openurl` a URL or deep link in it, take a `screenshot` (a path to a PNG you can read), `pbcopy` text to the clipboard or `pbpaste` what is on it, `add-root-cert` a certificate to the keychain of that simulator alone (`certificate`, PEM or DER as base64), or `privacy` `grant`/`revoke`/`reset` a `service` (photos, location, camera, contacts, all…, as `simctl privacy` names them) for an app by bundle id. A Do's `relay` opens Safari on it onto its own pinned copy (`to: \"copy\"`) or stg-hub under its standing staging lease (`to: \"stg-hub\"`), at `path`, as its driver, through a relay in its pod that the lease reaches on a port of its Mac: only on your one simulator lease up, and once relayed that lease's device is erased when it ends, a rest included, rather than kept. Record it with page.afk.sim or simrec.mjs; give it back, or delete it with `discard`, with close_simulator. A script does the same with `POST $AFK_URL/api/macs/jobs/<lease|udid>/sim` `{\"op\", …}`, or `node mac.mjs sim` (GET $AFK_URL/api/macs/mac.mjs; in a cell, with your session's token: `curl -H \"$(git config --get-urlmatch http.extraheader \"$AFK_URL/git/\")\" \"$AFK_URL/api/macs/mac.mjs\"`).",
      {
        op: z.enum(["boot", "openurl", "screenshot", "pbcopy", "pbpaste", "add-root-cert", "privacy", "relay"]),
        lease: z.string().min(1).max(100).optional().describe("The lease open_simulator returned, or the device udid"),
        url: z.string().min(1).max(4096).optional().describe("openurl: the URL, e.g. https://app.localhost or myapp://path"),
        text: z.string().max(1_000_000).optional().describe("pbcopy: the text to put on the clipboard"),
        certificate: z.string().min(1).max(100_000).optional().describe("add-root-cert: a PEM or DER certificate, as base64"),
        action: z.enum(["grant", "revoke", "reset"]).optional().describe("privacy: what to do"),
        service: z.string().min(1).max(40).optional().describe("privacy: the service, e.g. photos, location, camera, all"),
        bundle_id: z.string().min(1).max(200).optional().describe("privacy: the app's bundle id (reset without one resets every app)"),
        to: z.enum(["copy", "stg-hub"]).optional().describe("relay: your own pinned copy, or stg-hub under your staging lease"),
        path: z.string().min(1).max(2048).optional().describe("relay: the page to open there, a path such as /p/fixture/todos; / unless named"),
      },
      async ({ op, lease, url, text, certificate, action, service, bundle_id, to, path }) => {
        if (op === "relay") {
          if (!to) throw new Error("relay names `to`: copy or stg-hub");
          return JSON.stringify(await openPageRelay(sessionId, productId, { to, lease, path }));
        }
        return JSON.stringify(
          op === "screenshot"
            ? await simScreenshotFile(sessionId, lease)
            : await onSimulator(sessionId, lease, { op, url, text, certificate, action, service, bundleId: bundle_id }),
        );
      },
    ),
    defTool(
      "install_app",
      "Install the app a finished mac_build made onto one of your leased simulators (your newest unless `lease` is named), or onto a till you leased with open_till (name the lease; with no simulator up, your newest till), whichever Mac built it: the build's Mac sends it through afk to the lease's. Then launch it with `idb launch <bundle id>`, or on a till with `till` launch. A till takes only a device build signed with `signing`. A script does the same with `POST $AFK_URL/api/macs/jobs/<lease>/install` `{\"build\": <job>}`, or `node mac.mjs install` (GET $AFK_URL/api/macs/mac.mjs; in a cell, with your session's token: `curl -H \"$(git config --get-urlmatch http.extraheader \"$AFK_URL/git/\")\" \"$AFK_URL/api/macs/mac.mjs\"`).",
      {
        build: z.string().min(1).max(100).describe("The job mac_build returned"),
        lease: z.string().min(1).max(100).optional().describe("The lease open_simulator or open_till returned"),
      },
      async ({ build, lease }) => JSON.stringify(await installBuild(sessionId, build, lease)),
    ),
  ];
}
