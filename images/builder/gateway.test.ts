import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dockerConfig, redacted, trustGateway } from "./gateway.mts";

// A toolchain build's way out of its cell (AFK-1457).

const proxy = "http://127.0.0.1:23128";
const gatewayProxy = "http://img-1:afkgw1.x@afk-gateway.ns.svc.cluster.local:3128";
const steps = `http://img-1:afkst1.${"s".repeat(43)}@afk-cell-agent.ns.svc:8085`;
const env = { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: "localhost,buildkit-fenced.ns.svc", AFK_STEP_PROXY: steps };

describe("the builder behind the gateway (AFK-1457)", () => {
  it("hands docker's CLI the steps' proxy, which it gives every build as the predefined args, and never its own loopback one (AFK-10183)", () => {
    const signIn = { auths: { "afk-cell-agent.ns.svc:8084": { auth: "YnVpbGQ6eA==" } } };
    expect(dockerConfig(signIn, env)).toEqual({ ...signIn, proxies: { default: { httpProxy: steps, httpsProxy: steps, noProxy: "localhost,buildkit-fenced.ns.svc" } } });
    expect(JSON.stringify(dockerConfig(signIn, env))).not.toMatch(/afkgw|127\.0\.0\.1/);
    expect(dockerConfig(signIn, {})).toEqual(signIn);
    // An agent from before AFK-10183 names no steps' proxy, and its build's own is the gateway's.
    expect(dockerConfig(signIn, { HTTPS_PROXY: gatewayProxy })).toMatchObject({ proxies: { default: { httpsProxy: gatewayProxy } } });
  });

  it("takes every credential out of a line for the log (AFK-1531)", () => {
    const line = redacted(`▶ docker buildx build --build-arg HTTPS_PROXY=${gatewayProxy} --build-arg X=afkgw1.a.b.c.build.1.2.ff .`);
    expect(line).not.toContain("afkgw1.x");
    expect(line).not.toContain("afkgw1.a.b");
    expect(line).toContain("http://img-1:***@afk-gateway.ns.svc.cluster.local:3128");
    expect(redacted("git clone https://user:s3cret@example.com/r.git")).toBe("git clone https://user:***@example.com/r.git");
    // A step credential (AFK-10183) and a gateway token of either version, wherever they stand.
    expect(redacted(`AFK_STEP_PROXY=afkst1.${"s".repeat(43)} afkgw2.a.b.c`)).toBe("AFK_STEP_PROXY=afkst1.*** afkgw2.***");
    expect(redacted(steps)).toBe("http://img-1:***@afk-cell-agent.ns.svc:8085");
    expect(redacted("docker buildx build --platform linux/arm64 /work")).toBe("docker buildx build --platform linux/arm64 /work");
  });

  it("writes the gateway's CA alone and beside the system's, where its env names them", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-builder-ca-"));
    try {
      const extra = path.join(dir, "ca", "gateway.crt");
      const bundle = path.join(dir, "ca", "bundle.crt");
      trustGateway({ ...env, AFK_GATEWAY_CA: "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----", NODE_EXTRA_CA_CERTS: extra, SSL_CERT_FILE: bundle });
      expect(readFileSync(extra, "utf8")).toContain("BEGIN CERTIFICATE-----\nX");
      expect(readFileSync(bundle, "utf8").trimEnd().endsWith("-----END CERTIFICATE-----")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
