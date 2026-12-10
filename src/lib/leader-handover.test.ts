import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAIN_CAP_MS, DRAIN_MIN_MS, HAND_TTL_MS, HANDOVER_MS, HOLD_MS, STANDBY_MS, STANDING_TTL_MS, WARM_BY_MS, WITHDRAW_MS, standForLeader, type Leadership, type LeaderWorld } from "./leader";
import { admitted } from "./leader-gate";
import { DOOR_RETRY, pointDoorAt, publishLeader, withdrawLeader } from "./leader-slice";
import type { Kube } from "./cells/kube";

/*
 * An install's handover at the door (AFK-5335, AFK-8527). The old leader is
 * stopped (SIGTERM), and its pod's address goes with it once it exits; the
 * standby takes the lease, warms and publishes. Servers on one hand-turned
 * clock, one lease and a stand-in store, a stand-in slice, and a stand-in
 * door that tries whatever the slice names as Envoy Gateway does: it sees a
 * write to the slice only `pushMs` later; a slice naming nobody is answered
 * 503 at once and never retried (its direct response); an address whose pod
 * has gone either holds the connect for the connect timeout or refuses it at
 * once, and is tried again as the door's retry policy says; a live server
 * answers through its own gate (`admitted`), which may hold the request, and
 * a request in flight on a server that exits is cut.
 */

const SLICE = "afk-hub-leader";
const OLD = "10.244.3.1";
const NEW = "10.244.3.2";

afterEach(() => {
  delete process.env.AFK_LEADER_SLICE;
  delete process.env.POD_IP;
  delete process.env.POD_NAME;
  delete process.env.AFK_CELLS_CERT_NAMESPACE;
});

function env(ip: string, pod: string) {
  process.env.AFK_LEADER_SLICE = SLICE;
  process.env.POD_IP = ip;
  process.env.POD_NAME = pod;
  process.env.AFK_CELLS_CERT_NAMESPACE = "afk";
}

/** How the door tries the server: Envoy Gateway's default before AFK-5335, and the chart's since (`DOOR_RETRY`). */
type Policy = { connectMs: number; retries: number; backoffMs: readonly [number, number] };
const ENVOY_DEFAULT: Policy = { connectMs: 10_000, retries: 0, backoffMs: [0, 0] };

type Port = "board" | "side" | "designs";
type Server = {
  ip: string;
  holder: string;
  gone: boolean;
  leadership: Leadership;
  term: () => void;
  exits: number[];
  calls: string[];
  lastArrivalAt: number;
  inFlight: Set<{ held: boolean; cut: () => void }>;
  tickets: Set<string>;
};

type Sent = { sentAt: number; port: Port; status: number | null; cause: string | null; by: string | null; servedAt: number | null; refused: number };

/**
 * A hub with a leader and a warm standby. `handover: false` gives the
 * servers no standby row, no successor and no hand, as before AFK-8527, so
 * a stopping leader withdraws from the slice (`withdrawAtStop`) or doesn't.
 */
