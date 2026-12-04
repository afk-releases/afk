import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * Two Mac runs of one commit with no landing behind them (AFK-12847): each
 * fetches a ref of its own into afk's remote, and neither's clean-up takes
 * the other's. afk's remote is modelled as the set of its refs; a job finds
 * its ref there when a Mac takes it, as the Mac agent's fetch does, and
 * fails in the agent's words where it is gone.
 */

const refs = new Set<string>();
const deleted: string[] = [];
const requests = new Map<string, string>();
const reached: string[] = [];
// The second job is taken only once the first run has ended, as one Mac taking them in turn does.
let firstEnded: Promise<unknown> = Promise.resolve();
let jobs = 0;
// Where set, the ref is gone from afk's remote by the time a Mac takes the job.
let gone = false;

vi.mock("../mac-service/session-jobs", () => ({
  submitBuild: async (_kind: string, _session: string, _product: string, request: { ref: string }) => {
    const id = `job-${++jobs}`;
    requests.set(id, request.ref);
    return { id, kind: "test", state: "queued", result: null, log: null, error: null };
  },
  holdJobTaken: async (id: string) => {
    if (id === "job-2") await firstEnded;
    if (gone) refs.clear();
    const ref = requests.get(id)!;
    if (!refs.has(`refs/heads/${ref}`)) return { id, kind: "test", state: "failed", result: null, log: null, error: `${ref} is not on afk's remote for acme/app: push it first` };
    reached.push(id);
    return { id, kind: "test", state: "done", result: {}, log: null, error: null };
  },
  holdJob: async () => null,
  stopJob: async () => {},
}));
vi.mock("../mac-service/files", () => ({ fetchJobFile: async () => { throw new Error("nothing kept"); } }));
vi.mock("../store/bound/macs", () => ({ getMacJob: async () => null }));
vi.mock("../run-command", () => ({
  git: async (args: string[]) => {
    const spec = args.find((a) => a.startsWith("+"));
    if (args[0] === "fetch" && spec) refs.add(spec.slice(spec.indexOf(":") + 1));
    return "";
  },
  run: async (_cmd: string, args: string[]) => {
    if (args[0] === "update-ref" && args[1] === "-d") {
      deleted.push(args[2]);
      refs.delete(args[2]);
    }
    return "";
  },
}));

const { runMacCheck } = await import("./mac");

const root = mkdtempSync(path.join(tmpdir(), "afk-mac-refs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const JOURNEYS = parseChecks(`checks:
  sim:
    where: mac
    mac: { kind: journey, scheme: App, project: ios/App.xcodeproj, device: iPhone 17, steps: [make] }
    run: node e2e/journeys.mjs
`).checks[0];

const ctx = { product: { id: "p1", slug: "acme", name: "Acme", repos: [] }, repo: { name: "app" }, clone: "/c", bare: "/b", sha: "c0ffee00c0ffee00", mainSha: "m", landingId: null, sessionId: null, trigger: "schedule", shell: {} } as unknown as CheckContext;
const spec = { test: { file: "e2e/till.spec.ts", name: "a price reaches the till" }, browser: null, simulator: "Till · iPhone 17" };

beforeEach(() => {
  refs.clear();
  deleted.length = 0;
  requests.clear();
  reached.length = 0;
  jobs = 0;
  gone = false;
});

/** Two runs of one commit, the second's job taken only once the first has ended. */
async function overlapping(record: boolean) {
  const opts = (n: number) => (record ? { record: { into: path.join(root, `${record}-${n}`), spec } } : {});
  const first = runMacCheck(ctx, JOURNEYS, null, undefined, opts(1));
  firstEnded = first;
  const second = runMacCheck(ctx, JOURNEYS, null, undefined, opts(2));
  return await Promise.all([first, second]);
}

describe("Mac runs of one commit with no landing (AFK-12847)", () => {
  it("lets two overlapping recordings each reach their job, each clearing only the ref it fetched", async () => {
    const [, second] = await overlapping(true);
    expect(reached).toEqual(["job-1", "job-2"]);
    expect(new Set(requests.values()).size).toBe(2);
    expect(deleted).toEqual([`refs/heads/${requests.get("job-1")}`, `refs/heads/${requests.get("job-2")}`]);
    expect(refs.size).toBe(0);
    expect(second.output).not.toContain("is not on afk's remote");
  });

  it("lets two overlapping scheduled checks each reach their job, each clearing only the ref it fetched", async () => {
    const [first, second] = await overlapping(false);
    expect(reached).toEqual(["job-1", "job-2"]);
    expect([first.state, second.state]).toEqual(["passed", "passed"]);
    expect(deleted).toEqual([`refs/heads/${requests.get("job-1")}`, `refs/heads/${requests.get("job-2")}`]);
    expect(refs.size).toBe(0);
  });

  it("names a job's missing ref on the last [afk] line, the one a recording keeps as its cause", async () => {
    gone = true;
    const out = await runMacCheck(ctx, JOURNEYS, null, undefined, { record: { into: path.join(root, "gone"), spec } });
    const ref = requests.get("job-1")!;
    expect(out.recording).toBeNull();
    expect(out.output.split("\n").filter((l) => l.startsWith("[afk]")).at(-1)).toBe(`[afk] the Mac kept no composed recording of the run, as its job ended: ${ref} is not on afk's remote for acme/app: push it first`);
  });
});
