import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { afkReadsOf } from "@/lib/store/bound/reach";
import { createSession } from "@/lib/store/bound/sessions";
import { makeRules } from "../redaction";
import { HUB_LOG_REFUSAL, hubLogTools, logHubRead, NO_PREVIOUS, type HubLogToolDeps } from "./hub-log";
import type { TextTool } from "../harness-tool";

/**
 * read_hub_log (AFK-4064): product afk's sessions alone read the hub's log,
 * and every call is recorded, refused ones too.
 */

const platformSlug = process.env.AFK_HISTORY_PLATFORM;
let n = 0;

afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

function tool(productId: string, sessionId: string) {
  const record = vi.fn<HubLogToolDeps["record"]>(async () => {});
  const deps: HubLogToolDeps = {
    pods: async () => [{ pod: "afk-hub-a", role: "leader" }],
    pgPods: async () => [],
    read: async () => `2026-10-31T15:00:01Z {"module":"ready-sweep","msg":"the ready sweep could not start AFK-1"}`,
    previous: async () => "",
    rules: async () => makeRules([]),
    people: async () => [],
    record,
    logRead: logHubRead,
  };
  const [t] = hubLogTools({ productId, sessionId }, deps);
  return { run: (args: object) => (t as TextTool).run(args as never), record };
}

async function aBoard() {
  const devs = await createClient(`Devs ${(n += 1)}`);
  const other = await createClient(`Other ${n}`);
  const platform = await createProduct(`Platform ${n}`, { clientId: devs.id });
  const theirs = await createProduct(`Theirs ${n}`, { clientId: other.id });
  process.env.AFK_HISTORY_PLATFORM = platform.slug;
  const ours = await createSession("product", platform.id, "afk's exploration");
  const theirSession = await createSession("product", theirs.id, "their exploration");
  return { devs, other, platform, theirs, ours, theirSession };
}

describe("read_hub_log", () => {
  it("serves product afk's session, records the call against it, and lists it in every other client's log of afk's reads", async () => {
    const b = await aBoard();
    const { run, record } = tool(b.platform.id, b.ours.id);
    const got = JSON.parse(await run({ grep: "ready-sweep", minutes: 60 }));
    expect(got.lines).toEqual([`2026-10-31T15:00:01Z leader afk-hub-a {"module":"ready-sweep","msg":"the ready sweep could not start AFK-1"}`]);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: b.ours.id, sql: 'read_hub_log {"grep":"ready-sweep","minutes":60}', rows: 1, error: null }),
    );
    expect((await afkReadsOf(b.other.id)).map((r) => [r.kind, r.what, r.detail])).toEqual([
      ["history", "Read the hub's log, which names every client's work", 'read_hub_log {"grep":"ready-sweep","minutes":60}'],
    ]);
    expect(await afkReadsOf(b.devs.id)).toEqual([]);
  });

  it("refuses another product's session, saying the hub's log is afk's own sessions' alone, and records the refusal", async () => {
    const b = await aBoard();
    const { run, record } = tool(b.theirs.id, b.theirSession.id);
    await expect(run({})).rejects.toThrow(`read_hub_log: ${HUB_LOG_REFUSAL}`);
    expect(HUB_LOG_REFUSAL).toMatch(/read only by afk's own sessions/);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ sessionId: b.theirSession.id, rows: 0, error: HUB_LOG_REFUSAL }));
    expect(await afkReadsOf(b.devs.id)).toEqual([]);
  });

  it("takes the cluster's answer for a container that never restarted as no previous lines, and nothing else (AFK-6145)", () => {
    // As cells/kube.ts words a 400 on pods/log?previous=true.
    expect(NO_PREVIOUS.test(`GET /api/v1/namespaces/afk/pods/afk-hub-a/log?previous=true: the cluster's API answered 400 previous terminated container "afk" in pod "afk-hub-a" not found`)).toBe(true);
    expect(NO_PREVIOUS.test("GET /api/v1/namespaces/afk/pods/afk-hub-a/log: the cluster's API answered 403 pods \"afk-hub-a\" is forbidden")).toBe(false);
  });
});
