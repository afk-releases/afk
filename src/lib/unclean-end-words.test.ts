import { afterEach, describe, expect, it, vi } from "vitest";
import { upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { uncleanServerBefore, writeServerReading } from "@/lib/store/bound/server-readings";
import type { ServerReadingWrite } from "@/lib/store/server-readings";
import type { InboxItem } from "./domain/activity";
import { addressOf } from "./inbox-address";
import { inboxPushTick, WINDOW_MS, type InboxPushWorld } from "./inbox-push";
import { LOCAL_SAMPLE_NODE } from "./node-disk-words";
import { keepUncleanEnds, UNCLEAN_MS, uncleanEndsKept, uncleanEndsListed } from "./server-readings";
import { EVERYTHING } from "./sight";
import { uncleanEndAlert } from "./unclean-end-words";

// AFK-10712. A client's installation hears nothing of afk's server ending
// in its pod, since only an ops manager hears the hub_server source; where
// none does, the Admins' Inbox lists the restarts of the last hour.

const GiB = 2 ** 30;
const T0 = new Date("2026-11-26T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const min = (m: number) => m * 60_000;
const day = (n: number) => n * 24 * 3_600_000;
const hourOf = (d: Date) => new Date(Math.floor(d.getTime() / 3_600_000) * 3_600_000).toISOString();

const g = globalThis as unknown as { __afkUncleanEnds?: unknown };
afterEach(() => {
  delete g.__afkUncleanEnds;
  vi.unstubAllEnvs();
});

/** One process's write in its pod at `when`, started at `started`, with the ends it found. */
const write = (pod: string, holder: string, started: Date, when: Date, o: Partial<ServerReadingWrite> = {}): ServerReadingWrite => ({
  hour: hourOf(when),
  holder,
  role: "hub",
  pod,
  version: "test",
  started: started.toISOString(),
  readAt: when.toISOString(),
  rssBytes: GiB,
  rssPeak: GiB,
  heapBytes: 0.5 * GiB,
  heapPeak: 0.5 * GiB,
  heapLimit: 2 * GiB,
  cgBytes: 1.5 * GiB,
  cgPeak: 1.5 * GiB,
  cgMax: 4 * GiB,
  gitChildren: 0,
  gitChildrenPeak: 0,
  leaseFailures: 0,
  leaseFailedAt: null,
  leaseError: null,
  ...o,
});

/** A process starting in `pod` at `when`, reading the one before it there as the server does at its first write. */
async function start(pod: string, holder: string, when: Date): Promise<void> {
  const unclean = await uncleanServerBefore(pod, holder);
  await writeServerReading(write(pod, holder, when, when, { unclean }));
}

/** No product with its ops manager on: a client's installation, the local sample among them. */
async function noOpsManager(): Promise<void> {
  for (const p of await listProducts("active")) await setProductRole(p.id, "ops_manager", false);
}

/** A push world whose Inbox is the restarts' item alone, every push recorded. */
function world(now: () => Date) {
  const notify = vi.fn(async (_push: { title: string; body: string; url: string; tag: string; keys: string[] }, _people?: readonly string[] | null) => 1);
  const w: InboxPushWorld = {
    read: async () => ({ items: [uncleanEndAlert(uncleanEndsKept(), now())].filter((i): i is InboxItem => i !== null) }),
    watched: () => false,
    notify,
    close: async () => {},
    sightOf: async () => EVERYTHING,
  };
  return { notify, w };
}

describe("the Admins' item for afk's server restarting in its pod (AFK-10712)", () => {
  it("lists two restarts in a pod as one item, pushed once, and drops it an hour after the last", async () => {
    await noOpsManager();
    vi.stubEnv("NODE_NAME", LOCAL_SAMPLE_NODE);
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    let now = at(0);
    const { notify, w } = world(() => now);
    const tick = async (t: Date) => {
      now = t;
      await keepUncleanEnds(t);
      await inboxPushTick(w, t);
    };
    // The record's first tick takes what stands as seen: start it before anything ends.
    await start(pod, `${pod}/1/a`, at(0));
    await writeServerReading(write(pod, `${pod}/1/a`, at(0), at(min(4)), { heapBytes: 1.8 * GiB, cgBytes: 3.2 * GiB }));
    await tick(at(min(4)));
    expect(uncleanEndAlert(uncleanEndsKept(), at(min(4)))).toBeNull();

    // The first end: a/1 wrote no stop mark, and b/2 starts in the same pod.
    await start(pod, `${pod}/2/b`, at(min(5)));
    await tick(at(min(5)));
    await tick(at(min(5) + WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0].keys).toEqual(["alert:unclean-end"]);

    // The second, within the hour: the same item, counting two, with no second push.
    await writeServerReading(write(pod, `${pod}/2/b`, at(min(5)), at(min(19)), { heapBytes: 1.9 * GiB, heapLimit: 2 * GiB, cgBytes: 3.9 * GiB }));
    await start(pod, `${pod}/3/c`, at(min(20)));
    await tick(at(min(20)));
    await tick(at(min(20) + WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();

    const item = uncleanEndAlert(uncleanEndsKept(), at(min(21)))!;
    expect(item).toMatchObject({
      key: "alert:unclean-end",
      kind: "alert",
      product: null,
      client: null,
      title: "afk's server restarted twice in the last hour",
      subject: "Server restarted twice",
      snippet: "The last at 2026-11-26 10:20 UTC.",
      at: at(min(5)).toISOString(),
    });
    // An alert about the machine: the installation's Admins, at All clients.
    expect(addressOf(item, {})).toEqual({ kind: "admins", scope: { kind: "all" } });
    const body = item.alert!.body;
    expect(body[0]).toBe(`afk's server restarted twice in the last hour, inside its pod ${pod}: the last restart at 2026-11-26 10:20 UTC. While each restart runs, the board answers 503.`);
    // What the ended process last wrote: its working set and its heap, from its own last row.
    expect(body[1]).toBe("The process before the last restart last wrote its readings at 2026-11-26 10:19 UTC, with a working set of 3.90 GB of its 4.00 GB limit and a heap of 1.90 GB of 2.00 GB.");
    // On the local sample, its own context; the codes read.
    expect(body[2]).toContain("`kubectl --context kind-afk-local -n afk get pods ");
    expect(body[2]).toContain("lastState.terminated.exitCode");
    expect(body[2]).toContain("139 is a segfault, 137 a kill at the memory limit");
    expect(body[2]).toContain(`\`kubectl --context kind-afk-local -n afk describe pod ${pod}\``);
    expect(body.join("\n")).not.toMatch(/crash(ed|es)? /);
    expect(body[3]).toBe("This leaves the Inbox an hour after the last restart, at 2026-11-26 11:20 UTC, unless another comes.");

    // Listed until an hour after the last end, and gone then.
    await tick(at(min(20) + UNCLEAN_MS - 1_000));
    expect(uncleanEndsListed(uncleanEndsKept(), now)).toBe(true);
    expect(uncleanEndAlert(uncleanEndsKept(), now)!.title).toBe("afk's server restarted once in the last hour");
    await tick(at(min(20) + UNCLEAN_MS));
    expect(uncleanEndAlert(uncleanEndsKept(), now)).toBeNull();
    expect(notify).toHaveBeenCalledOnce();
  });

  it("says why the process before the last restart exited, where it left a note, and nothing of a note where it left none (AFK-13589)", async () => {
    await noOpsManager();
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    const fenced = `${pod}/1/a`;
    await writeServerReading(write(pod, fenced, at(day(4)), at(day(4))));
    // The next process carries the note its holder left onto the end it found, as `writeServerReadings` does.
    const exitNote = { cause: "unrenewed", reason: "the lease has not been renewed for 10 s", at: at(day(4) + min(1)).toISOString() };
    const unclean = { ...(await uncleanServerBefore(pod, `${pod}/2/b`))!, exitNote };
    await writeServerReading(write(pod, `${pod}/2/b`, at(day(4) + min(2)), at(day(4) + min(2)), { unclean }));
    const body = uncleanEndAlert(await keepUncleanEnds(at(day(4) + min(3))), at(day(4) + min(3)))!.alert!.body;
    expect(body).toContain("It left a note as it exited at 2026-11-30 10:01 UTC: it lost its lease (unrenewed): the lease has not been renewed for 10 s.");

    await start(pod, `${pod}/3/c`, at(day(4) + min(4)));
    const next = uncleanEndAlert(await keepUncleanEnds(at(day(4) + min(5))), at(day(4) + min(5)))!.alert!.body;
    expect(next.join("\n")).not.toContain("left a note");
  });

  it("names any hub's namespace off the local sample", async () => {
    await noOpsManager();
    vi.stubEnv("NODE_NAME", "aks-system-0");
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await start(pod, `${pod}/1/a`, at(day(1)));
    await start(pod, `${pod}/2/b`, at(day(1) + min(1)));
    await keepUncleanEnds(at(day(1) + min(2)));
    const body = uncleanEndAlert(uncleanEndsKept(), at(day(1) + min(2)))!.alert!.body;
    expect(body[2]).toContain("`kubectl -n <the hub's namespace> get pods ");
    expect(body[2]).not.toContain("kind-afk-local");
  });

  it("says the exit the restarted server read from its pod, in place of how to read it (AFK-6322)", async () => {
    await noOpsManager();
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await start(pod, `${pod}/1/a`, at(day(5)));
    const unclean = await uncleanServerBefore(pod, `${pod}/2/b`);
    const terminated = { exitCode: 137, reason: "OOMKilled", signal: null, finishedAt: at(day(5) + min(1)).toISOString() };
    await writeServerReading(write(pod, `${pod}/2/b`, at(day(5) + min(1)), at(day(5) + min(1)), { unclean: { ...unclean!, terminated, lastLines: ["a line the item never shows"] } }));
    await keepUncleanEnds(at(day(5) + min(2)));
    const body = uncleanEndAlert(uncleanEndsKept(), at(day(5) + min(2)))!.alert!.body;
    expect(body[2]).toBe("The container ended at 2026-12-01 10:01:00 UTC with exit code 137, Kubernetes's reason OOMKilled. 139 is a segfault, 137 a kill at the memory limit (OOMKilled), and 1 a crash or a leader that lost the lease.");
    expect(body.join(" ")).not.toContain("a line the item never shows");
  });

  it("lists nothing for an upgrade, whose new pod has no process before it", async () => {
    await noOpsManager();
    const old = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await start(old, `${old}/1/a`, at(day(2)));
    const next = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await start(next, `${next}/1/a`, at(day(2) + min(10)));
    const k = await keepUncleanEnds(at(day(2) + min(11)));
    expect(k.ends.filter((e) => e.pod === next || e.pod === old)).toEqual([]);
  });

  it("lists nothing where an ops manager hears the source, as on afk's own hub", async () => {
    await noOpsManager();
    const pod = `afk-hub-${Math.random().toString(36).slice(2)}`;
    await start(pod, `${pod}/1/a`, at(day(3)));
    await start(pod, `${pod}/2/b`, at(day(3) + min(1)));
    expect(uncleanEndAlert(await keepUncleanEnds(at(day(3) + min(2))), at(day(3) + min(2)))).not.toBeNull();
    const afk = await createProduct(`afk ${Math.random()}`);
    await upsertAlertSource({ productId: afk.id, kind: "hub_server", label: "The hub's server processes" });
    await setProductRole(afk.id, "ops_manager", true);
    const k = await keepUncleanEnds(at(day(3) + min(2)));
    expect(k.heard).toBe(true);
    expect(k.ends.length).toBeGreaterThan(0);
    expect(uncleanEndAlert(k, at(day(3) + min(2)))).toBeNull();
  });
});
