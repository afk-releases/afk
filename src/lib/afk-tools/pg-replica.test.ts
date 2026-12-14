import { describe, expect, it } from "vitest";
import type { Ran } from "../delivery/exec";
import type { ReplicationSlot } from "../store/replication-slots";
import type { Call, PgCluster, Waits } from "./pg-cluster";
import { restartRefusal, restartReplica } from "./pg-replica";
import { remakeSlot, slotRefusal } from "./pg-slot";

// restart-pg-replica and remake-pg-slot (AFK-14112) against a stand-in for
// their kubectl and the board's slot read: what each reads, what it changes,
// and every refusal.

const ran = (ok: boolean, out: string): Ran => ({ ok, code: ok ? 0 : 1, out, stdout: ok ? out : "" });
const WAITS: Waits = { forMs: 30, everyMs: 10, sleep: async () => undefined };
const call = (k: Call["k"], apply: boolean): Call => ({ k, namespace: "afk", apply, waits: WAITS });

const cluster = (over: { primary?: string; target?: string; healthy?: string[]; annotations?: Record<string, string>; ha?: boolean } = {}): PgCluster => ({
  metadata: over.annotations ? { annotations: over.annotations } : {},
  spec: { instances: 2, replicationSlots: { highAvailability: { enabled: over.ha ?? true, slotPrefix: "_cnpg_" } } },
  status: {
    currentPrimary: over.primary ?? "afk-pg-2",
    targetPrimary: over.target ?? over.primary ?? "afk-pg-2",
    instanceNames: ["afk-pg-1", "afk-pg-2"],
    instancesStatus: { healthy: over.healthy ?? ["afk-pg-1", "afk-pg-2"] },
  },
});

const slot = (name: string, active = false, walStatus: string | null = "lost"): ReplicationSlot => ({
  name,
  active,
  walStatus,
  inactiveSince: active ? null : "2026-12-13T01:33:00.000Z",
  invalidationReason: walStatus === "lost" ? "wal_removed" : null,
});

/** A kubectl answering each `get` of the Cluster with the next of `reads` (the last repeating), and `delete`/`patch` with `act`. */
function kube(reads: (PgCluster | Ran)[], act: (args: string[]) => Ran = () => ran(true, "done")) {
  const asked: string[][] = [];
  let i = 0;
  const k = async (args: string[]) => {
    asked.push(args);
    if (args.includes("get")) {
      const r = reads[Math.min(i++, reads.length - 1)];
      return "ok" in r ? (r as Ran) : ran(true, JSON.stringify(r));
    }
    return act(args);
  };
  return { k, asked };
}