function aHub(opts: { handover: boolean; withdrawAtStop: boolean; oldCantWithdraw?: boolean; pushMs: number; gone: "timeout" | "refused"; policy?: Policy; markMs?: number }) {
  const policy = opts.policy ?? DOOR_RETRY;
  let now = 0;
  let timers: { at: number; every?: number; fn: () => void; owner: Server | null }[] = [];
  const lease = { holder: null as string | null, until: 0 };
  const standbys = new Map<string, { ip: string; until: number }>();
  const lines = new Map<string, string>();
  const servers: Server[] = [];
  // What runs the moment a server reads ready, by holder, as a rolling update stops the next old pod then.
  const onReady = new Map<string, () => void>();
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const at = (ms: number, fn: () => void, owner: Server | null = null) => void timers.push({ at: now + ms, fn, owner });

  // The slice, with every write's moment, so the door can see it late.
  let obj: Record<string, unknown> = { metadata: { name: SLICE, resourceVersion: "1" }, ports: [{ name: "http", port: 2350 }], endpoints: [] };
  const writes: { at: number; addresses: string[] }[] = [{ at: -Infinity, addresses: [] }];
  const addresses = () => ((obj.endpoints as { addresses: string[] }[]) ?? []).flatMap((e) => e.addresses);
  const kube: Kube = {
    get: async () => structuredClone(obj),
    create: async () => ({}),
    replace: async (_path, body) => {
      const next = body as Record<string, unknown> & { metadata: { resourceVersion: string } };
      const v = (obj.metadata as { resourceVersion: string }).resourceVersion;
      if (next.metadata.resourceVersion !== v) throw new Error("409 Conflict: the object has been modified");
      obj = { ...next, metadata: { ...next.metadata, resourceVersion: String(Number(v) + 1) } };
      writes.push({ at: now, addresses: addresses() });
      return obj;
    },
    remove: async () => {},
  };
  const refusing: Kube = { ...kube, replace: async () => Promise.reject(new Error("409 Conflict: the object has been modified")) };
  /** What the door's Envoy has been pushed by now. */
  const doorSees = () => writes.filter((w) => w.at <= now - opts.pushMs).at(-1)!.addresses;

  async function boot(name: string, ip: string): Promise<Server> {
    const server: Server = { ip, holder: name, gone: false, exits: [], calls: [], lastArrivalAt: 0, inFlight: new Set(), tickets: new Set() } as unknown as Server;
    const asPod = <T,>(fn: () => Promise<T>) => (env(ip, name), fn());
    const withdrawVia = opts.oldCantWithdraw && ip === OLD ? refusing : kube;
    const world: LeaderWorld = {
      take: async (holder, ttl) => {
        if (lease.holder && lease.holder !== holder && lease.until > now) return false;
        lease.holder = holder;
        lease.until = now + ttl;
        server.calls.push(`take ${now}`);
        return true;
      },
      release: async (holder) => {
        if (lease.holder === holder) lease.until = now;
      },
      publish: () => asPod(() => publishLeader(kube)),
      ...(opts.withdrawAtStop ? { withdraw: () => asPod(() => withdrawLeader(withdrawVia, true)) } : {}),
      ...(opts.handover
        ? {
            standBy: async () => void standbys.set(name, { ip, until: now + STANDING_TTL_MS }),
            sitDown: async () => void standbys.delete(name),
            successor: async () => {
              const live = [...standbys].find(([h, s]) => h !== name && s.until > now);
              return live ? { holder: live[0], ip: live[1].ip } : null;
            },
            pointAt: (to: string, pod: string) => asPod(async () => void (await pointDoorAt(to, pod, kube))),
            hand: async (from: string, to: string, line: string) => {
              if (lease.holder !== from || lease.until <= now) return false;
              lease.holder = to;
              lease.until = now + HAND_TTL_MS;
              lines.set(to, line);
              server.calls.push(`hand ${now}`);
              return true;
            },
            handedLine: async () => lines.get(name) ?? null,
          }
        : {}),
      traffic: () => ({ lastArrivalAt: server.lastArrivalAt, inFlight: [...server.inFlight].filter((r) => !r.held).length }),
      flush: async () => void server.calls.push(`flush ${now}`),
      stopping: () => new Promise<void>((resolve) => at(opts.markMs ?? 0, resolve, server)),
      // The warm-up runs to its bound: the door is pointed at the new leader as late as it can be.
      warm: () => new Promise<void>(() => {}),
      // The container exits and its pod goes, address and all: what it still serves is cut.
      exit: (code) => {
        server.exits.push(code);
        server.calls.push(`exit ${now}`);
        server.gone = true;
        for (const r of server.inFlight) r.cut();
      },
      now: () => now,
      every: (ms, fn) => {
        const t = { at: now + ms, every: ms, fn, owner: server };
        timers.push(t);
        return { stop: () => void (timers = timers.filter((x) => x !== t)) };
      },
      after: (ms, fn) => at(ms, fn, server),
      onTerm: (fn) => void (server.term = fn),
      log: (line) => void server.calls.push(`log ${line}`),
      ready: () => {
        server.calls.push(`ready ${now}`);
        onReady.get(name)?.();
      },
    };
    server.leadership = standForLeader(world, { takeOver: async () => {}, lead: async () => {} }, name);
    servers.push(server);
    await flush();
    return server;
  }

  async function advance(ms: number) {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((t) => !t.owner?.gone && t.at <= until).sort((a, b) => a.at - b.at)[0];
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
  }

  /** The server that would answer at `ip`: the newest one booted there, while its pod is up. */
  const live = (ip: string) => servers.filter((s) => s.ip === ip).at(-1);

  /**
   * One request through the door, sent `inMs` from now, served in `serveMs`.
   * On the side port a person's terminal: a ticket from the board, then its
   * upgrade 50 ms later, which only the server that minted the ticket takes
   * (`takeTicket` in `pty-server.ts`), and a refusal mints a fresh ticket
   * and connects again 500 ms later, as `TerminalView` does.
   */
  function request(inMs: number, port: Port, serveMs = 20, held = false): Sent {
    const r: Sent = { sentAt: now + inMs, port, status: null, cause: null, by: null, servedAt: null, refused: 0 };
    const end = (status: number, cause: string, by: string | null) => {
      r.status = status;
      r.cause = cause;
      r.by = by;
    };
    const attempt = (n: number, then: (s: Server) => Promise<{ status: number; cause: string }>, done: (status: number, cause: string, by: string | null) => void) => {
      const to = doorSees()[0] ?? null;
      if (to === null) return done(503, "- direct_response", null);
      const server = live(to);
      if (!server || server.gone) {
        // A connect to an address whose pod has gone: held for the connect timeout, or refused at once.
        const wait = opts.gone === "timeout" ? policy.connectMs : 0;
        return at(wait, () => {
          if (n >= policy.retries) return done(503, "UF connect", null);
          at(Math.min(policy.backoffMs[0] * 2 ** n, policy.backoffMs[1]), () => attempt(n + 1, then, done));
        });
      }
      void then(server).then(({ status, cause }) => done(status, cause, server.ip));
    };
    // A server answers through its own gate, then serves for `ms`; an exit meanwhile cuts it.
    const serve = (server: Server, ms: number, isHeld: boolean, answer: () => number) =>
      new Promise<{ status: number; cause: string }>((resolve) => {
        server.lastArrivalAt = now;
        let settled = false;
        const entry = {
          held: isHeld,
          cut: () => {
            if (settled) return;
            settled = true;
            resolve({ status: 503, cause: "UC connection_termination" });
          },
        };
        server.inFlight.add(entry);
        void admitted(server.leadership, true).then((away) => {
          if (settled) return;
          if (away) {
            settled = true;
            server.inFlight.delete(entry);
            return resolve({ status: 503, cause: "- via_upstream" });
          }
          r.servedAt = now;
          expect(server.leadership.serving()).toBe(true);
          at(ms, () => {
            if (settled) return;
            settled = true;
            server.inFlight.delete(entry);
            resolve({ status: answer(), cause: "- via_upstream" });
          });
        });
      });
    const go = () => {
      if (port !== "side") return attempt(0, (s) => serve(s, serveMs, held, () => 200), end);
      // A ticket, then its upgrade; a refused upgrade asks again with a fresh ticket.
      const open = (tries: number) =>
        attempt(
          0,
          (s) => serve(s, serveMs, false, () => (s.tickets.add(`t${tries}`), 200)),
          (status, cause, minter) => {
            if (status !== 200) return end(status, cause, minter);
            at(50, () =>
              attempt(
                0,
                (s) => serve(s, 0, true, () => (s.ip === minter && s.tickets.delete(`t${tries}`) ? 101 : 403)),
                (up, upCause, by) => {
                  if (up === 403 && tries < 3) {
                    r.refused++;
                    return at(500, () => open(tries + 1));
                  }
                  end(up, upCause, by);
                },
              ),
            );
          },
        );
      open(0);
    };
    at(inMs, go);
    return r;
  }

  /** The pod the slice names, as `deploy/hub/lead-last.sh` reads it (AFK-5470). */
  const podNamed = () => ((obj.endpoints as { targetRef?: { name?: string } }[])[0]?.targetRef?.name ?? null);
  return { boot, advance, request, addresses, podNamed, doorSees, live, lease, onReady, now: () => now };
}

