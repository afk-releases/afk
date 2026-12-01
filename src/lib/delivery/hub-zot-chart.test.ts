import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as httpServer, type IncomingMessage } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { portPrinted, PRINTS_PORT } from "../../../cell-agent/free-ports.fixture.ts";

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

describe.skipIf(!helm)("the hub chart's own Zot (AFK-1817)", () => {
  const render = (...set: string[]) => {
    const out = execFileSync(
      "helm",
      ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), ...set.flatMap((s) => ["--set", s])],
      { encoding: "utf8" },
    );
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const zotConfig = (docs: any[]) => JSON.parse(find(docs, "ConfigMap", "zot-config").data["config.json"]);
  const disk = (docs: any[]) => find(docs, "Deployment", "zot").spec.template.spec.containers.find((c: any) => c.name === "disk");

  it("keeps every cell chart version, the newest 5 tags of everything else, and drops a pruned manifest within hours", () => {
    const { retention } = zotConfig(render()).storage;
    expect(retention.delay).toBe("3h");
    expect(retention.policies.map((p: any) => [p.repositories, p.keepTags])).toEqual([
      // Every cell chart version, and the agent image each one names (AFK-4677).
      [["afk/charts/**", "afk/agent"], [{ patterns: [".*"] }]],
      // Tags, and cosign's signatures beside them counted apart (AFK-1874).
      [["**"], [{ patterns: ["^(.{0,3}|.*[^g]|.*[^i]g|.*[^s]ig|.*[^.]sig)$"], mostRecentlyPushedCount: 5 }, { patterns: ["^sha256-[0-9a-f]{64}\\.sig$"], mostRecentlyPushedCount: 5 }]],
    ]);
    expect(retention.policies.every((p: any) => p.deleteUntagged && p.deleteReferrers)).toBe(true);
  });

  it("runs a disk sidecar that mounts the volume read-only, with no probe that could take Zot out of its Service", () => {
    const c = disk(render());
    expect(c.volumeMounts).toEqual([{ name: "data", mountPath: "/var/lib/registry", readOnly: true }]);
    expect(c.ports).toEqual([{ name: "disk", containerPort: 5001 }]);
    expect(c.readinessProbe).toBeUndefined();
    expect(c.livenessProbe).toBeUndefined();
    expect(c.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(c.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
  });

  it("answers on a Service of its own, which only afk's server may reach", () => {
    const docs = render();
    expect(find(docs, "Service", "zot-disk").spec).toEqual({ selector: { app: "zot" }, ports: [{ name: "disk", port: 5001, targetPort: "disk" }] });
    const policy = find(docs, "NetworkPolicy", "zot-disk-from-afk").spec;
    expect(policy.podSelector).toEqual({ matchLabels: { app: "zot" } });
    expect(policy.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { app: "afk-hub" } } }], ports: [{ port: 5001 }] }]);
    const afk = find(docs, "Deployment", "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
    expect(afk.env).toContainEqual({ name: "AFK_HUB_ZOT_DISK_URL", value: "http://zot-disk.afk.svc:5001/" });
  });

  it("says what df says of the volume, and refuses anything but GET", async () => {
    const script: string = disk(render()).command[2];
    const dir = mkdtempSync(path.join(tmpdir(), "afk-hub-zot-disk-"));
    const child = spawn(process.execPath, ["-e", script.replaceAll("/var/lib/registry", dir).replace("listen(5001)", `listen(0, "127.0.0.1", ${PRINTS_PORT})`)], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      // The sidecar binds port 0 and says which it took, so no other process can take it first (AFK-10378).
      const port = await portPrinted(child);
      const df = () => {
        const [, size, used, available] = execFileSync("df", ["-Pk", dir], { encoding: "utf8" }).trim().split("\n").at(-1)!.trim().split(/\s+/).map(Number);
        return { sizeBytes: size * 1024, usedBytes: used * 1024, availableBytes: available * 1024 };
      };
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      // The dir is on the machine's own disk, which the other checks write to while this one reads
      // (AFK-8931): the sidecar's figures must fall between df's just before and just after it.
      const within = (got: Record<string, number>, a: Record<string, number>, b: Record<string, number>) =>
        (["usedBytes", "availableBytes"] as const).every((k) => got[k] >= Math.min(a[k], b[k]) - (8 << 20) && got[k] <= Math.max(a[k], b[k]) + (8 << 20));
      let got: Record<string, number> = {};
      let before = df();
      let after = before;
      for (let i = 0; i < 5; i++) {
        before = df();
        got = await (await fetch(`http://127.0.0.1:${port}/`)).json();
        after = df();
        if (within(got, before, after)) break;
      }
      expect(got.sizeBytes).toBe(after.sizeBytes);
      expect(within(got, before, after), JSON.stringify({ before, got, after })).toBe(true);
      expect((await fetch(`http://127.0.0.1:${port}/`, { method: "POST" })).status).toBe(405);
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!helm)("the hub's Zot behind its gate (AFK-8361)", () => {
  const render = (values: string, ...set: string[]) => {
    const out = execFileSync("helm", ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])], { encoding: "utf8" });
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const AZURE = "examples/azure/hub/values.yaml";
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const pod = (docs: any[]) => find(docs, "Deployment", "zot").spec.template.spec;
  const container = (docs: any[], name: string) => pod(docs).containers.find((c: any) => c.name === name);

  it("puts Zot on loopback alone, with no TLS and no port of its own, and probes it through the gate", () => {
    const docs = render(AZURE);
    const http = JSON.parse(find(docs, "ConfigMap", "zot-config").data["config.json"]).http;
    expect(http).toMatchObject({ address: "127.0.0.1", port: "5002" });
    expect(http.tls).toBeUndefined();
    const zot = container(docs, "zot");
    expect(zot.ports).toBeUndefined();
    expect(zot.volumeMounts.map((m: any) => m.name)).toEqual(["config", "data"]);
    expect(zot.readinessProbe).toEqual({ httpGet: { port: 5000, path: "/v2/", scheme: "HTTPS" } });
    // A minute's grace, so the gate restarting never restarts Zot mid-copy.
    expect(zot.livenessProbe).toEqual({ httpGet: { port: 5000, path: "/v2/", scheme: "HTTPS" }, initialDelaySeconds: 10, periodSeconds: 10, failureThreshold: 6 });
  });

  it("serves the gate on Zot's port, from the upstream image pinned by digest, with only zot-tls mounted", () => {
    const docs = render(AZURE);
    const gate = container(docs, "gate");
    expect(gate.image).toBe(container(docs, "disk").image);
    expect(gate.image).toMatch(/^docker\.io\/library\/node:[^@]+@sha256:[0-9a-f]{64}$/);
    expect(gate.ports).toEqual([{ name: "registry", containerPort: 5000 }]);
    expect(gate.volumeMounts).toEqual([{ name: "tls", mountPath: "/etc/zot/tls", readOnly: true }]);
    expect(gate.securityContext).toEqual({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(gate.resources).toEqual({ requests: { cpu: "10m", memory: "256Mi" }, limits: { memory: "256Mi" } });
    expect(find(docs, "Service", "zot").spec.ports).toEqual([{ name: "https", port: 443, targetPort: "registry" }]);
  });

  it("admits the nodes to the gate: Cilium's host and remote-node on AKS and a full copy, the VPC on EKS, nothing on kind", () => {
    const cilium = {
      apiVersion: "cilium.io/v2",
      kind: "CiliumNetworkPolicy",
      metadata: { name: "zot-from-nodes", labels: { "app.kubernetes.io/part-of": "afk-hub", "app.kubernetes.io/managed-by": "Helm" } },
      spec: { endpointSelector: { matchLabels: { app: "zot" } }, ingress: [{ fromEntities: ["host", "remote-node"], toPorts: [{ ports: [{ port: "5000", protocol: "TCP" }] }] }] },
    };
    expect(find(render(AZURE), "CiliumNetworkPolicy", "zot-from-nodes")).toEqual(cilium);
    expect(find(render("deploy/copy/hub/values.yaml"), "CiliumNetworkPolicy", "zot-from-nodes")).toEqual(cilium);
    const aws = render("examples/aws/hub/values.yaml");
    expect(find(aws, "CiliumNetworkPolicy", "zot-from-nodes")).toBeUndefined();
    expect(find(aws, "NetworkPolicy", "zot-from-nodes").spec).toEqual({
      podSelector: { matchLabels: { app: "zot" } },
      policyTypes: ["Ingress"],
      ingress: [{ from: [{ ipBlock: { cidr: "10.40.0.0/16" } }], ports: [{ port: 5000, protocol: "TCP" }] }],
    });
    const local = render("deploy/local/hub/values.yaml");
    expect(local.filter((d) => d.metadata?.name === "zot-from-nodes")).toEqual([]);
    expect(local.filter((d) => d.kind === "CiliumNetworkPolicy")).toEqual([]);
    // The door still reaches it, on the same port.
    expect(find(render(AZURE), "NetworkPolicy", "zot-from-the-door").spec.ingress[0].ports).toEqual([{ port: 5000 }]);
  });

  describe("the gate itself", () => {
    // A source that isn't loopback: this machine's own address on another interface.
    const outside = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    const seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string; bytes: number }[] = [];

    let gatePort = () => 0;
    const run = async (fn: (call: (from: string, method: string, url: string, body?: string, headers?: Record<string, string>) => Promise<{ status: number; headers: IncomingMessage["headers"]; body: string; cn?: string }>, swap: () => void, stopZot: () => Promise<void>) => Promise<void>) => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-hub-zot-gate-"));
      const cert = (cn: string) => execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${cn}`, "-keyout", `${dir}/tls.key`, "-out", `${dir}/tls.crt`], { stdio: "ignore" });
      cert("zot-one");
      // Zot's stand-in on loopback: says what it got, and answers a push as Zot does.
      const zot = httpServer((req, res) => {
        let body = "";
        let bytes = 0;
        req.on("data", (c: Buffer) => {
          bytes += c.length;
          if (body.length < 1024) body += c;
        });
        // A Zot that breaks off after its headers, mid-body.
        if (req.url!.startsWith("/v2/break/")) {
          const length = req.url!.endsWith("/length");
          res.writeHead(200, length ? { "content-length": String(1 << 20) } : {});
          res.write(Buffer.alloc(1024, 1), () => setTimeout(() => res.socket!.destroy(), 50));
          return;
        }
        req.on("close", () => {
          if (!req.complete) seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "aborted", bytes });
        });
        req.on("end", () => {
          seen.push({ method: req.method!, url: req.url!, headers: req.headers, body, bytes });
          if (req.method === "POST") res.writeHead(202, { location: "/v2/afk/hub/blobs/uploads/u1", range: "0-0" }).end();
          else res.writeHead(200, { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0" }).end(req.method === "HEAD" ? undefined : `{"got":"${req.url}"}`);
        });
      });
      // In this process, on port 0, and the gate on port 0 too, saying which it took (AFK-10378).
      const zotPort = await new Promise<number>((r) => zot.listen(0, "127.0.0.1", () => r((zot.address() as AddressInfo).port)));
      let port = 0;
      gatePort = () => port;
      const docs = render(AZURE);
      const script: string = container(docs, "gate").command[2];
      const child = spawn(process.execPath, ["-e", script.replaceAll("/etc/zot/tls", dir).replace("port: 5002", `port: ${zotPort}`).replace("listen(5000)", `listen(0, ${PRINTS_PORT})`).replace("60_000", "200")], { stdio: ["ignore", "pipe", "pipe"] });
      const call = (from: string, method: string, url: string, body?: string, headers: Record<string, string> = {}) =>
        new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string; cn?: string }>((resolve, reject) => {
          // An agent of its own, so a proxy in the environment never carries the call.
          const req = httpsRequest({ host: from, port, method, path: url, agent: new Agent(), rejectUnauthorized: false, headers: { host: "zot.afk.localhost", ...headers } }, (res) => {
            let b = "";
            const cn = (res.socket as any).getPeerCertificate?.().subject?.CN;
            res.on("data", (c) => (b += c));
            res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: b, cn }));
          });
          req.on("error", reject);
          req.end(body);
        });
      try {
        port = await portPrinted(child);
        seen.length = 0;
        await fn(call, () => cert("zot-two"), () => new Promise<void>((r) => zot.close(() => r())));
      } finally {
        child.kill();
        zot.closeAllConnections();
        zot.close();
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("passes a port-forward's push whole, every header with it, and the answer's Location and Range back", async () => {
      await run(async (call) => {
        const res = await call("127.0.0.1", "POST", "/v2/afk/hub/blobs/uploads/", "layer", { "content-type": "application/octet-stream" });
        expect(res.status).toBe(202);
        expect(res.headers).toMatchObject({ location: "/v2/afk/hub/blobs/uploads/u1", range: "0-0" });
        expect(seen).toEqual([expect.objectContaining({ method: "POST", url: "/v2/afk/hub/blobs/uploads/", body: "layer", headers: expect.objectContaining({ host: "zot.afk.localhost", "content-type": "application/octet-stream" }) })]);
        expect((await call("127.0.0.1", "PUT", "/v2/afk/hub/manifests/x", "{}")).status).toBe(200);
        expect((await call("127.0.0.1", "DELETE", "/v2/afk/hub/manifests/x")).status).toBe(200);
      });
    });

    it("streams a chunked push of 256 MB through, as a release copy's layer goes", async () => {
      await run(async () => {
        const total = 256 << 20;
        const chunk = Buffer.alloc(1 << 20, 7);
        const status = await new Promise<number>((resolve, reject) => {
          const req = httpsRequest({ host: "127.0.0.1", port: gatePort(), method: "PATCH", path: "/v2/afk/hub/blobs/uploads/u1", agent: new Agent(), rejectUnauthorized: false, headers: { host: "zot.afk.localhost", "content-type": "application/octet-stream" } }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode!));
          });
          req.on("error", reject);
          let sent = 0;
          const more = () => {
            while (sent < total) {
              sent += chunk.length;
              if (!req.write(chunk)) return void req.once("drain", more);
            }
            req.end();
          };
          more();
        });
        expect(status).toBe(200);
        expect(seen.at(-1)).toMatchObject({ method: "PATCH", url: "/v2/afk/hub/blobs/uploads/u1", bytes: total });
        expect(seen.at(-1)!.headers["transfer-encoding"]).toBe("chunked");
      });
    }, 60_000);

    it.skipIf(!outside)("gives any other source GET and HEAD on /v2 alone, and 405 for anything else, which never reaches Zot", async () => {
      await run(async (call) => {
        const get = await call(outside!, "GET", "/v2/afk/hub/manifests/sha256:abc", undefined, { range: "bytes=0-9" });
        expect(get).toMatchObject({ status: 200, body: `{"got":"/v2/afk/hub/manifests/sha256:abc"}` });
        expect(seen.at(-1)!.headers).toMatchObject({ host: "zot.afk.localhost", range: "bytes=0-9" });
        expect((await call(outside!, "HEAD", "/v2/afk/hub/blobs/sha256:abc")).status).toBe(200);
        expect((await call(outside!, "GET", "/v2")).status).toBe(200);
        expect((await call(outside!, "GET", "/v2?n=1")).status).toBe(200);
        const reached = seen.length;
        for (const [method, url] of [["POST", "/v2/afk/hub/blobs/uploads/"], ["PUT", "/v2/afk/hub/manifests/x"], ["PATCH", "/v2/afk/hub/blobs/uploads/u1"], ["DELETE", "/v2/afk/hub/manifests/x"], ["GET", "/metrics"], ["GET", "/v2x"], ["GET", "/"]]) {
          const res = await call(outside!, method, url, method === "GET" ? undefined : "x");
          expect([method, url, res.status]).toEqual([method, url, 405]);
          expect(res.headers.allow).toBe("GET, HEAD");
        }
        expect(seen.length).toBe(reached);
        // A header naming loopback is only a header.
        expect((await call(outside!, "POST", "/v2/afk/hub/blobs/uploads/", "x", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" })).status).toBe(405);
      });
    });

    it("takes a renewed certificate without a restart", async () => {
      await run(async (call, swap) => {
        expect((await call("127.0.0.1", "GET", "/v2/")).cn).toBe("zot-one");
        swap();
        let cn: string | undefined;
        for (let i = 0; i < 50 && cn !== "zot-two"; i++) {
          await new Promise((r) => setTimeout(r, 100));
          cn = (await call("127.0.0.1", "GET", "/v2/", undefined, { connection: "close" })).cn;
        }
        expect(cn).toBe("zot-two");
      });
    });

    for (const kind of ["chunked", "length"]) {
      it(`breaks the answer where Zot breaks off after its headers (${kind})`, async () => {
        await run(async () => {
          const ended = await new Promise<string>((resolve) => {
            const req = httpsRequest({ host: "127.0.0.1", port: gatePort(), method: "GET", path: `/v2/break/${kind}`, agent: new Agent(), rejectUnauthorized: false }, (res) => {
              expect(res.statusCode).toBe(200);
              res.on("data", () => {});
              res.on("end", () => resolve("end"));
              res.on("error", () => resolve("broke"));
              res.on("aborted", () => resolve("broke"));
            });
            req.on("error", () => resolve("broke"));
            req.end();
            setTimeout(() => resolve("open"), 5_000);
          });
          expect(ended).toBe("broke");
        });
      });
    }

    it("breaks the push off at Zot where the writer breaks off mid-body", async () => {
      await run(async () => {
        const req = httpsRequest({ host: "127.0.0.1", port: gatePort(), method: "PATCH", path: "/v2/afk/hub/blobs/uploads/u2", agent: new Agent(), rejectUnauthorized: false, headers: { "content-length": String(1 << 20) } });
        req.on("error", () => {});
        req.write(Buffer.alloc(1024, 2));
        await new Promise((r) => setTimeout(r, 200));
        req.destroy();
        let got: (typeof seen)[number] | undefined;
        for (let i = 0; i < 50 && !got; i++) {
          await new Promise((r) => setTimeout(r, 100));
          got = seen.find((s) => s.url === "/v2/afk/hub/blobs/uploads/u2");
        }
        expect(got).toMatchObject({ method: "PATCH", body: "aborted" });
      });
    });

    it("answers 502 where Zot isn't answering", async () => {
      await run(async (call, _swap, stopZot) => {
        await stopZot();
        expect((await call("127.0.0.1", "GET", "/v2/")).status).toBe(502);
      });
    });
  });
});

describe.skipIf(!helm)("every probe in the hub chart (AFK-8519)", () => {
  // Each values file the hub chart is installed with: the examples, a copy's and kind's.
  const VALUES = ["examples/azure/hub/values.yaml", "examples/aws/hub/values.yaml", "deploy/copy/hub/values.yaml", "deploy/local/hub/values.yaml"];
  const render = (values: string) => {
    const out = execFileSync("helm", ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values)], { encoding: "utf8" });
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const podOf = (d: any) => (d.kind === "Pod" ? d.spec : d.kind === "CronJob" ? d.spec?.jobTemplate?.spec?.template?.spec : d.spec?.template?.spec);
  const PROBES = ["readinessProbe", "livenessProbe", "startupProbe"];

  /** Each probe whose port is a name its own container doesn't declare, as `<values> <kind>/<name> <container> <probe> <port>`. */
  const strays = (values: string) =>
    render(values).flatMap((d) => {
      const pod = podOf(d);
      return [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])].flatMap((c: any) => {
        const named = new Set((c.ports ?? []).map((p: any) => p.name).filter(Boolean));
        return PROBES.flatMap((probe) => {
          const port = c[probe]?.httpGet?.port ?? c[probe]?.tcpSocket?.port ?? c[probe]?.grpc?.port;
          return typeof port === "string" && !named.has(port) ? [`${values} ${d.kind}/${d.metadata.name} ${c.name} ${probe} ${port}`] : [];
        });
      });
    });

  // The kubelet looks a named port up only among the ports of the probe's own
  // container: Zot's probes named the gate's `registry`, so neither ran and
  // Zot never read Ready on staging (AFK-8519). A probe by number needs no such check.
  it.each(VALUES)("names only a port its own container declares, with %s", (values) => {
    expect(strays(values)).toEqual([]);
  });
});