describe("restart-pg-replica (AFK-14112)", () => {
  it("refuses the primary, the target primary, a switchover, a pause, an unknown instance and a second instance down", () => {
    expect(restartRefusal(cluster(), "afk-pg-1")).toBeNull();
    expect(restartRefusal(cluster(), "afk-pg-2")).toMatch(/afk-pg-2 is afk-pg's primary/);
    expect(restartRefusal(cluster({ primary: "afk-pg-1" }), "afk-pg-1")).toMatch(/afk-pg-1 is afk-pg's primary/);
    expect(restartRefusal(cluster({ primary: "afk-pg-2", target: "afk-pg-1" }), "afk-pg-1")).toMatch(/switching its primary from afk-pg-2 to afk-pg-1/);
    expect(restartRefusal(cluster({ annotations: { "cnpg.io/reconciliationLoop": "disabled" } }), "afk-pg-1")).toMatch(/reconciliationLoop: disabled/);
    expect(restartRefusal(cluster({ annotations: { "cnpg.io/reconciliationLoop": "enabled" } }), "afk-pg-1")).toBeNull();
    expect(restartRefusal(cluster(), "afk-pg-3")).toMatch(/afk-pg-3 is no instance of Cluster afk-pg/);
    expect(restartRefusal(cluster({ healthy: ["afk-pg-1"] }), "afk-pg-1")).toMatch(/afk-pg-2 reads not ready/);
    // The replica itself not ready is why it is restarted, so that is no bar.
    expect(restartRefusal(cluster({ healthy: ["afk-pg-2"] }), "afk-pg-1")).toBeNull();
    expect(restartRefusal({ status: { instanceNames: ["afk-pg-1"] } }, "afk-pg-1")).toMatch(/names no current primary/);
  });

  it("without apply reads the Cluster and deletes nothing", async () => {
    const { k, asked } = kube([cluster()]);
    const r = await restartReplica(call(k, false), "afk-pg-1");
    expect(r).toEqual({ code: 0, out: expect.stringMatching(/^would delete pod afk-pg-1 in afk, a replica of afk-pg \(primary afk-pg-2\); a dry run, nothing deleted/) });
    expect(asked).toEqual([["-n", "afk", "get", "clusters.postgresql.cnpg.io", "afk-pg", "-o", "json"]]);
  });

  it("refuses with apply exactly as without, and deletes nothing", async () => {
    const { k, asked } = kube([cluster()]);
    expect(await restartReplica(call(k, true), "afk-pg-2")).toEqual({ code: 1, out: "refused: afk-pg-2 is afk-pg's primary, whose pod this never deletes. Nothing was deleted." });
    expect(asked.some((a) => a.includes("delete"))).toBe(false);
  });

  it("deletes the pod without kubectl's watch, then waits to read it gone and ready again", async () => {
    const { k, asked } = kube([cluster(), cluster({ healthy: ["afk-pg-2"] }), cluster()]);
    const r = await restartReplica(call(k, true), "afk-pg-1");
    expect(r.code).toBe(0);
    expect(r.out).toBe("deleted pod afk-pg-1 in afk\nafk-pg reads afk-pg-1 ready again (afk-pg-1, afk-pg-2 ready, primary afk-pg-2)");
    expect(asked[1]).toEqual(["-n", "afk", "delete", "pod", "afk-pg-1", "--wait=false"]);
  });

  it("reads a status that never showed the instance gone as no restart, and says what it read", async () => {
    const { k } = kube([cluster()]);
    const r = await restartReplica(call(k, true), "afk-pg-1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("afk-pg didn't read afk-pg-1 ready again within 0s, nor ever read it gone: afk-pg-1, afk-pg-2 ready, primary afk-pg-2");
  });

  it("says so where it never comes back ready, and where the delete or the read fails", async () => {
    const down = await restartReplica(call(kube([cluster(), cluster({ healthy: ["afk-pg-2"] })]).k, true), "afk-pg-1");
    expect(down.code).toBe(1);
    expect(down.out).toContain("afk-pg didn't read afk-pg-1 ready again within 0s: afk-pg-2 ready");
    const forbidden = await restartReplica(call(kube([cluster()], () => ran(false, "Error from server (Forbidden)")).k, true), "afk-pg-1");
    expect(forbidden).toEqual({ code: 1, out: "deleting pod afk-pg-1 failed: Error from server (Forbidden)" });
    const unread = await restartReplica(call(kube([ran(false, "connection refused")]).k, true), "afk-pg-1");
    expect(unread).toEqual({ code: 1, out: "Cluster afk-pg couldn't be read: connection refused, so nothing was deleted" });
  });
});

describe("remake-pg-slot (AFK-14112)", () => {
  const LOST = slot("_cnpg_afk_pg_1");

  it("refuses an active slot, another inactive slot, a slot of no replica, a missing slot, the slots off, a pause and a switchover", () => {
    expect(slotRefusal(cluster(), [LOST], "_cnpg_afk_pg_1")).toBeNull();
    expect(slotRefusal(cluster(), [slot("_cnpg_afk_pg_1", true, "reserved")], "_cnpg_afk_pg_1")).toMatch(/_cnpg_afk_pg_1 is active: afk-pg-1 streams on it/);
    expect(slotRefusal({ ...cluster(), status: { ...cluster().status, instanceNames: ["afk-pg-1", "afk-pg-2", "afk-pg-3"] } }, [LOST, slot("_cnpg_afk_pg_3", false, "reserved")], "_cnpg_afk_pg_1")).toMatch(
      /_cnpg_afk_pg_3 is inactive too, and the operator's switch drops every inactive HA slot/,
    );
    expect(slotRefusal({ ...cluster(), status: { ...cluster().status, instanceNames: ["afk-pg-1", "afk-pg-2", "afk-pg-3"] } }, [LOST, slot("_cnpg_afk_pg_3", true, "reserved")], "_cnpg_afk_pg_1")).toBeNull();
    expect(slotRefusal(cluster(), [LOST], "_cnpg_afk_pg_2")).toMatch(/_cnpg_afk_pg_2 names no replica of Cluster afk-pg \(afk-pg-1\)/);
    expect(slotRefusal(cluster(), [], "_cnpg_afk_pg_1")).toMatch(/the primary has no slot _cnpg_afk_pg_1/);
    expect(slotRefusal(cluster({ ha: false }), [LOST], "_cnpg_afk_pg_1")).toMatch(/HA replication slots are off/);
    expect(slotRefusal(cluster({ annotations: { "cnpg.io/reconciliationLoop": "disabled" } }), [LOST], "_cnpg_afk_pg_1")).toMatch(/reconciliationLoop: disabled/);
    expect(slotRefusal(cluster({ target: "afk-pg-1" }), [LOST], "_cnpg_afk_pg_1")).toMatch(/switching its primary/);
    expect(slotRefusal({ ...cluster(), spec: { replicationSlots: { highAvailability: { enabled: true, slotPrefix: "_x_" } } } }, [LOST], "_cnpg_afk_pg_1")).toMatch(/no HA slot of Cluster afk-pg, whose slots are named _x_<instance>/);
  });

  it("without apply reads and changes nothing", async () => {
    const { k, asked } = kube([cluster()]);
    const r = await remakeSlot(call(k, false), async () => [LOST], "_cnpg_afk_pg_1");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^would drop _cnpg_afk_pg_1, inactive, wal_status lost, wal_removed, by turning Cluster afk-pg's HA replication slots off and on again; a dry run/);
    expect(asked.every((a) => a.includes("get"))).toBe(true);
  });

  it("refuses an active slot with apply, and patches nothing", async () => {
    const { k, asked } = kube([cluster()]);
    const r = await remakeSlot(call(k, true), async () => [slot("_cnpg_afk_pg_1", true, "reserved")], "_cnpg_afk_pg_1");
    expect(r).toEqual({ code: 1, out: "refused: _cnpg_afk_pg_1 is active: afk-pg-1 streams on it. Nothing was changed." });
    expect(asked.some((a) => a.includes("patch"))).toBe(false);
  });

  it("turns the switch off, reads the slot gone, turns it on, reads it on, and reads the slot made again", async () => {
    const reads = [[LOST], [LOST], [], [], [slot("_cnpg_afk_pg_1", false, null)]];
    let n = 0;
    const read = async () => reads[Math.min(n++, reads.length - 1)];
    const { k, asked } = kube([cluster()]);
    const r = await remakeSlot(call(k, true), read, "_cnpg_afk_pg_1");
    expect(r.out).toBe(
      [
        "read _cnpg_afk_pg_1, inactive, wal_status lost, wal_removed",
        "turned Cluster afk-pg's HA replication slots off",
        "the operator dropped _cnpg_afk_pg_1",
        "turned them on again, which the Cluster reads",
        "the operator made _cnpg_afk_pg_1, inactive, wal_status none",
      ].join("\n"),
    );
    expect(r.code).toBe(0);
    const patches = asked.filter((a) => a.includes("patch"));
    expect(patches).toEqual([
      ["-n", "afk", "patch", "clusters.postgresql.cnpg.io", "afk-pg", "--type=merge", "-p", '{"spec":{"replicationSlots":{"highAvailability":{"enabled":false}}}}'],
      ["-n", "afk", "patch", "clusters.postgresql.cnpg.io", "afk-pg", "--type=merge", "-p", '{"spec":{"replicationSlots":{"highAvailability":{"enabled":true}}}}'],
    ]);
  });

  it("turns the switch on again where the slot never went, and says it wasn't dropped", async () => {
    const { k, asked } = kube([cluster()]);
    const r = await remakeSlot(call(k, true), async () => [LOST], "_cnpg_afk_pg_1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("_cnpg_afk_pg_1 still stood after 0s\nturned them on again, which the Cluster reads\n_cnpg_afk_pg_1 wasn't dropped");
    expect(asked.filter((a) => a.includes("patch")).at(-1)).toContain('{"spec":{"replicationSlots":{"highAvailability":{"enabled":true}}}}');
  });

  it("retries the on patch until a read shows it on, and says where the Cluster is left with HA slots off", async () => {
    let ons = 0;
    const reads = [[LOST], []];
    let n = 0;
    const read = async () => reads[Math.min(n++, reads.length - 1)];
    const retried = kube([cluster(), cluster({ ha: false }), cluster()], (args) => (args.at(-1)!.includes("true") && ons++ === 0 ? ran(false, "the server was unable to handle the request") : ran(true, "patched")));
    const r = await remakeSlot(call(retried.k, true), read, "_cnpg_afk_pg_1");
    expect(retried.asked.filter((a) => a.at(-1)!.includes('"enabled":true'))).toHaveLength(3);
    expect(r.out).toContain("turned them on again, which the Cluster reads");

    const stuck = kube([cluster(), cluster({ ha: false })], (args) => (args.at(-1)!.includes("true") ? ran(false, "Forbidden") : ran(true, "patched")));
    n = 0;
    const left = await remakeSlot(call(stuck.k, true), read, "_cnpg_afk_pg_1");
    expect(left.code).toBe(1);
    expect(left.out).toContain("turning the HA slots on failed (Forbidden), so Cluster afk-pg is left with HA replication slots off and keeps no slot for any replica. Call this tool again with apply: while the Cluster reads them off, it only turns them on.");
    expect(stuck.asked.filter((a) => a.at(-1)!.includes('"enabled":true'))).toHaveLength(5);
  });

  it("changes nothing where the slots or the Cluster can't be read, or the off patch fails", async () => {
    expect(await remakeSlot(call(kube([cluster()]).k, true), () => Promise.reject(new Error("no store")), "_cnpg_afk_pg_1")).toEqual({
      code: 1,
      out: "the primary's replication slots couldn't be read, so nothing was changed: no store",
    });
    expect((await remakeSlot(call(kube([ran(false, "Forbidden")]).k, true), async () => [LOST], "_cnpg_afk_pg_1")).out).toBe("Cluster afk-pg couldn't be read: Forbidden, so nothing was changed");
    const off = kube([cluster()], () => ran(false, "denied by afk-pg-slot-keeper"));
    const denied = await remakeSlot(call(off.k, true), async () => [LOST], "_cnpg_afk_pg_1");
    expect(denied.out).toContain("turning the HA slots off answered a failure (denied by afk-pg-slot-keeper), and the Cluster reads them on, so nothing was changed");
    expect(off.asked.filter((a) => a.at(-1)!.includes('"enabled":true'))).toHaveLength(0);
  });

  it("reads the Cluster again where the off patch answers a failure, and turns the slots on where it took", async () => {
    // A patch that timed out after the server took it: the Cluster then reads them off.
    const took = kube([cluster(), cluster({ ha: false }), cluster()], (args) => (args.at(-1)!.includes("false") ? ran(false, "Unable to connect to the server: net/http: request canceled (Client.Timeout exceeded)") : ran(true, "patched")));
    const r = await remakeSlot(call(took.k, true), async () => [LOST], "_cnpg_afk_pg_1");
    expect(r.code).toBe(1);
    expect(r.out).toBe(
      [
        "read _cnpg_afk_pg_1, inactive, wal_status lost, wal_removed",
        "turning the HA slots off answered a failure (Unable to connect to the server: net/http: request canceled (Client.Timeout exceeded)), but the Cluster reads them off, so they are turned on again",
        "turned them on again, which the Cluster reads; nothing was dropped",
      ].join("\n"),
    );
    expect(took.asked.filter((a) => a.at(-1)!.includes('"enabled":true'))).toHaveLength(1);

    const unread = kube([cluster(), ran(false, "connection refused"), cluster()], (args) => (args.at(-1)!.includes("false") ? ran(false, "timed out") : ran(true, "patched")));
    const u = await remakeSlot(call(unread.k, true), async () => [LOST], "_cnpg_afk_pg_1");
    expect(u.out).toContain("turning the HA slots off answered a failure (timed out), and Cluster afk-pg couldn't be read: connection refused, so they are turned on again\nturned them on again");
  });

  it("only turns the HA slots on where the Cluster already reads them off, and a dry run changes nothing", async () => {
    const noSlotRead = () => Promise.reject(new Error("the slots are read only for a drop"));
    const dry = kube([cluster({ ha: false })]);
    const d = await remakeSlot(call(dry.k, false), noSlotRead, "_cnpg_afk_pg_1");
    expect(d.code).toBe(0);
    expect(d.out).toMatch(/^Cluster afk-pg's HA replication slots read off, so it keeps no slot for any replica and nothing is dropped: would turn them on, so the operator makes each replica's slot again; a dry run, nothing changed/);
    expect(dry.asked.every((a) => a.includes("get"))).toBe(true);

    const on = kube([cluster({ ha: false }), cluster()]);
    const r = await remakeSlot(call(on.k, true), noSlotRead, "_cnpg_afk_pg_1");
    expect(r).toEqual({
      code: 0,
      out: "Cluster afk-pg's HA replication slots read off, so it keeps no slot for any replica and nothing is dropped\nturned them on, which the Cluster reads; the operator makes each replica's slot again",
    });
    expect(on.asked.filter((a) => a.includes("patch")).map((a) => a.at(-1))).toEqual(['{"spec":{"replicationSlots":{"highAvailability":{"enabled":true}}}}']);

    const stuck = kube([cluster({ ha: false })], () => ran(false, "Forbidden"));
    const left = await remakeSlot(call(stuck.k, true), noSlotRead, "_cnpg_afk_pg_1");
    expect(left.code).toBe(1);
    expect(left.out).toContain("turning the HA slots on failed (Forbidden), so Cluster afk-pg is left with HA replication slots off");
  });
});
