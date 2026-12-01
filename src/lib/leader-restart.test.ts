import { afterEach, describe, expect, it } from "vitest";
import { RENEW_MS, STANDBY_MS, TTL_MS, standForLeader, withdrawWithin, type Leadership, type LeaderWorld } from "./leader";
import { notServing } from "./leader-gate";
import { leaderEndpoints, namesAddress, publishLeader, withdrawLeader } from "./leader-slice";
import type { Kube } from "./cells/kube";

/*
 * A leader whose container restarts in its pod (AFK-5772): the new process
 * keeps the address the door's slice names, and must serve the door nothing
 * until it leads and has taken over. Two servers on one hand-turned clock,
 * one lease and a stand-in slice, with a door that sends each request to
 * whatever the slice names, as Envoy does.
 */

const SLICE = "afk-hub-leader";
const A = "10.244.0.1";
const B = "10.244.0.2";

afterEach(() => {
  delete process.env.AFK_LEADER_SLICE;
  delete process.env.POD_IP;
  delete process.env.AFK_CELLS_CERT_NAMESPACE;
});

/** The cluster's one slice, versioned as the API server versions it: a replace on a stale version is refused. */
function aSlice() {
  let obj: Record<string, unknown> = { metadata: { name: SLICE, resourceVersion: "1" }, ports: [{ name: "http", port: 2350 }], endpoints: [] };
  let refuseWrites = false;
  const kube: Kube = {
    get: async () => structuredClone(obj),
    create: async () => ({}),
    replace: async (_path, body) => {
      if (refuseWrites) throw new Error("forbidden");
      const next = body as Record<string, unknown> & { metadata: { resourceVersion: string } };
      const at = (obj.metadata as { resourceVersion: string }).resourceVersion;
      if (next.metadata.resourceVersion !== at) throw new Error("409 Conflict: the object has been modified");
      obj = { ...next, metadata: { ...next.metadata, resourceVersion: String(Number(at) + 1) } };
      return obj;
    },
    remove: async () => {},
  };
  const addresses = () => ((obj.endpoints as { addresses: string[] }[]) ?? []).flatMap((e) => e.addresses);
  return {
    kube,
    addresses,
    refuse: () => void (refuseWrites = true),
    set: (eps: unknown[]) => void (obj = { ...obj, endpoints: eps }),
  };
}

/** As this pod: the slice code reads its address from the environment, before its first await. */
function asPod<T>(ip: string, fn: () => Promise<T>): Promise<T> {
  process.env.AFK_LEADER_SLICE = SLICE;
  process.env.POD_IP = ip;
  process.env.AFK_CELLS_CERT_NAMESPACE = "afk";
  return fn();
}

