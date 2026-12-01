import { describe, expect, it } from "vitest";
import { changeText } from "./change-set";
import { changeItems, parseInstallOutput } from "./helm";

/**
 * A release that drops an object owning claims names them under it (AFK-5430):
 * a take-down drops afk-pg's Cluster, whose claims CloudNativePG owns, and
 * OpenBao's StatefulSet, whose claims its retention policy's Delete hands to
 * it, and garbage collection deletes each claim, and its volume where that
 * volume's reclaim policy is Delete.
 */
const ran = (stdout: string, ok = true) => ({ ok, code: ok ? 0 : 1, out: stdout, stdout });
const json = (o: unknown) => ran(JSON.stringify(o));
const owner = (apiVersion: string, kind: string, name: string) => ({ apiVersion, kind, name, uid: `${kind}-${name}` });
const claim = (name: string, volumeName: string | null, ...owners: ReturnType<typeof owner>[]) => ({
  metadata: { name, ...(owners.length ? { ownerReferences: owners } : {}) },
  spec: volumeName ? { volumeName } : {},
});

const MANIFEST = [
  "apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\nmetadata:\n  name: afk-pg\n  namespace: afk",
  "apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: openbao\n  namespace: afk",
  "apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: zot\n  namespace: afk",
  "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: afk-hub\n  namespace: afk",
].join("\n---\n");

const CLAIMS = [
  claim("afk-pg-1", "pv-pg", owner("postgresql.cnpg.io/v1", "Cluster", "afk-pg")),
  claim("afk-pg-1-wal", "pv-wal", owner("postgresql.cnpg.io/v1", "Cluster", "afk-pg")),
  // Owned through a middle owner, the Cluster's own backup, and not yet bound.
  claim("afk-pg-restore", null, owner("postgresql.cnpg.io/v1", "Backup", "afk-pg-nightly")),
  claim("data-openbao-0", "pv-bao", owner("apps/v1", "StatefulSet", "openbao")),
  // A StatefulSet that retains its claims never owns them: zot drops, and its claim stays.
  claim("data-zot-0", "pv-zot"),
  // A Cluster of another group, by the same name, is not the one dropped.
  claim("other-pg-1", "pv-other", owner("example.com/v1", "Cluster", "afk-pg")),
];

const POLICIES: Record<string, string> = { "pv-pg": "Delete", "pv-wal": "Retain", "pv-bao": "Delete", "pv-zot": "Delete", "pv-other": "Delete" };

function cluster(claims = CLAIMS) {
  const calls: string[][] = [];
  const k = (async (args: string[]) => {
    calls.push(args);
    const a = args.join(" ");
    if (a === "-n afk get persistentvolumeclaims -o json") return json({ items: claims });
    if (a === "-n afk get Backup.v1.postgresql.cnpg.io afk-pg-nightly -o json") return json({ metadata: { name: "afk-pg-nightly", ownerReferences: [owner("postgresql.cnpg.io/v1", "Cluster", "afk-pg")] } });
    if (a === "-n afk get Cluster.v1.example.com afk-pg -o json") return ran('Error from server (NotFound): clusters.example.com "afk-pg" not found', false);
    // Every chain is walked to its top, so the other dropped objects are read as owners too, once each.
    if (a === "-n afk get StatefulSet.v1.apps openbao -o json" || a === "-n afk get Cluster.v1.postgresql.cnpg.io afk-pg -o json") return json({ metadata: {} });
    const pv = /^get persistentvolume (\S+) -o json$/.exec(a);
    if (pv) return json({ spec: { persistentVolumeReclaimPolicy: POLICIES[pv[1]] } });
    throw new Error(`unexpected kubectl ${a}`);
  }) as never;
  const helm = (async (args: string[]) => {
    if (args[0] === "list") return json([{ chart: "afk-hub-0.1.0" }]);
    if (args[0] === "get") return ran(MANIFEST);
    throw new Error(`unexpected helm ${args.join(" ")}`);
  }) as never;
  return { k, helm, calls };
}

/** afk-hub at a take-down's last step, rendering nothing. */
const OUTPUT = ["### afk-release afk-hub afk /chart -", ""].join("\n");

describe("the claims a dropped object takes with it (AFK-5430)", () => {
  it("names a Cluster's claims and a deleting StatefulSet's under each, with their volumes, and nothing under a StatefulSet that retains", async () => {
    const { k, helm, calls } = cluster();
    const items = await changeItems(parseInstallOutput(OUTPUT), k, helm);
    expect(changeText(items)).toBe(
      [
        "[workload] Cluster/afk-pg in release afk-hub: - running  ⚠ destructive",
        "    deletes claim afk-pg-1, and volume pv-pg with it (reclaim policy Delete)",
        "    deletes claim afk-pg-1-wal; volume pv-wal stays (reclaim policy Retain)",
        "    deletes claim afk-pg-restore, which has no volume bound (owned through Backup/afk-pg-nightly)",
        "[workload] StatefulSet/openbao in release afk-hub: - running  ⚠ destructive",
        "    deletes claim data-openbao-0, and volume pv-bao with it (reclaim policy Delete)",
        "[workload] StatefulSet/zot in release afk-hub: - running  ⚠ destructive",
        "[workload] ConfigMap/afk-hub in release afk-hub: - running  ⚠ destructive",
      ].join("\n"),
    );
    // The namespace's claims are read once for the whole change set.
    expect(calls.filter((c) => c.includes("persistentvolumeclaims"))).toHaveLength(1);
    const owners = calls.filter((c) => c[2] === "get" && c[3] !== "persistentvolumeclaims").map((c) => c.join(" "));
    expect(owners).toEqual([...new Set(owners)]);
  });

  it("throws where the claims can't be read, rather than show a drop as taking nothing", async () => {
    const { helm } = cluster();
    const k = (async (args: string[]) => {
      if (args.includes("persistentvolumeclaims")) return ran("forbidden", false);
      return ran("");
    }) as never;
    await expect(changeItems(parseInstallOutput(OUTPUT), k, helm)).rejects.toThrow(/persistentvolumeclaims in afk failed: forbidden/);
  });
});