/**
 * The old leader leads and a warm standby waits. The old one is stopped,
 * and from a second before that until well past the handover's bound a
 * request goes through the door every 250 ms, on the board's port, the side
 * port and the designs port in turn.
 */
async function handover(opts: Parameters<typeof aHub>[0] & { inFlightAtTerm?: number }) {
  const hub = aHub(opts);
  const old = await hub.boot("old", OLD);
  await hub.advance(WARM_BY_MS + 10);
  expect(old.leadership.serving()).toBe(true);
  expect(hub.addresses()).toEqual([OLD]);
  const standby = await hub.boot("new", NEW);
  // Past its pre-warm, it has read the lease again and written its row.
  await hub.advance(STANDBY_MS + 100);
  expect(standby.leadership.leading()).toBe(false);
  const ports: Port[] = ["board", "side", "designs"];
  const sent: Sent[] = [];
  for (let i = 0, t = 0; t <= 1_000 + HANDOVER_MS + 6_000; i++, t += 250) sent.push(hub.request(t, ports[i % 3]));
  const long = opts.inFlightAtTerm ? hub.request(1_000 - 10, "board", opts.inFlightAtTerm) : null;
  // A terminal whose ticket comes from the old leader just before Envoy's push lands, and whose upgrade comes just after.
  sent.push(hub.request(1_000 + opts.pushMs - 25, "side"));
  await hub.advance(1_000);
  const termAt = hub.now();
  old.term();
  // The door must reach some live server at every moment of the handover, so the door's log has somewhere to go.
  const unreached: number[] = [];
  for (let t = 0; t < HANDOVER_MS + 8_000; t += 50) {
    const to = hub.doorSees()[0];
    const s = to ? hub.live(to) : undefined;
    if (!s || s.gone) unreached.push(t);
    await hub.advance(50);
  }
  await hub.advance(HOLD_MS + 2_000);
  return { hub, old, standby, sent, long, termAt, unreached };
}