/** One clock for every process, and one lease row in one store, which can go away as a switchover does. */
function aHub() {
  let now = 0;
  let timers: { at: number; every?: number; fn: () => void; owner: Server }[] = [];
  const lease = { holder: null as string | null, until: 0 };
  let storeAway = false;
  const slice = aSlice();
  const flush = () => new Promise((r) => setTimeout(r, 0));

  type Server = {
    name: string;
    ip: string;
    dead: boolean;
    wired: boolean;
    leadership: Leadership;
    exits: number[];
    adopted: string[];
    statusWrites: string[];
    polls: number;
  };
  const servers: Server[] = [];

  async function boot(name: string, ip: string, withdraw = true): Promise<Server> {
    const server = { name, ip, dead: false, wired: false, exits: [], adopted: [], statusWrites: [], polls: 0 } as unknown as Server;
    if (withdraw) await withdrawWithin(() => asPod(ip, () => withdrawLeader(slice.kube)), 2_000, () => {});
    const world: LeaderWorld = {
      take: async (holder, ttl) => {
        if (storeAway) throw new Error("write CONNECT_TIMEOUT afk-pg-rw.afk.svc:5432");
        if (lease.holder && lease.holder !== holder && lease.until > now) return false;
        lease.holder = holder;
        lease.until = now + ttl;
        return true;
      },
      release: async () => {},
      publish: () => asPod(ip, () => publishLeader(slice.kube)),
      exit: (code) => {
        server.exits.push(code);
        server.dead = true;
      },
      now: () => now,
      every: (ms, fn) => {
        const t = { at: now + ms, every: ms, fn, owner: server };
        timers.push(t);
        return { stop: () => void (timers = timers.filter((x) => x !== t)) };
      },
      after: (ms, fn) => void timers.push({ at: now + ms, fn, owner: server }),
      onTerm: () => {},
      log: () => {},
    };
    // As `instrumentation.ts`'s takeover loads `session-wire.ts`.
    server.leadership = standForLeader(world, { takeOver: async () => void (server.wired = true), lead: async () => {} }, name);
    servers.push(server);
    await flush();
    return server;
  }

  /** What a server does with what reached it: the gate first, then a hello's adoption or an agent's poll. */
  function serve(server: Server, what: "hello" | "poll", session: string): number {
    if (server.dead) return 0;
    if (notServing(server.leadership, true)) return 503;
    if (what === "poll") {
      server.polls++;
      return 200;
    }
    if (!server.wired) return 409;
    server.adopted.push(session);
    server.statusWrites.push(`${session} idle`);
    return 200;
  }

  /** The door: to the address the slice names, or 503 at once where it names nobody. */
  function door(what: "hello" | "poll", session = "s1"): { to: string | null; status: number } {
    const to = slice.addresses()[0] ?? null;
    const server = servers.filter((s) => s.ip === to && !s.dead).at(-1);
    return { to, status: server ? serve(server, what, session) : 503 };
  }

  return {
    slice,
    lease,
    boot,
    door,
    serve,
    away: (v: boolean) => void (storeAway = v),
    now: () => now,
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = timers.filter((t) => !t.owner.dead && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        if (next.every) next.at += next.every;
        else timers = timers.filter((t) => t !== next);
        next.fn();
        await flush();
        await flush();
      }
      now = until;
      await flush();
    },
  };
}

