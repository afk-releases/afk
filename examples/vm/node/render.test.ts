import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

// The one node's k3s and kubelet configuration (AFK-13694), as
// examples/vm/node/render.sh writes it from node.env: one value sets the
// service-account issuer and its JWKS URL, k3s runs none of what Cilium
// replaces, and the kubelet takes deploy/local's swap and qos profile.

const RENDER = path.join(__dirname, "render.sh");
const dir = mkdtempSync(path.join(tmpdir(), "vm-node-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ISSUER = "https://fixtureissuer.z33.web.core.windows.net/";

function render(env: string, minFree = "67584") {
  const file = path.join(dir, "node.env");
  writeFileSync(file, env);
  const out = mkdtempSync(path.join(dir, "out-"));
  const r = spawnSync("bash", [RENDER, file, out, minFree], { cwd: dir, encoding: "utf8" });
  const at = (f: string) => parse(readFileSync(path.join(out, f), "utf8"));
  return { ...r, config: () => at("config.yaml"), kubelet: () => at("kubelet.conf") };
}

describe("examples/vm/node/render.sh (AFK-13694)", () => {
  it("sets the API server's issuer and its JWKS URL from AFK_VM_ISSUER alone (criterion 4)", () => {
    const r = render(`AFK_VM_ISSUER=${ISSUER}\n`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.config()["kube-apiserver-arg"]).toEqual([`service-account-issuer=${ISSUER}`, `service-account-jwks-uri=${ISSUER}openid/v1/jwks`]);
  });

  it("turns off flannel, k3s's network policy, kube-proxy, Traefik and ServiceLB, k3s's own CoreDNS, Gateway API CRDs and RuntimeClasses (criterion 2)", () => {
    const c = render(`AFK_VM_ISSUER=${ISSUER}\n`).config();
    expect(c).toMatchObject({ "flannel-backend": "none", "disable-network-policy": true, "disable-kube-proxy": true, "cluster-cidr": "10.244.0.0/16", "service-cidr": "10.0.0.0/16", "cluster-dns": "10.0.0.10" });
    expect(c.disable).toEqual(expect.arrayContaining(["traefik", "servicelb", "coredns", "gateway-api-crd", "runtimes"]));
    expect(c["pause-image"]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("gives the kubelet LimitedSwap, Memory QoS and deploy/local's thresholds, hard eviction just below min_free_kbytes (criterion 3)", () => {
    const k = render(`AFK_VM_ISSUER=${ISSUER}\nAFK_VM_THROTTLE=0.5\n`).kubelet();
    expect(k).toMatchObject({
      kind: "KubeletConfiguration",
      failSwapOn: false,
      memorySwap: { swapBehavior: "LimitedSwap" },
      featureGates: { MemoryQoS: true },
      memoryThrottlingFactor: 0.5,
      evictionHard: { "memory.available": "60825Ki" },
      evictionSoft: { "memory.available": "524288Ki" },
      evictionSoftGracePeriod: { "memory.available": "1m30s" },
    });
    expect(render(`AFK_VM_ISSUER=${ISSUER}\n`).kubelet().memoryThrottlingFactor).toBe(0.4);
  });

  it("refuses an issuer without its trailing slash, or not https, and a throttle past 1", () => {
    for (const env of [`AFK_VM_ISSUER=${ISSUER.slice(0, -1)}\n`, "AFK_VM_ISSUER=http://fixtureissuer.example/\n", `AFK_VM_ISSUER=${ISSUER}\nAFK_VM_THROTTLE=1.5\n`, ""]) {
      const r = render(env);
      expect(r.status, env).not.toBe(0);
      expect(r.stderr, env).toMatch(/AFK_VM_ISSUER|AFK_VM_THROTTLE/);
    }
  });
});