const served = (r: Sent) => r.status === 200 || r.status === 101;

describe("a request at the door during an install's handover (AFK-5335, AFK-8527)", () => {
  for (const gone of ["timeout", "refused"] as const) {
    for (const pushMs of [0, 500]) {
      it(`hands the lease to the warm standby the door was pointed at, so every request is served once (a departed connect ${gone === "timeout" ? "times out" : "is refused"}, Envoy's push ${pushMs} ms)`, async () => {
        const { hub, old, sent, unreached } = await handover({ handover: true, withdrawAtStop: true, pushMs, gone });
        expect(sent.filter((r) => !served(r))).toEqual([]);
        // Served once each, by one leader or the other, on every port.
        expect(new Set(sent.map((r) => r.by))).toEqual(new Set([OLD, NEW]));
        for (const port of ["board", "side", "designs"] as const) expect(sent.filter((r) => r.port === port && r.by === NEW).length).toBeGreaterThan(0);
        // The slice never named nobody, and named a live server throughout.
        expect(unreached).toEqual([]);
        expect(hub.addresses()).toEqual([NEW]);
        // By pod too, as lead-last.sh reads the leader at the next install.
        expect(hub.podNamed()).toBe("new");
        expect(hub.lease.holder).toBe("new");
        // The old leader handed the lease on, then flushed its tallies, then exited, cleanly.
        expect(old.exits).toEqual([0]);
        const order = old.calls.filter((c) => /^(hand|flush|exit) /.test(c)).map((c) => c.split(" ")[0]);
        expect(order).toEqual(["hand", "flush", "exit"]);
      });
    }
  }

  it("the new leader logs what it held, and the old leader's drain line reaches it", async () => {
    const { standby } = await handover({ handover: true, withdrawAtStop: true, pushMs: 500, gone: "timeout" });
    const held = standby.calls.find((c) => c.startsWith("log serving, having held"));
    expect(held).toMatch(/having held \d+ requests? for the handover, the longest for \d+ ms$/);
    expect(Number(/held (\d+)/.exec(held!)![1])).toBeGreaterThan(0);
    expect(standby.calls.find((c) => c.startsWith("log the last leader handed this server the lease:"))).toMatch(/drain ended (quiet|at its 3 s cap)/);
  });

  it("a terminal whose ticket the old leader minted, upgraded at the new one, is refused once and served at its second connect", async () => {
    const { sent } = await handover({ handover: true, withdrawAtStop: true, pushMs: 500, gone: "refused" });
    const terminals = sent.filter((r) => r.port === "side");
    expect(terminals.every((r) => r.status === 101)).toBe(true);
    // At least one met the residual: its ticket from the old leader refused at the new one, its second connect served.
    expect(terminals.filter((r) => r.refused === 1 && r.by === NEW).length).toBeGreaterThan(0);
    expect(terminals.every((r) => r.refused <= 1)).toBe(true);
  });

  it("waits, before the hand, for a request still in flight at the old leader, and serves it there", async () => {
    const { old, long, termAt } = await handover({ handover: true, withdrawAtStop: true, pushMs: 500, gone: "timeout", inFlightAtTerm: 2_000 });
    expect(long).toMatchObject({ status: 200, by: OLD });
    const handAt = Number(old.calls.find((c) => c.startsWith("hand "))!.split(" ")[1]);
    expect(handAt).toBeGreaterThanOrEqual(termAt + 2_000 - 10);
    expect(handAt - termAt).toBeLessThanOrEqual(DRAIN_CAP_MS + 1);
  });

  it("a SIGTERM just before a renewal is due, with a 3 s stop mark, still hands the lease within its hold, and the old leader renews while it drains", async () => {
    const hub = aHub({ handover: true, withdrawAtStop: true, pushMs: 500, gone: "timeout", markMs: 3_000 });
    const old = await hub.boot("old", OLD);
    await hub.advance(WARM_BY_MS + 10);
    await hub.boot("new", NEW);
    // The old leader took the lease at 0 and renews every 5 s: stop it 10 ms before its renewal at 10 s.
    await hub.advance(10_000 - 10 - hub.now());
    const sent = [0, 250, 500, 1_000, 2_000, 3_000, 4_000, 6_000].map((t) => hub.request(t, "board"));
    old.term();
    await hub.advance(HOLD_MS + 5_000);
    expect(old.exits).toEqual([0]);
    expect(old.calls.filter((c) => c.startsWith("take ")).map((c) => Number(c.split(" ")[1]))).toContain(10_000);
    expect(hub.lease.holder).toBe("new");
    expect(sent.filter((r) => !served(r))).toEqual([]);
  });

  it("hands the lease to a standby the rollout stopped the old leader for the moment it read ready, its row written first (AFK-9085)", async () => {
    const hub = aHub({ handover: true, withdrawAtStop: true, pushMs: 500, gone: "timeout" });
    const old = await hub.boot("old", OLD);
    // Past Envoy's push of the slice naming it, so the door reaches the old leader before the new pod boots.
    await hub.advance(WARM_BY_MS + 1_000);
    expect(hub.doorSees()).toEqual([OLD]);
    let termAt: number | null = null;
    hub.onReady.set("new", () => {
      termAt = hub.now();
      old.term();
    });
    const standby = await hub.boot("new", NEW);
    expect(termAt).not.toBeNull();
    const sent: Sent[] = [];
    for (let t = 0; t <= HANDOVER_MS + 6_000; t += 250) sent.push(hub.request(t, "board"));
    await hub.advance(HANDOVER_MS + 8_000 + HOLD_MS);
    expect(old.calls.some((c) => c.startsWith("hand "))).toBe(true);
    expect(old.calls.some((c) => c.startsWith("log stopping, so the lease is given up"))).toBe(false);
    expect(hub.lease.holder).toBe("new");
    expect(standby.calls.find((c) => c.startsWith("log the last leader handed this server the lease:"))).toBeDefined();
    expect(standby.calls.find((c) => c.startsWith("log serving, having held"))).toBeDefined();
    expect(sent.filter((r) => !served(r))).toEqual([]);
  });

  it("with no warm standby noted, the old leader withdraws as before AFK-8527, and the empty slice answers 503 at once", async () => {
    const seen = await handover({ handover: false, withdrawAtStop: true, pushMs: 0, gone: "refused" });
    expect(seen.sent.filter((r) => r.status === 503 && r.cause === "- direct_response").length).toBeGreaterThan(0);
    expect(seen.unreached.length).toBeGreaterThan(0);
  });

  it("before AFK-5335: the slice named the departed leader, and the door held a request for its 10 s connect timeout, then answered 503", async () => {
    const { sent } = await handover({ handover: false, withdrawAtStop: false, pushMs: 0, gone: "timeout", policy: ENVOY_DEFAULT });
    expect(sent.some((r) => r.status === 503 && r.cause === "UF connect")).toBe(true);
  });

  it("where the departing leader can't write the slice and has no standby to hand to, the door's retry carries a request to the new leader once it is published", async () => {
    const { sent } = await handover({ handover: false, withdrawAtStop: true, oldCantWithdraw: true, pushMs: 0, gone: "timeout" });
    expect(sent.some((r) => r.by === NEW && served(r))).toBe(true);
  });

  it("the retry's span, its connects and the backoffs between them, covers the handover's bound", () => {
    const { connectMs, retries, backoffMs } = DOOR_RETRY;
    const connects = (retries + 1) * connectMs;
    const backoffs = Array.from({ length: retries }, (_, i) => Math.min(backoffMs[0] * 2 ** i, backoffMs[1])).reduce((a, b) => a + b, 0);
    expect(connects).toBeGreaterThanOrEqual(HANDOVER_MS);
    expect(connects + backoffs).toBeLessThan(ENVOY_DEFAULT.connectMs);
  });

  it("the drain's bounds sit inside the lease's hold and the standby's hold", () => {
    expect(DRAIN_MIN_MS).toBeLessThan(DRAIN_CAP_MS);
    expect(DRAIN_CAP_MS + STANDBY_MS + WARM_BY_MS).toBeLessThan(HOLD_MS);
    expect(HAND_TTL_MS).toBeGreaterThan(STANDBY_MS);
    expect(WITHDRAW_MS).toBeLessThan(HOLD_MS);
  });
});

