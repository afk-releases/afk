import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("a cell behind the installation's own proxy (AFK-2633)", () => {
  const render = (values: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-upstream-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]);
      return out.split(/\n---\n/).map((d) => parseYaml(d)).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
sessions: { memory: 8Gi }
`;
  const behind = `${base}upstream: { proxy: "http://proxy.corp.example:8080/", noProxy: [.corp.example], caConfigMap: corp-ca }
`;
  const deployment = (docs: any[], name: string) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === name).spec.template.spec;
  const env = (c: any) => Object.fromEntries((c.env ?? []).map((e: any) => [e.name, e.value ?? e.valueFrom]));
  const NO_PROXY = "localhost,127.0.0.1,.svc,.cluster.local,zot.fixture.example.test,.corp.example";

  it("tells the agent where the proxy is, that it takes no token, what goes past it and its CA", () => {
    const agent = env(deployment(render(behind), "afk-cell-agent").containers[0]);
    expect(agent.CELL_GATEWAY_UPSTREAM).toBe("proxy.corp.example:8080");
    expect(agent.CELL_GATEWAY_UPSTREAM_TOKEN).toBe("0");
    expect(agent.CELL_GATEWAY_UPSTREAM_NO_PROXY).toBe(NO_PROXY);
    expect(agent.CELL_GATEWAY_UPSTREAM_CA).toEqual({ configMapKeyRef: { name: "corp-ca", key: "ca.crt" } });
  });

  it("gathers the system's roots and the proxy's CA for the gateway's upstream TLS", () => {
    const gw = deployment(render(behind), "afk-gateway");
    const [init] = gw.initContainers;
    expect(init.command[2]).toBe("cat /etc/ssl/certs/ca-certificates.crt /etc/afk/upstream-ca/ca.crt > /etc/afk/upstream/bundle.crt && cp /etc/afk/upstream-ca/ca.crt /etc/afk/upstream/ca.crt");
    expect(init.volumeMounts.map((m: any) => m.mountPath)).toEqual(["/etc/afk/upstream", "/etc/afk/upstream-ca"]);
    expect(gw.containers[0].volumeMounts).toContainEqual({ name: "upstream", mountPath: "/etc/afk/upstream", readOnly: true });
    expect(gw.volumes).toContainEqual({ name: "upstream-ca", configMap: { name: "corp-ca", items: [{ key: "ca.crt", path: "ca.crt" }] } });
    // Never the proxy's variables: the gateway's own config sends what goes through it.
    expect(env(gw.containers[0]).HTTPS_PROXY).toBeUndefined();
  });

  it("sends Zot's mirror sync and the unfenced BuildKit through the proxy, trusting its CA", () => {
    const docs = render(behind);
    for (const name of ["zot", "buildkit"]) {
      const spec = deployment(docs, name);
      const e = env(spec.containers[0]);
      expect(e.HTTPS_PROXY, name).toBe("http://proxy.corp.example:8080");
      expect(e.http_proxy, name).toBe("http://proxy.corp.example:8080");
      expect(e.NO_PROXY, name).toBe(NO_PROXY);
      expect(e.SSL_CERT_FILE, name).toBe("/etc/afk/upstream/bundle.crt");
      expect(spec.initContainers.map((c: any) => c.name), name).toContain("upstream-ca");
    }
  });

  it("gathers the system's roots alone for a proxy that inspects nothing", () => {
    const docs = render(`${base}upstream: { proxy: "proxy.corp.example:8080" }\n`);
    const gw = deployment(docs, "afk-gateway");
    expect(gw.initContainers[0].command[2]).toBe("cat /etc/ssl/certs/ca-certificates.crt > /etc/afk/upstream/bundle.crt");
    expect(gw.initContainers[0].volumeMounts.map((m: any) => m.mountPath)).toEqual(["/etc/afk/upstream"]);
    expect(gw.volumes.some((v: any) => v.name === "upstream-ca")).toBe(false);
    // Its RUN steps keep their own bundles: there is no CA to add.
    const bk = deployment(docs, "buildkit");
    expect(bk.containers[0].args).not.toContain("--oci-worker-binary");
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "buildkitd").data["afk-runc"]).toBeUndefined();
  });

  it("runs the unfenced BuildKit's RUN steps through afk-runc, trusting the proxy's CA (AFK-3816)", () => {
    const docs = render(behind);
    const bk = deployment(docs, "buildkit");
    const c = bk.containers[0];
    expect(c.args.slice(c.args.indexOf("--oci-worker-binary"), c.args.indexOf("--oci-worker-binary") + 2)).toEqual(["--oci-worker-binary", "/etc/buildkit/afk-runc"]);
    expect(env(c).AFK_CA_DIR).toBe("/etc/afk/upstream");
    expect(c.volumeMounts).toContainEqual({ name: "upstream", mountPath: "/etc/afk/upstream", readOnly: true });
    expect(bk.volumes).toContainEqual({ name: "config", configMap: { name: "buildkitd", defaultMode: 365 } });
    const runc = docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "buildkitd").data["afk-runc"];
    expect(runc).toBe(readFileSync(path.join(__dirname, "../deploy/cell/chart/scripts/afk-runc.sh"), "utf8"));
    // The CA alone beside the bundle, which afk-runc reads as $AFK_CA_DIR/ca.crt.
    expect(bk.initContainers.find((i: any) => i.name === "upstream-ca").command[2]).toMatch(/cp \/etc\/afk\/upstream-ca\/ca.crt \/etc\/afk\/upstream\/ca.crt$/);
  });

  it("mounts the hour each Roles Anywhere certificate was traded for read-only in the gateway's pod alone, proxy or not (AFK-3892)", () => {
    for (const values of [base, behind]) {
      const docs = render(values);
      const gw = deployment(docs, "afk-gateway");
      expect(gw.containers[0].volumeMounts).toContainEqual({ name: "sessions", mountPath: "/etc/afk/sessions", readOnly: true });
      // As the credentials' volume is: Envoy reads it as the pod's group.
      const creds = gw.volumes.find((v: any) => v.name === "creds").secret.defaultMode;
      expect(gw.volumes).toContainEqual({ name: "sessions", secret: { secretName: "afk-gateway-sessions", optional: true, defaultMode: creds } });
      const elsewhere = docs.filter((d) => d.kind === "Deployment" && d.metadata.name !== "afk-gateway");
      expect(elsewhere.length).toBeGreaterThan(0);
      for (const d of elsewhere) expect(JSON.stringify(d), d.metadata.name).not.toContain("afk-gateway-sessions");
    }
  });

  it("renders nothing of it with no proxy and no CA", () => {
    const docs = render(base);
    for (const name of ["afk-cell-agent", "afk-gateway", "zot", "buildkit"]) {
      const spec = deployment(docs, name);
      expect(JSON.stringify(spec), name).not.toMatch(/upstream|HTTPS_PROXY|SSL_CERT_FILE|CELL_GATEWAY_UPSTREAM|afk-runc|AFK_CA_DIR/);
    }
    expect(deployment(docs, "buildkit").volumes).toContainEqual({ name: "config", configMap: { name: "buildkitd" } });
  });

  describe("on a network that re-signs TLS with no proxy to name (AFK-3817)", () => {
    const transparent = `${base}upstream: { caConfigMap: corp-ca }\n`;

    it("hands the agent the CA, and no proxy", () => {
      const agent = env(deployment(render(transparent), "afk-cell-agent").containers[0]);
      expect(agent.CELL_GATEWAY_UPSTREAM_CA).toEqual({ configMapKeyRef: { name: "corp-ca", key: "ca.crt" } });
      for (const k of ["CELL_GATEWAY_UPSTREAM", "CELL_GATEWAY_UPSTREAM_TOKEN", "CELL_GATEWAY_UPSTREAM_NO_PROXY"]) expect(agent[k], k).toBeUndefined();
    });

    it("gathers the system's roots and the CA for the gateway's direct upstream TLS", () => {
      const gw = deployment(render(transparent), "afk-gateway");
      const [init] = gw.initContainers;
      expect(init.command[2]).toBe("cat /etc/ssl/certs/ca-certificates.crt /etc/afk/upstream-ca/ca.crt > /etc/afk/upstream/bundle.crt && cp /etc/afk/upstream-ca/ca.crt /etc/afk/upstream/ca.crt");
      expect(init.volumeMounts.map((m: any) => m.mountPath)).toEqual(["/etc/afk/upstream", "/etc/afk/upstream-ca"]);
      expect(gw.containers[0].volumeMounts).toContainEqual({ name: "upstream", mountPath: "/etc/afk/upstream", readOnly: true });
      expect(gw.volumes).toContainEqual({ name: "upstream-ca", configMap: { name: "corp-ca", items: [{ key: "ca.crt", path: "ca.crt" }] } });
    });

    it("gives Zot and the unfenced BuildKit the bundle as SSL_CERT_FILE, and no proxy", () => {
      const docs = render(transparent);
      for (const name of ["zot", "buildkit"]) {
        const spec = deployment(docs, name);
        const e = env(spec.containers[0]);
        expect(e.SSL_CERT_FILE, name).toBe("/etc/afk/upstream/bundle.crt");
        for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy"]) expect(e[k], `${name} ${k}`).toBeUndefined();
        expect(spec.initContainers.map((c: any) => c.name), name).toContain("upstream-ca");
        expect(spec.containers[0].volumeMounts, name).toContainEqual({ name: "upstream", mountPath: "/etc/afk/upstream", readOnly: true });
      }
    });

    it("runs the unfenced BuildKit's RUN steps through afk-runc, trusting the CA (AFK-3816)", () => {
      const c = deployment(render(transparent), "buildkit").containers[0];
      expect(c.args).toContain("/etc/buildkit/afk-runc");
      expect(env(c).AFK_CA_DIR).toBe("/etc/afk/upstream");
    });
  });
});
