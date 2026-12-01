import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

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
// Public halves, shaped as --new-keys prints them; nothing here opens or signs anything.
const ARCHIVE_KEY = "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAexampleexampleexample";
const SIGNING_KEY = "MCowBQYDK2VwAyEAexampleexampleexampleexampleexample=";
const keys = [`export.archiveKey=${ARCHIVE_KEY}`, `export.signingKey=${SIGNING_KEY}`];

describe.skipIf(!helm)("the hub chart's export (AFK-2636)", () => {
  const render = (values: string, ...set: string[]) => {
    const out = execFileSync(
      "helm",
      ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const example = (...set: string[]) => render("examples/azure/hub/values.yaml", ...set);
  // The sample as up.sh fills it in once hub.env names both public halves.
  const sample = (...set: string[]) =>
    render("deploy/local/hub/values.yaml", ...keys, "export.schedule=0 3 * * *", "export.hostPath=/afk-backups", ...set);
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const pod = (docs: any[]) => find(docs, "CronJob", "afk-export").spec.jobTemplate.spec.template.spec;
  const env = (c: any) => Object.fromEntries(c.env.map((e: any) => [e.name, e.value]));

  it("renders no export until both public halves are set", () => {
    for (const docs of [example(), example(keys[0]), example(keys[1])]) {
      expect(find(docs, "CronJob", "afk-export")).toBeUndefined();
      expect(find(docs, "ServiceAccount", "afk-export")).toBeUndefined();
    }
  });

  it("refuses a schedule without both public halves", () => {
    for (const set of [["export.schedule=0 3 * * *"], ["export.schedule=0 3 * * *", keys[0]], ["export.schedule=0 3 * * *", keys[1]]]) {
      expect(() => example(...set)).toThrow(/an unattended export refuses without both/);
    }
  });

  it("is suspended where no schedule is set, so only export.sh starts it", () => {
    const cron = find(example(...keys), "CronJob", "afk-export");
    expect(cron.spec.suspend).toBe(true);
    expect(cron.spec.concurrencyPolicy).toBe("Forbid");
  });

  it("joins the backups folder's group, as up.sh reads it in the node, only where it writes to a hostPath (AFK-10245)", () => {
    const security = (docs: any[]) => pod(docs).securityContext;
    for (const gid of ["0", "20"]) {
      expect(security(sample(`export.hostPathGroup=${gid}`))).toMatchObject({ runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, supplementalGroups: [Number(gid)] });
    }
    expect(security(sample())).not.toHaveProperty("supplementalGroups");
    expect(security(example(...keys, "export.hostPathGroup=20"))).not.toHaveProperty("supplementalGroups");
  });

  it("runs the sample's nightly into the kind-mounted folder, keeping seven", () => {
    const docs = sample();
    const cron = find(docs, "CronJob", "afk-export");
    expect(cron.spec).toMatchObject({ schedule: "0 3 * * *", suspend: false });
    const spec = pod(docs);
    expect(spec.volumes.find((v: any) => v.name === "out")).toEqual({ name: "out", hostPath: { path: "/afk-backups", type: "Directory" } });
    const pack = spec.containers[0];
    expect(pack.command).toEqual(["node", "seed/move-archive.mjs", "pack"]);
    expect(env(pack)).toMatchObject({
      AFK_EXPORT_ARCHIVE_KEY: ARCHIVE_KEY,
      AFK_EXPORT_SIGNING_KEY: SIGNING_KEY,
      AFK_EXPORT_HUB: "local",
      AFK_EXPORT_SEAL: "static",
      AFK_EXPORT_SCHEMA: "public",
      AFK_EXPORT_OUT: "/out",
      AFK_EXPORT_KEEP: "7",
      AFK_EXPORT_HOLD: "0",
    });
  });

  it("dumps the store before it reads the home volume, which it mounts read-only beside the server", () => {
    const spec = pod(sample());
    expect(spec.initContainers.map((c: any) => c.name)).toEqual(["dump"]);
    expect(spec.initContainers[0].command.join("\n")).toMatch(/pg_dump -Fc -n "\$SCHEMA"/);
    expect(spec.containers[0].volumeMounts.find((m: any) => m.name === "home")).toMatchObject({ mountPath: "/data", readOnly: true });
    expect(spec.volumes.find((v: any) => v.name === "home").persistentVolumeClaim).toEqual({ claimName: "afk-home", readOnly: true });
    expect(spec.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution[0]).toMatchObject({
      topologyKey: "kubernetes.io/hostname",
      labelSelector: { matchLabels: { app: "afk-hub" } },
    });
  });

  it("holds no credential in its environment or on a command line, and no API token", () => {
    const spec = pod(sample("server.claudeAccountsSecret=afk-hub-claude-accounts"));
    expect(spec.automountServiceAccountToken).toBe(false);
    for (const c of [...spec.initContainers, ...spec.containers]) {
      for (const e of c.env) expect(e.valueFrom).toBeUndefined();
    }
    const token = spec.volumes.find((v: any) => v.name === "openbao-token").projected.sources[0].serviceAccountToken;
    expect(token).toMatchObject({ audience: "openbao" });
    expect(spec.volumes.find((v: any) => v.name === "carry-accounts")).toEqual({
      name: "carry-accounts",
      secret: { secretName: "afk-hub-claude-accounts", optional: true },
    });
  });

  it("gives its service account no rights", () => {
    const docs = sample();
    const bound = docs.filter((d) => /RoleBinding$/.test(d.kind) && (d.subjects ?? []).some((s: any) => s.name === "afk-export"));
    expect(bound).toEqual([]);
  });

  it("reaches only OpenBao, afk-pg and the cluster's DNS", () => {
    const docs = sample();
    const egress = find(docs, "NetworkPolicy", "afk-export-egress");
    expect(egress.spec.podSelector).toEqual({ matchLabels: { "afk.dev/move": "export" } });
    expect(egress.spec.egress.map((r: any) => [r.to, r.ports.map((p: any) => p.port)])).toEqual([
      [[{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "openbao" } } }], [8200]],
      [[{ podSelector: { matchLabels: { "cnpg.io/cluster": "afk-pg" } } }], [5432]],
      [[{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }], [53, 53]],
    ]);
    // afk-pg's own policy is left alone; the move's pods come in by one of their own.
    expect(find(docs, "NetworkPolicy", "afk-pg-from-afk")).toEqual(find(render("deploy/local/hub/values.yaml"), "NetworkPolicy", "afk-pg-from-afk"));
    expect(find(docs, "NetworkPolicy", "afk-pg-from-move").spec.ingress[0].from[0].podSelector.matchExpressions).toEqual([
      { key: "afk.dev/move", operator: "In", values: ["export", "import"] },
    ]);
  });
});
