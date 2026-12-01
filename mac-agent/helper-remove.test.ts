import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The root helper's delete and reset (AFK-2298), with every command it runs
 * stubbed: nothing of a lease user goes while a process of it lives, since
 * its untrusted code could swap the home's directories under root's walk.
 */


type Answer = { out?: string; code?: number };
const calls: { file: string; args: string[] }[] = [];
let answerOf: (file: string, args: string[]) => Answer = () => ({ out: "" });

vi.mock("node:child_process", async (actual) => ({
  ...(await actual<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => {
    calls.push({ file, args });
    const a = answerOf(file, args);
    queueMicrotask(() => (a.code ? cb(Object.assign(new Error(`exit ${a.code}`), { code: a.code }), "", "") : cb(null, a.out ?? "", "")));
    return { stdin: { end() {} } };
  },
}));

// The helper reads where its ledger is as it loads, so it is imported once that is set.
const state = { dir: mkdtempSync(path.join(tmpdir(), "afk-helper-state-")) };
process.env.AFK_MAC_HELPER_STATE = state.dir;
const { answer } = await import("./helper.mts");

const NAME = "afk-lease-600";
const ledger = () => JSON.parse(readFileSync(path.join(state.dir, "ledger.json"), "utf8"));
const ran = (file: string) => calls.filter((c) => c.file === file);

/** pgrep lists the uid until the nth look, then says 1, "no process matched"; never, where n is Infinity. */
function survivesUntil(n: number, other: Partial<Record<string, Answer>> = {}) {
  let looks = 0;
  answerOf = (file) => {
    if (file === "/usr/bin/pgrep") return ++looks >= n ? { code: 1 } : { out: "4242\n4243\n" };
    if (file === "/usr/bin/dscl") return other.dscl ?? { code: 56 };
    return other[path.basename(file)] ?? { out: "" };
  };
}

async function settle<T>(p: Promise<T>): Promise<T> {
  const caught = p.catch((e: Error) => e);
  await vi.advanceTimersByTimeAsync(10_000);
  const r = await caught;
  if (r instanceof Error) throw r;
  return r;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  calls.length = 0;
  mkdirSync(state.dir, { recursive: true });
  writeFileSync(path.join(state.dir, "ledger.json"), JSON.stringify({ next: 601, users: { [NAME]: { uid: 600, createdAt: "2026-10-24T00:00:00.000Z" } } }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(state.dir, { recursive: true, force: true }));

describe("deleting a lease user", () => {
  it("refuses while pgrep still lists the uid: nothing walked, removed or unfenced, and the user stays in the ledger", async () => {
    survivesUntil(Infinity);
    await expect(settle(answer({ verb: "delete", name: NAME }))).rejects.toThrow(/afk-lease-600 still runs pids 4242 4243/);
    // pkill went again on every look, not once.
    expect(ran("/usr/bin/pkill").length).toBe(20);
    for (const f of ["/usr/bin/find", "/usr/sbin/sysadminctl", "/usr/bin/dscl", "/sbin/pfctl"]) expect(ran(f)).toEqual([]);
    expect(ledger().users[NAME]).toMatchObject({ uid: 600 });
  });

  it("refuses where pgrep fails rather than saying no process matched", async () => {
    answerOf = (file) => (file === "/usr/bin/pgrep" ? { code: 3 } : { out: "" });
    await expect(settle(answer({ verb: "delete", name: NAME }))).rejects.toThrow(/processes pgrep would not list/);
    expect(ran("/sbin/pfctl")).toEqual([]);
    expect(ledger().users[NAME]).toBeTruthy();
  });

  it("goes on once a later pkill has caught what forked past the first", async () => {
    survivesUntil(3);
    expect(await settle(answer({ verb: "delete", name: NAME }))).toEqual({ deleted: true });
    expect(ran("/usr/bin/pkill").length).toBe(3);
    expect(ran("/sbin/pfctl")[0]?.args).toEqual(["-a", `com.apple/${NAME}`, "-F", "all"]);
    expect(ledger().users[NAME]).toBeUndefined();
  });
});

describe("resetting a lease user", () => {
  it("fails while its processes live, so the agent can stop leasing it", async () => {
    survivesUntil(Infinity);
    await expect(settle(answer({ verb: "reset", name: NAME }))).rejects.toThrow(/still runs/);
    survivesUntil(1);
    expect(await settle(answer({ verb: "reset", name: NAME }))).toEqual({ reset: true });
  });
});