describe("a leader restarted in its pod (AFK-5772)", () => {
  /** A leads at A's address, B stands by; then afk-pg switches over for longer than the renewal bound and A's container restarts. */
  async function restartedLeader(withdraw: boolean) {
    const hub = aHub();
    const a = await hub.boot("a/1", A);
    await hub.advance(10);
    expect(a.leadership.serving()).toBe(true);
    expect(hub.slice.addresses()).toEqual([A]);
    const b = await hub.boot("b/1", B);
    expect(hub.door("hello").status).toBe(200);
    expect(a.adopted).toEqual(["s1"]);

    hub.away(true);
    await hub.advance(TTL_MS - RENEW_MS + 100);
    expect(a.exits).toEqual([1]);
    // The kubelet restarts the container at once, in the same pod.
    if (!withdraw) hub.slice.refuse();
    const a2 = await hub.boot("a/2", A, withdraw);
    return { hub, a2, b };
  }

  it("takes its address out of the slice at boot, so the door answers 503 at once until a leader publishes", async () => {
    const { hub, a2, b } = await restartedLeader(true);
    expect(hub.slice.addresses()).toEqual([]);
    const seen: number[] = [];
    for (let i = 0; i < 40; i++) {
      seen.push(hub.door(i % 2 ? "poll" : "hello", "s2").status);
      if (a2.leadership.serving() || b.leadership.serving()) break;
      if (i === 20) hub.away(false);
      await hub.advance(500);
    }
    expect(seen.length).toBeGreaterThan(20);
    expect(new Set(seen.slice(0, -1))).toEqual(new Set([503]));
    // Nothing before it led: no runner adopted, no status written, no poll answered.
    if (!a2.leadership.serving()) expect([a2.adopted, a2.statusWrites, a2.polls]).toEqual([[], [], 0]);
    await hub.advance(STANDBY_MS * 2);
    const leader = [a2, b].find((s) => s.leadership.serving())!;
    expect(hub.slice.addresses()).toEqual([leader.ip]);
    expect(hub.door("hello", "s2").status).toBe(200);
    expect(leader.adopted.at(-1)).toBe("s2");
  });

  it("turns the door's requests away while the slice still names it, where the slice can't be written", async () => {
    const { hub, a2 } = await restartedLeader(false);
    expect(hub.slice.addresses()).toEqual([A]);
    // The store is back, but A's row holds until its hold runs out, so a/2 stands by meanwhile.
    hub.away(false);
    const statuses: number[] = [];
    while (!a2.leadership.serving() && hub.now() < 60_000) {
      statuses.push(hub.door("hello", "s2").status, hub.door("poll").status);
      await hub.advance(250);
    }
    expect(statuses.length).toBeGreaterThan(4);
    expect(new Set(statuses)).toEqual(new Set([503]));
    expect([a2.adopted, a2.statusWrites, a2.polls]).toEqual([[], [], 0]);
  });

  it("serves the door only once its takeover has ended, never while it runs", async () => {
    let finish!: () => void;
    const held = standForLeader(
      {
        take: async () => true,
        release: async () => {},
        publish: async () => {},
        exit: () => {},
        now: () => 0,
        every: () => ({ stop() {} }),
        after: () => {},
        onTerm: () => {},
        log: () => {},
      },
      { takeOver: () => new Promise<void>((r) => (finish = r)), lead: async () => {} },
      "c/1",
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(held.leading()).toBe(true);
    expect(notServing(held, true)).toMatch(/taking over/);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(notServing(held, true)).toBeNull();
  });
});

describe("notServing (AFK-5772)", () => {
  const standing = (leading: boolean, serving: boolean): Leadership => ({ leading: () => leading, serving: () => serving, since: () => (leading ? 1 : null) });

  it("serves everything where the lease is off: a Mac, a tier, a copy", () => {
    expect(notServing(null, false)).toBeNull();
    expect(notServing(standing(false, false), false)).toBeNull();
  });

  it("with the lease on, serves only a leader whose takeover has ended", () => {
    expect(notServing(null, true)).toMatch(/standing by/);
    expect(notServing(standing(false, false), true)).toMatch(/standing by/);
    expect(notServing(standing(true, false), true)).toMatch(/taking over/);
    expect(notServing(standing(true, true), true)).toBeNull();
  });
});

describe("withdrawLeader (AFK-5772)", () => {
  it("takes this pod's address out where the slice names it, keeping the rest", async () => {
    const s = aSlice();
    s.set([...leaderEndpoints(A, "afk-hub-a", "afk"), ...leaderEndpoints(B, "afk-hub-b", "afk")]);
    expect(await asPod(A, () => withdrawLeader(s.kube))).toBe(true);
    expect(s.addresses()).toEqual([B]);
  });

  it("leaves a slice that names another pod alone", async () => {
    const s = aSlice();
    s.set(leaderEndpoints(B, null, "afk"));
    expect(await asPod(A, () => withdrawLeader(s.kube))).toBe(false);
    expect(s.addresses()).toEqual([B]);
    expect(namesAddress({ endpoints: leaderEndpoints(B, null, "afk") }, A)).toBe(false);
  });

  it("loses to a leader that wrote the slice since it was read", async () => {
    const s = aSlice();
    s.set(leaderEndpoints(A, null, "afk"));
    const racing: Kube = {
      ...s.kube,
      get: async (path) => {
        const read = await s.kube.get(path);
        // The new leader publishes between this read and the replace.
        await asPod(B, () => publishLeader(s.kube));
        process.env.POD_IP = A;
        return read;
      },
    };
    await expect(asPod(A, () => withdrawLeader(racing))).rejects.toThrow(/409/);
    expect(s.addresses()).toEqual([B]);
  });

  it("does nothing off a hub's cluster", async () => {
    const s = aSlice();
    s.set(leaderEndpoints(A, null, "afk"));
    expect(await withdrawLeader(s.kube)).toBe(false);
    expect(s.addresses()).toEqual([A]);
  });

  it("is bounded at boot: a slice that never answers holds the standby up by the bound alone, and a refusal is only logged", async () => {
    const said: string[] = [];
    const t0 = Date.now();
    await withdrawWithin(() => new Promise<boolean>(() => {}), 50, (l) => void said.push(l));
    expect(Date.now() - t0).toBeLessThan(1_000);
    await withdrawWithin(async () => {
      throw new Error("forbidden");
    }, 50, (l) => void said.push(l));
    expect(said).toEqual([expect.stringMatching(/wasn't read within/), expect.stringMatching(/could not be taken out of the door's slice: forbidden/)]);
  });
});