describe("a standby's ports (AFK-8527)", () => {
  it("a hub's server starts the side port and the designs origin before it stands for the lease, so a standby listens on every port the slice carries", () => {
    const src = readFileSync(new URL("../instrumentation.ts", import.meta.url), "utf8");
    const branch = src.slice(src.indexOf("if (leaseOn()) {"));
    const stand = branch.indexOf("await standForLeaderHere(");
    expect(branch.indexOf("startPtyServer()")).toBeGreaterThan(-1);
    expect(branch.indexOf("startPtyServer()")).toBeLessThan(stand);
    expect(branch.indexOf("await startDesignOrigin()")).toBeGreaterThan(-1);
    expect(branch.indexOf("await startDesignOrigin()")).toBeLessThan(stand);
  });
});

describe("the read ahead a hub's server hands in (AFK-13655)", () => {
  const MOCKED = ["./store/bound/leases", "./leader-slice", "./door-traffic", "./stall-profile", "./exit-note", "./warm-up", "./ready-mark"];
  const g = globalThis as unknown as { __afkLeadership?: Leadership };

  /** Stands this process with the store, the slice and the warm-ups stood in, the lease taken or not, and says how often the handed-in read ahead ran. */
  async function standWith(takes: boolean): Promise<number> {
    const kept = g.__afkLeadership;
    const terms = process.listeners("SIGTERM");
    let ran = 0;
    vi.useFakeTimers();
    vi.resetModules();
    vi.doMock("./store/bound/leases", () => ({
      takeLease: async () => takes,
      releaseLease: async () => {},
      notePod: async () => {},
      poolAnsweredAt: async () => Date.now(),
      standBy: async () => {},
      sitDown: async () => {},
      warmStandby: async () => null,
      handLease: async () => false,
      handoverLine: async () => null,
    }));
    vi.doMock("./leader-slice", () => ({ publishLeader: async () => {}, pointDoorAt: async () => {}, withdrawLeader: async () => {} }));
    vi.doMock("./door-traffic", () => ({ doorTraffic: () => null }));
    vi.doMock("./stall-profile", () => ({ startServerProfile: () => {}, endServerProfile: () => {} }));
    vi.doMock("./exit-note", () => ({ thisPod: () => "pod", writeExitNote: () => {} }));
    // As the real ones do, each warm-up starts the read ahead it is given.
    vi.doMock("./warm-up", () => ({
      preWarm: async (ahead: () => void) => ahead(),
      warmBeforeServing: async (_until: number, _holds: boolean, ahead: () => void) => ahead(),
    }));
    vi.doMock("./ready-mark", () => ({ clearReady: () => {}, markReady: () => {} }));
    try {
      delete g.__afkLeadership;
      const { standForLeaderHere } = await import("./leader");
      await standForLeaderHere(
        { takeOver: async () => {}, lead: async () => {} },
        { leaseFailed: () => {}, stopping: async () => {}, readReleasesAhead: () => void ran++ },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      return ran;
    } finally {
      vi.useRealTimers();
      for (const m of MOCKED) vi.doUnmock(m);
      vi.resetModules();
      for (const l of process.listeners("SIGTERM")) if (!terms.includes(l)) process.off("SIGTERM", l);
      if (kept) g.__afkLeadership = kept;
      else delete g.__afkLeadership;
    }
  }

  it("a standby's pre-warm starts the read ahead its server handed in, once", async () => {
    expect(await standWith(false)).toBe(1);
  });

  it("a leader's warm-up starts the read ahead its server handed in, once", async () => {
    expect(await standWith(true)).toBe(1);
  });
});
