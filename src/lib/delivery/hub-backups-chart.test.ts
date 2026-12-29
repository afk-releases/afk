import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { portPrinted, PRINTS_PORT } from "../../../cell-agent/free-ports.fixture.ts";
import { hubBackupsReadings, readHubBackups } from "../hub-backups";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart, where helm and openssl are on the machine (not in the lander's container).
const has = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const helm = has("helm", ["version", "--short"]);
const openssl = has("openssl", ["version"]);

const ROOT = path.join(__dirname, "../../..");

const render = (values = "examples/azure/hub/values.yaml", ...set: string[]) => {
  const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])]);
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};
const find = (docs: any[], kind: string, name: string, namespace?: string) =>
  docs.find((d) => d.kind === kind && d.metadata.name === name && d.metadata.namespace === namespace);
const serverEnv = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk").env as any[];

describe.skipIf(!helm)("the hub chart's backup reader (AFK-5072)", () => {
  it("runs as its own service account, which may only read afk-pg's Cluster and Backups here and the snapshot's CronJob in openbao", () => {
    const docs = render();
    const pod = find(docs, "Deployment", "afk-backup-reader").spec.template.spec;
    expect(pod.serviceAccountName).toBe("afk-backup-reader");
    expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000 });
    const [c] = pod.containers;
    expect(c.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(c.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(c.env).toEqual([{ name: "PARTS", value: "afk-pg,openbao" }]);
    expect(find(docs, "Role", "afk-backup-reader").rules).toEqual([
      { apiGroups: ["postgresql.cnpg.io"], resources: ["clusters"], resourceNames: ["afk-pg"], verbs: ["get"] },
      { apiGroups: ["postgresql.cnpg.io"], resources: ["backups"], verbs: ["list"] },
    ]);
    expect(find(docs, "Role", "afk-backup-reader", "openbao").rules).toEqual([
      { apiGroups: ["batch"], resources: ["cronjobs"], resourceNames: ["openbao-snapshot"], verbs: ["get"] },
    ]);
    for (const ns of [undefined, "openbao"]) {
      expect(find(docs, "RoleBinding", "afk-backup-reader", ns)).toMatchObject({
        roleRef: { kind: "Role", name: "afk-backup-reader" },
        subjects: [{ kind: "ServiceAccount", name: "afk-backup-reader", namespace: "afk" }],
      });
    }
    // Those two Roles are all it holds: nothing cluster-scoped, and no other binding names it.
    const bindings = docs.filter((d) => /RoleBinding$/.test(d.kind) && d.subjects?.some((s: any) => s.name === "afk-backup-reader"));
    expect(bindings.map((b) => [b.kind, b.metadata.namespace ?? "afk"])).toEqual([
      ["RoleBinding", "afk"],
      ["RoleBinding", "openbao"],
    ]);
  });

  it("answers on a Service of its own, which only afk's server may reach, and names it and its parts to the server", () => {
    const docs = render();
    expect(find(docs, "Service", "afk-backup-reader").spec).toEqual({ selector: { app: "afk-backup-reader" }, ports: [{ name: "backups", port: 5001, targetPort: "backups" }] });
    const policy = find(docs, "NetworkPolicy", "afk-backup-reader-from-afk").spec;
    expect(policy.podSelector).toEqual({ matchLabels: { app: "afk-backup-reader" } });
    expect(policy.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { app: "afk-hub" } } }], ports: [{ port: 5001 }] }]);
    expect(serverEnv(docs)).toContainEqual({ name: "AFK_HUB_BACKUPS_URL", value: "http://afk-backup-reader.afk.svc:5001/" });
    expect(serverEnv(docs)).toContainEqual({ name: "AFK_HUB_BACKUPS_PARTS", value: "afk-pg,openbao" });
  });

  it("reaches only the API server, on 443 or k3s's 6443 (AFK-15215), with no DNS, on AKS and on EKS", () => {
    const docs = render();
    const policy = find(docs, "CiliumNetworkPolicy", "afk-backup-reader-egress");
    expect(policy.spec).toEqual({
      endpointSelector: { matchLabels: { app: "afk-backup-reader" } },
      egress: [{ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }, { port: "6443", protocol: "TCP" }] }] }],
    });
    const others = docs.filter((d) => /NetworkPolicy$/.test(d.kind) && d !== policy && d.spec.egress);
    expect(others.filter((d) => (d.spec.podSelector ?? d.spec.endpointSelector)?.matchLabels?.app === "afk-backup-reader")).toEqual([]);

    const aws = render("examples/aws/hub/values.yaml");
    expect(find(aws, "CiliumNetworkPolicy", "afk-backup-reader-egress")).toBeUndefined();
    expect(find(aws, "NetworkPolicy", "afk-backup-reader-egress").spec).toEqual({
      podSelector: { matchLabels: { app: "afk-backup-reader" } },
      policyTypes: ["Egress"],
      // The VPC's range, and EKS's kubernetes Service, which sits outside it (AFK-6718).
      egress: [
        { to: [{ ipBlock: { cidr: expect.any(String) } }], ports: [{ port: 443, protocol: "TCP" }] },
        { to: [{ ipBlock: { cidr: "172.20.0.1/32" } }], ports: [{ port: 443, protocol: "TCP" }] },
      ],
    });
  });

  it("reads only OpenBao where the chart takes no base backups, and nothing where an installation turns it off", () => {
    const noBackups = render(undefined, "backup.enabled=false");
    expect(find(noBackups, "Role", "afk-backup-reader")).toBeUndefined();
    expect(find(noBackups, "Role", "afk-backup-reader", "openbao")).toBeDefined();
    expect(find(noBackups, "Deployment", "afk-backup-reader").spec.template.spec.containers[0].env).toEqual([{ name: "PARTS", value: "openbao" }]);
    expect(serverEnv(noBackups)).toContainEqual({ name: "AFK_HUB_BACKUPS_PARTS", value: "openbao" });

    const off = render(undefined, "backupReader.enabled=false");
    expect(off.filter((d) => /afk-backup-reader/.test(d.metadata.name))).toEqual([]);
    expect(serverEnv(off).map((e) => e.name).filter((n) => n.startsWith("AFK_HUB_BACKUPS"))).toEqual([]);
    // Values from before the key keep it on.
    expect(find(render(undefined, "backupReader=null"), "Deployment", "afk-backup-reader")).toBeDefined();
    // deploy/local has neither backups nor snapshots.
    expect(render("deploy/local/hub/values.yaml").filter((d) => /afk-backup-reader/.test(d.metadata.name))).toEqual([]);
  });

  it("lets afk's server read the scheduled export's CronJob itself, and nothing else, only where an export is scheduled (AFK-10245)", () => {
    const keys = ["export.archiveKey=QQ==", "export.signingKey=Uw=="];
    for (const values of [undefined, "deploy/local/hub/values.yaml"]) {
      const docs = render(values, ...keys, "export.schedule=0 3 * * *");
      expect(find(docs, "Role", "afk-hub-export").rules).toEqual([{ apiGroups: ["batch"], resources: ["cronjobs"], resourceNames: ["afk-export"], verbs: ["get"] }]);
      expect(find(docs, "RoleBinding", "afk-hub-export")).toMatchObject({
        roleRef: { kind: "Role", name: "afk-hub-export" },
        subjects: [{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }],
      });
      expect(serverEnv(docs)).toContainEqual({ name: "AFK_HUB_EXPORT", value: "afk-export" });
      // Not through the reader: its parts stay its own, and the sample still runs none.
      if (values) expect(docs.filter((d) => /afk-backup-reader/.test(d.metadata.name))).toEqual([]);
      else expect(find(docs, "Deployment", "afk-backup-reader").spec.template.spec.containers[0].env).toEqual([{ name: "PARTS", value: "afk-pg,openbao" }]);
    }
    // Keys with no schedule, as export.sh alone runs it, and no keys at all: nothing to watch.
    for (const docs of [render(undefined, ...keys), render()]) {
      expect(find(docs, "Role", "afk-hub-export")).toBeUndefined();
      expect(serverEnv(docs).map((e) => e.name)).not.toContain("AFK_HUB_EXPORT");
    }
  });

  describe.skipIf(!openssl)("its script, against a stand-in API server over TLS", () => {
    let dir: string;
    let server: Server;
    let child: ChildProcess;
    let readerPort: number;
    let cronJobStatus = 200;
    const seen: { path: string; auth: string | undefined }[] = [];
    const g = globalThis as unknown as { __afkHubBackups?: unknown };
    afterEach(() => void delete g.__afkHubBackups);

    const cluster = {
      metadata: { name: "afk-pg", creationTimestamp: "2026-10-20T10:00:00Z" },
      spec: { plugins: [{ name: "barman-cloud.cloudnative-pg.io", parameters: { barmanObjectName: "afk-backups" } }] },
      status: {
        conditions: [
          { type: "Ready", status: "True" },
          { type: "ContinuousArchiving", status: "True", reason: "ContinuousArchivingSuccess", message: "" },
          { type: "LastBackupSucceeded", status: "True", reason: "LastBackupSucceeded", message: "" },
        ],
      },
    };
    const backup = (name: string, phase: string, startedAt: string, stoppedAt: string | null, extra: object = {}) => ({
      metadata: { name, creationTimestamp: startedAt, labels: { "cnpg.io/scheduled-backup": "afk-pg-nightly" } },
      spec: { cluster: { name: "afk-pg" } },
      status: { phase, startedAt, stoppedAt, destinationPath: "https://store.blob.core.windows.net/afk-pg", ...extra },
    });
    const backups = {
      items: [
        backup("afk-pg-nightly-20261106020000", "completed", "2026-11-06T02:00:01Z", "2026-11-06T02:04:10Z"),
        backup("afk-pg-nightly-20261107020000", "completed", "2026-11-07T02:00:01Z", "2026-11-07T02:03:55Z"),
      ],
    };
    const cronJob = {
      metadata: { name: "openbao-snapshot", namespace: "openbao", creationTimestamp: "2026-10-20T10:00:00Z" },
      spec: { jobTemplate: { spec: { template: { spec: { containers: [{ env: [{ name: "AFK_SNAPSHOT_ACCOUNT", value: "x" }] }] } } } } },
      status: { lastScheduleTime: "2026-11-07T02:30:00Z", lastSuccessfulTime: "2026-11-07T02:30:41Z" },
    };

    beforeAll(async () => {
      dir = mkdtempSync(path.join(tmpdir(), "afk-backup-reader-"));
      const sa = path.join(dir, "sa");
      execFileSync("mkdir", ["-p", sa]);
      execFileSync(
        "openssl",
        ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=apiserver",
          "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
        { stdio: "ignore" },
      );
      writeFileSync(path.join(sa, "ca.crt"), readFileSync(path.join(dir, "cert.pem")));
      writeFileSync(path.join(sa, "token"), "the-token\n");
      writeFileSync(path.join(sa, "namespace"), "afk");

      server = createHttpsServer({ key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")) }, (req, res) => {
        seen.push({ path: req.url ?? "", auth: req.headers.authorization });
        if (req.url === "/apis/postgresql.cnpg.io/v1/namespaces/afk/clusters/afk-pg") return void res.end(JSON.stringify(cluster));
        if (req.url === "/apis/postgresql.cnpg.io/v1/namespaces/afk/backups?labelSelector=cnpg.io%2Fscheduled-backup%3Dafk-pg-nightly")
          return void res.end(JSON.stringify(backups));
        if (req.url === "/apis/batch/v1/namespaces/openbao/cronjobs/openbao-snapshot")
          return void res.writeHead(cronJobStatus).end(cronJobStatus === 200 ? JSON.stringify(cronJob) : "Forbidden");
        res.writeHead(404).end();
      });
      const apiPort = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

      const pod = find(render(), "Deployment", "afk-backup-reader").spec.template.spec.containers[0];
      const script: string = pod.command[2];
      child = spawn(
        process.execPath,
        ["-e", script.replaceAll("/var/run/secrets/kubernetes.io/serviceaccount", sa).replace("listen(5001)", `listen(0, "127.0.0.1", ${PRINTS_PORT})`)],
        { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PARTS: pod.env[0].value, KUBERNETES_SERVICE_HOST: "127.0.0.1", KUBERNETES_SERVICE_PORT: String(apiPort) } },
      );
      // The reader binds port 0 and says which it took, so no other process can take it first (AFK-10378).
      readerPort = await portPrinted(child);
    });

    afterAll(() => {
      child?.kill();
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("answers each part's times, phases and conditions, newest first, authorised as itself, and nothing else it read", async () => {
      cronJobStatus = 200;
      seen.length = 0;
      const res = await fetch(`http://127.0.0.1:${readerPort}/`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        parts: {
          "afk-pg": {
            cluster: {
              createdAt: "2026-10-20T10:00:00Z",
              conditions: [
                { type: "ContinuousArchiving", status: "True", reason: "ContinuousArchivingSuccess", message: null },
                { type: "LastBackupSucceeded", status: "True", reason: "LastBackupSucceeded", message: null },
              ],
            },
            backups: [
              { name: "afk-pg-nightly-20261107020000", createdAt: "2026-11-07T02:00:01Z", phase: "completed", startedAt: "2026-11-07T02:00:01Z", stoppedAt: "2026-11-07T02:03:55Z", error: null },
              { name: "afk-pg-nightly-20261106020000", createdAt: "2026-11-06T02:00:01Z", phase: "completed", startedAt: "2026-11-06T02:00:01Z", stoppedAt: "2026-11-06T02:04:10Z", error: null },
            ],
          },
          openbao: { cronJob: { createdAt: "2026-10-20T10:00:00Z", lastScheduleTime: "2026-11-07T02:30:00Z", lastSuccessfulTime: "2026-11-07T02:30:41Z" } },
        },
      });
      // No destination path, plugin parameters or job template leaves the reader.
      expect(JSON.stringify(body)).not.toMatch(/blob\.core|barman|AFK_SNAPSHOT/);
      expect(seen.every((s) => s.auth === "Bearer the-token")).toBe(true);
      expect(new Set(seen.map((s) => s.path.split("?")[0]))).toEqual(
        new Set([
          "/apis/postgresql.cnpg.io/v1/namespaces/afk/clusters/afk-pg",
          "/apis/postgresql.cnpg.io/v1/namespaces/afk/backups",
          "/apis/batch/v1/namespaces/openbao/cronjobs/openbao-snapshot",
        ]),
      );

      // And afk's server reads that answer as two good groups.
      const now = new Date("2026-11-07T09:00:00Z");
      await readHubBackups(`http://127.0.0.1:${readerPort}/`, ["afk-pg", "openbao"], now);
      expect(hubBackupsReadings(undefined, now, ["afk-pg", "openbao"]).map((r) => [r.groupKey, r.bad, r.label])).toEqual([
        ["hub-backups:afk-pg", false, "afk-pg's nightly base backup completed at 2026-11-07 02:03 UTC"],
        ["hub-backups:openbao", false, "OpenBao's nightly snapshot succeeded at 2026-11-07 02:30 UTC"],
      ]);
    });

    it("says why for the one part it can't read, still answers the other, and refuses anything but GET", async () => {
      cronJobStatus = 403;
      const res = await fetch(`http://127.0.0.1:${readerPort}/`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.parts.openbao).toEqual({ error: "/apis/batch/v1/namespaces/openbao/cronjobs/openbao-snapshot answered 403" });
      expect(body.parts["afk-pg"].backups).toHaveLength(2);
      expect((await fetch(`http://127.0.0.1:${readerPort}/`, { method: "POST" })).status).toBe(405);
    });
  });
});
