import { z } from "zod";
import { holdJob, jobReport, sessionJob, stopJob, submitBuild, type BuildRequest } from "../mac-service/session-jobs";
import { outsideCall } from "../call-via";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * Builds and tests on afk's Mac service (AFK-646): a session never runs
 * xcodebuild itself. Each is a job the coordinator places on a Mac with a
 * free build slot; the Mac fetches the commit from afk's remote, runs the
 * steps the session names, then xcodebuild (or `swift test`), with
 * DerivedData kept warm per slot. Shaped after XcodeBuildMCP's
 * `build_sim` / `test_sim`.
 */

const buildShape = {
  repo: z.string().min(1).max(200).describe("One of your product's repos, by name"),
  ref: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("A commit, or a branch on afk's remote: main (the default), or your own s/<ref>/<branch> once pushed"),
  steps: z
    .array(z.string().min(1).max(2000))
    .max(20)
    .optional()
    .describe("Shell commands run in the checkout first, in order, e.g. pnpm install --frozen-lockfile, (cd shell/ios && xcodegen generate)"),
  project: z.string().min(1).max(500).optional().describe("An .xcodeproj, relative to the repo"),
  workspace: z.string().min(1).max(500).optional().describe("An .xcworkspace, relative to the repo"),
  scheme: z.string().min(1).max(200).optional(),
  configuration: z.string().min(1).max(100).optional().describe("Debug unless named"),
  sdk: z.string().min(1).max(100).optional().describe("iphonesimulator unless named"),
  destination: z.string().min(1).max(300).optional(),
  extra_args: z.array(z.string().min(1).max(500)).max(30).optional().describe("More xcodebuild arguments"),
  xcode: z.string().min(1).max(30).optional().describe("The Xcode to build with, e.g. 27 or 26.3; unnamed, the Mac's default one"),
};

const signingShape = {
  signing: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
    .optional()
    .describe("A device build's development signing: the working credential that holds it, by variable name (e.g. DEV_SIGNING). Makes the build iphoneos for generic/platform=iOS unless you name sdk and destination"),
};

type BuildArgs = Omit<BuildRequest, "extraArgs" | "swiftPackage"> & { extra_args?: string[]; swift_package?: string };

const request = (a: BuildArgs): BuildRequest => ({
  ...a,
  extraArgs: a.extra_args,
  swiftPackage: a.swift_package,
});

export function macTools(productId: string, sessionId: string): HarnessTool[] {
  return [
    defTool(
      "mac_build",
      "Build one of your product's repos for the iOS simulator at a commit, on afk's Mac service: never run xcodebuild yourself. The Mac fetches `ref` from afk's remote (push your branch first to build your own work), runs your `steps` in the checkout, then `xcodebuild build` with your scheme. The call blocks while it queues and runs, up to 20 minutes, then hands back the job to wait on with mac_job. The answer has the log's tail and, when done, the scheme's own .app (for a UI test bundle, the runner) and the bundle id; install it on a leased simulator with install_app, or fetch it (`node mac.mjs fetch <job> app <dir>`). The app's path is on the Mac that built it, not yours. A build no Mac in the pool can take (an Xcode nobody has) is refused at once, and the refusal lists what the pool has. A build that names no `xcode` runs with the Mac's default Xcode, the one selected on it, and a newer one added beside it changes nothing until you name it. For a physical till, build for the device with `signing` naming the working credential that holds the product's development signing: the Mac imports it into a keychain of the build's own and deletes it when the build ends, so no Mac stores an identity and you never hold it; then install_app on your till lease.",
      { ...buildShape, ...signingShape },
      async (args) => {
        const job = await outsideCall(() => submitBuild("build", sessionId, productId, request(args as BuildArgs)));
        return JSON.stringify(await jobReport((await holdJob(job.id)) ?? job));
      },
    ),
    defTool(
      "mac_test",
      "Run tests at a commit on afk's Mac service: `xcodebuild build-for-testing` then `test-without-building` with your scheme and destination, or `swift test` in the Swift package you name. As mac_build: fetched from afk's remote, the Mac's default Xcode unless `xcode` names one, `steps` first, held up to 20 minutes, then a job for mac_job. `env` is the run's environment, which reaches the test runner as TEST_RUNNER_<NAME> is passed (an XCUITest reads it from ProcessInfo and can hand it to the app it launches). A server you run reaches the tests wherever their Mac is: name the port it listens on in `reach`, and the Mac listens for it where the job runs (its own loopback, or the host's side of a VM's bridge) and tells the job that address as `SESSION_HOST`, so `env` takes `http://${SESSION_HOST}:${SESSION_PORT_<port>}` (both filled in on the Mac), never 127.0.0.1 or localhost:<port>, which a job in a VM can't reach the server on. The run stores a result bundle: the answer's `xcresult` is where to fetch it, a .tar.gz, with your runner token as the bearer (`node mac.mjs fetch <job> xcresult <dir>`).",
      {
        ...buildShape,
        swift_package: z.string().min(1).max(500).optional().describe("A Swift package directory, relative to the repo, to run swift test in"),
        env: z.record(z.string(), z.string().max(8192)).optional().describe("The run's environment, given to the test runner, e.g. {\"SYNC_URL\": \"http://…\"}"),
        reach: z
          .array(z.number().int().min(1).max(65535))
          .max(8)
          .optional()
          .describe("Ports on your machine the run reaches, e.g. [5190] for a server you started: name them in env as http://${SESSION_HOST}:${SESSION_PORT_5190}"),
      },
      async (args) => {
        const job = await outsideCall(() => submitBuild("test", sessionId, productId, request(args as BuildArgs)));
        return JSON.stringify(await jobReport((await holdJob(job.id)) ?? job));
      },
    ),
    defTool(
      "mac_job",
      "One of your Mac service jobs (a build, a test or a simulator lease): the state, the place in line while queued, the tail of the log and the result. A build's or test's whole log is on its Mac for two days: `wholeLog` is where to fetch it (`node mac.mjs fetch <job> log <dir>`). Waits for it to finish, up to 20 minutes, unless `wait: false`; `stop: true` gives it up (a queued one leaves the queue, a running one is stopped).",
      {
        job: z.string().min(1).max(100),
        wait: z.boolean().optional(),
        stop: z.boolean().optional(),
        log_lines: z.number().int().min(1).max(2000).optional().describe("How many lines of the log's tail (60)"),
      },
      async ({ job, wait, stop, log_lines }) => {
        let found = await sessionJob(sessionId, job);
        if (stop) found = (await stopJob(found.id)) ?? found;
        else if (wait !== false) found = (await holdJob(found.id)) ?? found;
        return JSON.stringify(await jobReport(found, log_lines));
      },
    ),
  ];
}
