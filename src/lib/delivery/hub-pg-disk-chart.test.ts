import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { portPrinted, PRINTS_PORT } from "../../../cell-agent/free-ports.fixture.ts";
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

const render = (...set: string[]) => {
  const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), ...set.flatMap((s) => ["--set", s])]);
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);

describe.skipIf(!helm)("the hub chart's afk-pg disk reader (AFK-2740)", () => {
  it("runs as its own service account, which may only list pods here and get openbao-0, with a pinned image and no privilege", () => {
    const docs = render();
    const pod = find(docs, "Deployment", "afk-pg-disk").spec.template.spec;
    expect(pod.serviceAccountName).toBe("afk-pg-disk");
    expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000 });
    const [c] = pod.containers;
    expect(c.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(c.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(c.ports).toEqual([{ name: "disk", containerPort: 5001 }]);
    const roles = docs.filter((d) => d.kind === "Role" && d.metadata.name === "afk-pg-disk");
    expect(roles.map((r) => [r.metadata.namespace, r.rules])).toEqual([
      [undefined, [{ apiGroups: [""], resources: ["pods"], verbs: ["list"] }]],
      // OpenBao's pod alone, for the node its raft disk is on (AFK-9854).
      ["openbao", [{ apiGroups: [""], resources: ["pods"], resourceNames: ["openbao-0"], verbs: ["get"] }]],
    ]);
    const bindings = docs.filter((d) => d.kind === "RoleBinding" && d.metadata.name === "afk-pg-disk");
    expect(bindings.map((b) => [b.metadata.namespace, b.roleRef.name, b.subjects])).toEqual([
      [undefined, "afk-pg-disk", [{ kind: "ServiceAccount", name: "afk-pg-disk", namespace: "afk" }]],
      ["openbao", "afk-pg-disk", [{ kind: "ServiceAccount", name: "afk-pg-disk", namespace: "afk" }]],
    ]);
    // Nothing cluster-scoped: the hub's deliverer couldn't grant nodes/stats, so that is the bundle's.
    expect(docs.filter((d) => /^Cluster/.test(d.kind) && /pg-disk/.test(d.metadata.name))).toEqual([]);
  });

  it("answers on a Service of its own, which only afk's server may reach, and names it to the server", () => {
    const docs = render();
    expect(find(docs, "Service", "afk-pg-disk").spec).toEqual({ selector: { app: "afk-pg-disk" }, ports: [{ name: "disk", port: 5001, targetPort: "disk" }] });
    const policy = find(docs, "NetworkPolicy", "afk-pg-disk-from-afk").spec;
    expect(policy.podSelector).toEqual({ matchLabels: { app: "afk-pg-disk" } });
    expect(policy.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { app: "afk-hub" } } }], ports: [{ port: 5001 }] }]);
    const afk = find(docs, "Deployment", "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
    expect(afk.env).toContainEqual({ name: "AFK_HUB_PG_DISK_URL", value: "http://afk-pg-disk.afk.svc:5001/" });
  });

  it("reaches only the API server and the nodes' kubelets, with no DNS (AFK-2767)", () => {
    const docs = render();
    const policy = find(docs, "CiliumNetworkPolicy", "afk-pg-disk-egress");
    expect(policy.apiVersion).toBe("cilium.io/v2");
    expect(policy.spec).toEqual({
      endpointSelector: { matchLabels: { app: "afk-pg-disk" } },
      // 443 alone was AKS's view: where k3s's API server runs on the node, Cilium
      // hands policy its own 6443 after translating the Service's 443 (AFK-15215).
      egress: [
        { toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }, { port: "6443", protocol: "TCP" }] }] },
        { toEntities: ["host", "remote-node"], toPorts: [{ ports: [{ port: "10250", protocol: "TCP" }] }] },
      ],
    });
    // No other policy allows the reader egress, which would widen the fence.
    const others = docs.filter((d) => /NetworkPolicy$/.test(d.kind) && d !== policy && d.spec.egress);
    expect(others.filter((d) => d.metadata.namespace === undefined && Object.keys(d.spec.podSelector ?? d.spec.endpointSelector ?? {}).length === 0)).toEqual([]);
    expect(others.filter((d) => (d.spec.podSelector ?? d.spec.endpointSelector)?.matchLabels?.app === "afk-pg-disk")).toEqual([]);
  });

  it("is left out, and unnamed to the server, where an installation turns it off", () => {
    const docs = render("postgres.diskReader.enabled=false");
    expect(docs.filter((d) => /afk-pg-disk/.test(d.metadata.name))).toEqual([]);
    const afk = find(docs, "Deployment", "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
    expect(afk.env.map((e: any) => e.name)).not.toContain("AFK_HUB_PG_DISK_URL");
    // Values from before the key keep it on.
    expect(find(render("postgres.diskReader=null"), "Deployment", "afk-pg-disk")).toBeDefined();
  });

  it("is granted nodes/stats by the cluster-base bundle alone, and nothing else", () => {
    const docs = parseAllDocuments(readFileSync(path.join(ROOT, "deploy/cluster-base/pg-disk-reader.yaml"), "utf8")).map((d) => d.toJS());
    expect(find(docs, "ClusterRole", "afk-pg-disk").rules).toEqual([{ apiGroups: [""], resources: ["nodes/stats"], verbs: ["get"] }]);
    expect(find(docs, "ClusterRoleBinding", "afk-pg-disk")).toMatchObject({
      roleRef: { kind: "ClusterRole", name: "afk-pg-disk" },
      subjects: [{ kind: "ServiceAccount", name: "afk-pg-disk", namespace: "afk" }],
    });
    expect(readFileSync(path.join(ROOT, "deploy/cluster-base/install.sh"), "utf8")).toMatch(/manifest < "\$DIR\/pg-disk-reader\.yaml"/);
  });

  describe.skipIf(!openssl)("its script, against a stand-in API server and kubelet over TLS", () => {
    let dir: string;
    let server: Server;
    let child: ChildProcess;
    let readerPort: number;
    let summaryStatus = 200;
    let openbaoStatus = 200;
    const seen: { path: string; auth: string | undefined }[] = [];

    const pods = {
      items: [
        { metadata: { name: "afk-pg-1" }, status: { phase: "Running", hostIP: "127.0.0.1" } },
        { metadata: { name: "afk-pg-2" }, status: { phase: "Pending" } },
      ],
    };
    const openbaoPod = { metadata: { name: "openbao-0", namespace: "openbao" }, status: { phase: "Running", hostIP: "127.0.0.1" } };
    const vol = (name: string, claim: string | null, used: number, namespace = "afk") => ({
      name,
      ...(claim ? { pvcRef: { name: claim, namespace } } : {}),
      usedBytes: used,
      availableBytes: 1000 - used,
      capacityBytes: 1100,
    });
    const summary = {
      node: { nodeName: "aks-system-0" },
      pods: [
        { podRef: { name: "afk-pg-1", namespace: "afk" }, volume: [vol("pgdata", "afk-pg-1", 300), vol("pg-wal", "afk-pg-1-wal", 40), vol("scratch-data", null, 5)] },
        // Another client's pod on the same node: never in the answer.
        { podRef: { name: "afk-pg-1", namespace: "afk-cell-acme" }, volume: [vol("pgdata", "afk-pg-1", 999)] },
        { podRef: { name: "openbao-0", namespace: "openbao" }, volume: [vol("data", "data-openbao-0", 12, "openbao"), vol("config", null, 1)] },
      ],
    };

    beforeAll(async () => {
      dir = mkdtempSync(path.join(tmpdir(), "afk-pg-disk-"));
      const sa = path.join(dir, "sa");
      execFileSync("mkdir", ["-p", sa]);
      execFileSync(
        "openssl",
        ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=kubelet",
          "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
        { stdio: "ignore" },
      );
      writeFileSync(path.join(sa, "ca.crt"), readFileSync(path.join(dir, "cert.pem")));
      writeFileSync(path.join(sa, "token"), "the-token\n");
      writeFileSync(path.join(sa, "namespace"), "afk");

      // One stand-in plays both: the API server's pod list and the kubelet's summary.
      server = createHttpsServer({ key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")) }, (req, res) => {
        seen.push({ path: req.url ?? "", auth: req.headers.authorization });
        if (req.url === "/api/v1/namespaces/afk/pods?labelSelector=cnpg.io%2Fcluster%3Dafk-pg") return void res.end(JSON.stringify(pods));
        if (req.url === "/api/v1/namespaces/openbao/pods/openbao-0") return void res.writeHead(openbaoStatus).end(openbaoStatus === 200 ? JSON.stringify(openbaoPod) : "Forbidden");
        if (req.url === "/stats/summary") return void res.writeHead(summaryStatus).end(summaryStatus === 200 ? JSON.stringify(summary) : "Forbidden");
        res.writeHead(404).end();
      });
      const apiPort = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

      const script: string = find(render(), "Deployment", "afk-pg-disk").spec.template.spec.containers[0].command[2];
      child = spawn(
        process.execPath,
        ["-e", script.replaceAll("/var/run/secrets/kubernetes.io/serviceaccount", sa).replace("get(host, 10250,", `get(host, ${apiPort},`).replace("listen(5001)", `listen(0, "127.0.0.1", ${PRINTS_PORT})`)],
        { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PG_CLUSTER: "afk-pg", OPENBAO_NAMESPACE: "openbao", OPENBAO_POD: "openbao-0", KUBERNETES_SERVICE_HOST: "127.0.0.1", KUBERNETES_SERVICE_PORT: String(apiPort) } },
      );
      // The reader binds port 0 and says which it took, so no other process can take it first (AFK-10378).
      readerPort = await portPrinted(child);
    });

    afterAll(() => {
      child?.kill();
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("answers each running instance's two claims and openbao-0's raft claim, verified and authorised as itself, and nothing else it read", async () => {
      summaryStatus = 200;
      seen.length = 0;
      const res = await fetch(`http://127.0.0.1:${readerPort}/`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        instances: [
          {
            name: "afk-pg-1",
            data: { usedBytes: 300, availableBytes: 700, capacityBytes: 1100 },
            wal: { usedBytes: 40, availableBytes: 960, capacityBytes: 1100 },
          },
        ],
        openbao: { name: "openbao-0", data: { usedBytes: 12, availableBytes: 988, capacityBytes: 1100 } },
      });
      // One summary for the node both are on.
      expect(seen.map((s) => s.path).sort()).toEqual(["/api/v1/namespaces/afk/pods?labelSelector=cnpg.io%2Fcluster%3Dafk-pg", "/api/v1/namespaces/openbao/pods/openbao-0", "/stats/summary"]);
      expect(seen.every((s) => s.auth === "Bearer the-token")).toBe(true);
    });

    it("says why OpenBao's part failed in its place, and still answers afk-pg's", async () => {
      summaryStatus = 200;
      openbaoStatus = 403;
      try {
        const res = await fetch(`http://127.0.0.1:${readerPort}/`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.instances).toHaveLength(1);
        expect(body.openbao).toEqual({ error: expect.stringMatching(/^127\.0\.0\.1:\d+\/api\/v1\/namespaces\/openbao\/pods\/openbao-0 answered 403$/) });
      } finally {
        openbaoStatus = 200;
      }
    });

    it("says why where the kubelet refuses it, and refuses anything but GET", async () => {
      summaryStatus = 403;
      const res = await fetch(`http://127.0.0.1:${readerPort}/`);
      expect(res.status).toBe(502);
      const said = expect.stringMatching(/^127\.0\.0\.1:\d+\/stats\/summary answered 403$/);
      expect(await res.json()).toEqual({ error: said, openbao: { error: said } });
      expect((await fetch(`http://127.0.0.1:${readerPort}/`, { method: "POST" })).status).toBe(405);
    });

    it("refuses a server its CA didn't sign", async () => {
      summaryStatus = 200;
      writeFileSync(path.join(dir, "sa", "ca.crt"), execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=other", "-keyout", "/dev/null"]));
      try {
        const res = await fetch(`http://127.0.0.1:${readerPort}/`);
        expect(res.status).toBe(502);
        expect((await res.json()).error).toMatch(/certificate/i);
      } finally {
        writeFileSync(path.join(dir, "sa", "ca.crt"), readFileSync(path.join(dir, "cert.pem")));
      }
    });
  });
});
