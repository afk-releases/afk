import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { HUB_PG_DISK_ALERT_PCT } from "../hub-pg-disk";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

describe.skipIf(!helm)("the hub chart's afk-pg (AFK-2538)", () => {
  const render = (values: string, ...set: string[]) => {
    const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])]);
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const example = (...set: string[]) => render("examples/azure/hub/values.yaml", ...set);
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const cluster = (docs: any[]) => find(docs, "Cluster", "afk-pg").spec;
  const recovery = [
    "postgres.recovery.enabled=true",
    "postgres.recovery.destinationPath=https://afkexamplebackups.blob.core.windows.net/pgbackups",
    "postgres.recovery.serverName=afk-pg",
    "backup.serverName=example-hub-afk",
  ];

  it("starts empty by initdb, archiving to its own folder, unless recovery is set", () => {
    const docs = example();
    const spec = cluster(docs);
    expect(spec.bootstrap).toEqual({ initdb: { database: "afk_fixture", owner: "afk" } });
    expect(spec.replica).toBeUndefined();
    expect(spec.externalClusters).toBeUndefined();
    expect(find(docs, "ObjectStore", "afk-origin")).toBeUndefined();
    expect(spec.plugins).toEqual([
      { name: "barman-cloud.cloudnative-pg.io", isWALArchiver: true, parameters: { barmanObjectName: "afk-backups", serverName: "example-hub" } },
    ]);
    expect(spec.postgresql.parameters).toEqual({ shared_buffers: "256MB", max_connections: "100" });
  });

  it("recovers from the origin's archive as a replica cluster, through the backup identity, archiving to a folder of its own", () => {
    const docs = example(...recovery);
    const spec = cluster(docs);
    expect(spec.bootstrap).toEqual({ recovery: { source: "origin", database: "afk_fixture", owner: "afk" } });
    expect(spec.replica).toEqual({ enabled: true, source: "origin" });
    expect(spec.externalClusters).toEqual([
      { name: "origin", plugin: { name: "barman-cloud.cloudnative-pg.io", parameters: { barmanObjectName: "afk-origin", serverName: "afk-pg" } } },
    ]);
    expect(spec.inheritedMetadata.labels).toEqual({ "azure.workload.identity/use": "true" });
    expect(spec.serviceAccountTemplate.metadata.annotations["azure.workload.identity/client-id"]).toBe("00000000-0000-0000-0000-000000000000");
    expect(spec.plugins[0].parameters).toEqual({ barmanObjectName: "afk-backups", serverName: "example-hub-afk" });
  });

  it("reads the origin through a store with no retention policy, so nothing here prunes it", () => {
    const origin = find(example(...recovery), "ObjectStore", "afk-origin").spec;
    expect(origin.retentionPolicy).toBeUndefined();
    expect(origin.configuration).toMatchObject({
      destinationPath: "https://afkexamplebackups.blob.core.windows.net/pgbackups",
      azureCredentials: { inheritFromAzureAD: true },
    });
  });

  it("promotes on recovery.replica false, keeping the bootstrap it was made with", () => {
    const spec = cluster(example(...recovery, "postgres.recovery.replica=false"));
    expect(spec.replica).toEqual({ enabled: false, source: "origin" });
    expect(spec.bootstrap.recovery.source).toBe("origin");
    expect(spec.externalClusters[0].name).toBe("origin");
  });

  it("annotates a promote with what the promote guard holds it to, and nothing else (AFK-3355)", () => {
    const promote = find(example(...recovery, "postgres.recovery.replica=false", "postgres.recovery.finalLsn=0/3000060"), "Cluster", "afk-pg");
    expect(promote.metadata.annotations).toEqual({
      "afk.dev/final-lsn": "0/3000060",
      "afk.dev/hub": "https://machines.afk.example.com",
      "cnpg.io/skipEmptyWalArchiveCheck": "enabled",
      // CloudNativePG's restart mark (AFK-10893), which a new Cluster starts with.
      "kubectl.kubernetes.io/restartedAt": "2026-11-27T00:00:00Z",
    });
    // Unset, it renders empty, and the guard refuses it.
    expect(find(example(...recovery, "postgres.recovery.replica=false"), "Cluster", "afk-pg").metadata.annotations["afk.dev/final-lsn"]).toBe("");
    expect(find(example(...recovery), "Cluster", "afk-pg").metadata.annotations["afk.dev/final-lsn"]).toBeUndefined();
    expect(find(example(), "Cluster", "afk-pg").metadata.annotations["afk.dev/final-lsn"]).toBeUndefined();
  });

  it("skips the empty-archive check where it would list an Azure container's root, which its identity can't (AFK-1984)", () => {
    const skips = (...set: string[]) => find(example(...set), "Cluster", "afk-pg").metadata.annotations?.["cnpg.io/skipEmptyWalArchiveCheck"];
    expect(skips()).toBe("enabled");
    expect(skips(...recovery)).toBe("enabled");
    expect(skips("backup.destinationPath=https://afkexamplebackups.blob.core.windows.net/pgbackups/")).toBe("enabled");
    // A folder in the path is listed from that folder, and S3 keeps its check.
    expect(skips("backup.destinationPath=https://afkexamplebackups.blob.core.windows.net/pgbackups/hubs")).toBeUndefined();
    expect(skips("backup.destinationPath=s3://afk-example-hub-backups/example-hub")).toBeUndefined();
    // Nothing archives, so nothing is checked.
    expect(skips(...recovery, "backup.enabled=false")).toBeUndefined();
    expect(find(render("examples/aws/hub/values.yaml", "postgres.restartedAt="), "Cluster", "afk-pg").metadata.annotations).toBeUndefined();
  });

  it("recovers with archiving off, still through the backup identity", () => {
    const docs = example(...recovery, "backup.enabled=false");
    const spec = cluster(docs);
    expect(spec.bootstrap.recovery.source).toBe("origin");
    expect(spec.plugins).toBeUndefined();
    expect(spec.serviceAccountTemplate.metadata.annotations["azure.workload.identity/client-id"]).toBe("00000000-0000-0000-0000-000000000000");
    expect(find(docs, "ObjectStore", "afk-backups")).toBeUndefined();
    expect(find(docs, "ScheduledBackup", "afk-pg-nightly")).toBeUndefined();
    expect(find(docs, "ObjectStore", "afk-origin")).toBeDefined();
  });

  it("refuses recovery with no origin named", () => {
    expect(() => example("postgres.recovery.enabled=true", "postgres.recovery.serverName=afk-pg")).toThrow(/postgres.recovery.destinationPath is required/);
    expect(() => example("postgres.recovery.enabled=true", "postgres.recovery.destinationPath=https://x.blob.core.windows.net/c")).toThrow(/postgres.recovery.serverName is required/);
  });

  it("refuses to archive into the archive it recovers from, a trailing slash naming the same folder (AFK-3109)", () => {
    const origin = "https://afkexamplebackups.blob.core.windows.net/pgbackups";
    const same = ["postgres.recovery.enabled=true", "postgres.recovery.serverName=afk-pg", "backup.serverName=afk-pg"];
    const refusal = new RegExp(`destinationPath ${origin}/? and serverName afk-pg`);
    expect(() => example(...same, `postgres.recovery.destinationPath=${origin}`, `backup.destinationPath=${origin}`)).toThrow(refusal);
    expect(() => example(...same, `postgres.recovery.destinationPath=${origin}/`, `backup.destinationPath=${origin}`)).toThrow(refusal);
  });

  it("recovers from the folder beside its own, the same destinationPath under another serverName", () => {
    const origin = "https://afkexamplebackups.blob.core.windows.net/pgbackups";
    const docs = example(...recovery, `backup.destinationPath=${origin}`);
    expect(find(docs, "ObjectStore", "afk-backups").spec.configuration.destinationPath).toBe(origin);
    expect(find(docs, "ObjectStore", "afk-origin").spec.configuration.destinationPath).toBe(origin);
    expect(cluster(docs).plugins[0].parameters.serverName).toBe("example-hub-afk");
  });

  it("renders with the server held at no replicas, as the copy and the switch both hold it", () => {
    const docs = example(...recovery, "server.replicas=0");
    expect(find(docs, "Deployment", "afk-hub").spec.replicas).toBe(0);
    expect(cluster(docs).replica.enabled).toBe(true);
  });

  it("takes Postgres's settings from its values", () => {
    const spec = cluster(example("postgres.parameters.shared_buffers=512MB", "postgres.parameters.effective_cache_size=2GB"));
    expect(spec.postgresql.parameters).toEqual({ shared_buffers: "512MB", max_connections: "100", effective_cache_size: "2GB" });
  });

  it("caps the WAL a replica's slot holds so the WAL volume's worst case stays under the disk alert's line, with two instances alone (AFK-14059)", () => {
    const cap = (...set: string[]) => cluster(example(...set)).postgresql.parameters.max_slot_wal_keep_size;
    const mb = (size: string) => Number(size.replace(/MB$/, ""));
    // The worst case: the cap, one checkpoint cycle written before the invalidating checkpoint, and max_wal_size of recycled segments.
    for (const [wal, maxWal, want] of [["5Gi", 1024, "2048MB"], ["10Gi", 1024, "5120MB"], ["16Gi", 1024, "8192MB"], ["2Gi", 256, "1024MB"]] as const) {
      const set = ["postgres.instances=2", `postgres.walStorage=${wal}`, ...(maxWal === 1024 ? [] : [`postgres.parameters.max_wal_size=${maxWal}MB`])];
      expect(cap(...set)).toBe(want);
      expect(mb(want) + 2 * maxWal).toBeLessThanOrEqual((HUB_PG_DISK_ALERT_PCT / 100) * Number(wal.replace(/Gi$/, "")) * 1024);
    }
    // One instance has no replica's slot, so nothing is capped: the chart's default, a copy's and the local sample's.
    expect([cap(), cap("postgres.walStorage=1Gi"), cluster(render("deploy/local/hub/values.yaml")).postgresql.parameters.max_slot_wal_keep_size]).toEqual([undefined, undefined, undefined]);
    // max_wal_size is read in Postgres's own units, and a cap the installation sets wins.
    const two = ["postgres.instances=2", "postgres.walStorage=10Gi"];
    expect([
      cap(...two, "postgres.parameters.max_wal_size=2GB"),
      cap(...two, "postgres.parameters.max_wal_size=2048"),
      cap(...two, "postgres.parameters.max_wal_size=2097152kB"),
      cap(...two, "postgres.parameters.max_slot_wal_keep_size=3GB"),
      cap("postgres.instances=2", "postgres.walStorage=10240Mi"),
      cap("postgres.instances=2", "postgres.walStorage=1Ti"),
      cap("postgres.instances=2", "postgres.walStorage=5Ti", "postgres.parameters.max_wal_size=1TB"),
    ]).toEqual(["4096MB", "4096MB", "4096MB", "3GB", "5120MB", "524288MB", "2097152MB"]);
  });

  it("refuses two instances on a WAL volume that leaves a slot under 1GB, or a size it can't read (AFK-14059)", () => {
    const refusal = (...set: string[]) => {
      try {
        example("postgres.instances=2", ...set);
        return "rendered";
      } catch (e) {
        return String((e as Error).message).match(/postgres\.(walStorage|parameters\.max_wal_size) [^\n]*/)?.[0];
      }
    };
    expect([refusal("postgres.walStorage=1Gi"), refusal("postgres.walStorage=3Gi"), refusal("postgres.walStorage=4Gi", "postgres.parameters.max_wal_size=2GB"), refusal("postgres.walStorage=10G"), refusal("postgres.parameters.max_wal_size=1gb")]).toEqual([
      "postgres.walStorage 1Gi leaves a replication slot -1229MB of WAL, under 1GB, beside max_wal_size 1GB at 2 instances: raise postgres.walStorage",
      "postgres.walStorage 3Gi leaves a replication slot 409MB of WAL, under 1GB, beside max_wal_size 1GB at 2 instances: raise postgres.walStorage",
      "postgres.walStorage 4Gi leaves a replication slot -820MB of WAL, under 1GB, beside max_wal_size 2GB at 2 instances: raise postgres.walStorage",
      "postgres.walStorage 10G is not a size in Mi, Gi or Ti, so the WAL a replication slot may hold can't be set from it",
      "postgres.parameters.max_wal_size 1gb is not a size in kB, MB, GB or TB",
    ]);
  });

  it("switches the primary over to a replica at a roll, and restarts it where there is no replica (AFK-12325)", () => {
    const method = (...set: string[]) => cluster(example(...set)).primaryUpdateMethod;
    const local = cluster(render("deploy/local/hub/values.yaml")).primaryUpdateMethod;
    expect([method(), method("postgres.instances=2"), method("postgres.instances=3", "postgres.liveness.isolationCheck.requestTimeout=1000"), local]).toEqual(["restart", "switchover", "switchover", "restart"]);
  });

  it("keeps the primary through a stall of about 50 s, and hands over after 5 s of smart shutdown (AFK-13902)", () => {
    const liveness = { periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6, isolationCheck: { enabled: true, requestTimeout: 2000, connectionTimeout: 1000 } };
    for (const spec of [cluster(example()), cluster(example("postgres.instances=2"))]) {
      expect(spec.probes).toEqual({ liveness });
      expect(spec.smartShutdownTimeout).toBe(5);
    }
    const set = cluster(example("postgres.instances=2", "postgres.liveness.failureThreshold=9", "postgres.smartShutdownTimeout=10"));
    expect([set.probes.liveness.failureThreshold, set.smartShutdownTimeout]).toEqual([9, 10]);
  });

  it("refuses isolation pings that would run past the probe's timeout, as three instances at 2 s each would (AFK-13902)", () => {
    expect(() => example("postgres.instances=3")).toThrow(/3 pings of up to 2000 ms each run past the probe's timeoutSeconds of 5/);
    expect(cluster(example("postgres.instances=3", "postgres.liveness.isolationCheck.requestTimeout=1000")).probes.liveness.isolationCheck.requestTimeout).toBe(1000);
  });

  it("admits each instance's manager from the operator and from afk-pg's other instances alone, for the isolation ping (AFK-13936)", () => {
    for (const docs of [example("postgres.instances=2"), render("deploy/local/hub/values.yaml")]) {
      const ingress = find(docs, "NetworkPolicy", "afk-pg-from-afk").spec.ingress;
      expect(ingress.filter((rule: any) => rule.ports.some((p: any) => p.port === 8000))).toEqual([
        {
          from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "cnpg-system" } } }, { podSelector: { matchLabels: { "cnpg.io/cluster": "afk-pg" } } }],
          ports: [{ port: 8000 }],
        },
      ]);
    }
  });

  it("runs afk-pg wherever it fits, with the sidecar's own sizes, unless placed (AFK-2760)", () => {
    const docs = example();
    expect(cluster(docs).affinity).toBeUndefined();
    expect(find(docs, "ObjectStore", "afk-backups").spec.instanceSidecarConfiguration.resources).toEqual({
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: "250m", memory: "256Mi" },
    });
  });

  it("places afk-pg on a pool of its own, and sizes both stores' sidecars equal for a Guaranteed pod (AFK-2760)", () => {
    const docs = example(
      ...recovery,
      "postgres.nodeSelector.afk\\.dev-squad\\.com/store=afk-pg",
      "postgres.tolerations[0].key=afk.dev-squad.com/store",
      "postgres.tolerations[0].value=afk-pg",
      "postgres.tolerations[0].effect=NoSchedule",
      "backup.sidecarResources.requests.cpu=250m",
      "backup.sidecarResources.requests.memory=512Mi",
      "backup.sidecarResources.limits.memory=512Mi",
    );
    expect(cluster(docs).affinity).toEqual({
      nodeSelector: { "afk.dev-squad.com/store": "afk-pg" },
      tolerations: [{ key: "afk.dev-squad.com/store", value: "afk-pg", effect: "NoSchedule" }],
    });
    for (const name of ["afk-backups", "afk-origin"])
      expect(find(docs, "ObjectStore", name).spec.instanceSidecarConfiguration.resources).toEqual({
        requests: { cpu: "250m", memory: "512Mi" },
        limits: { cpu: "250m", memory: "512Mi" },
      });
  });

  it("leaves the local sample, with archiving off and no origin, an initdb cluster with no identity", () => {
    const spec = cluster(render("deploy/local/hub/values.yaml"));
    expect(Object.keys(spec.bootstrap)).toEqual(["initdb"]);
    expect(spec.replica).toBeUndefined();
    expect(spec.serviceAccountTemplate).toBeUndefined();
    expect(spec.plugins).toBeUndefined();
  });
});
