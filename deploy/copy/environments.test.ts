import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { helmTemplate } from "../../src/lib/delivery/helm-template.fixture";

const INSTALL = readFileSync(path.join(__dirname, "install.sh"), "utf8");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// The copy's environments (AFK-13741): the cell's own Gateway behind a
// ClusterIP Service the copy's DNS sends env.afk.localhost to, ahead of the
// door's catch-all, since CoreDNS takes the first rewrite a name matches.
const COREDNS = INSTALL.match(/^ {2}afk\.override: \|\n([\s\S]*?)\nYAML$/m)![1].split("\n").map((l) => l.trim());

/** What the copy's CoreDNS answers a name with: the first rewrite it matches, or the name itself. */
function rewritten(lines: string[], name: string): string {
  for (const l of lines) {
    const exact = /^rewrite name exact (\S+) (\S+)$/.exec(l);
    if (exact && `${exact[1]}.` === name) return exact[2];
    const regex = /^rewrite name regex (\S+) (\S+) answer auto$/.exec(l);
    if (regex && new RegExp(regex[1]).test(name)) return regex[2];
  }
  return name;
}

const COPY_VALUES = parseYaml(readFileSync(path.join(__dirname, "cells/copy/values.yaml"), "utf8"));
const renderCell = (values: string[], part: "fence" | "cell" = "fence") =>
  helmTemplate(["template", "f", path.join(__dirname, "../cell/chart"), "-n", "afk-cell-copy", ...values.flatMap((v) => ["-f", v]), "--set", `part=${part}`, "--set", "agentImage=fixture/agent:1"])
    .split(/\n---\n/)
    .map((d) => parseYaml(d))
    .filter(Boolean);

describe("the copy's environments (AFK-13741)", () => {
  it("sends an environment's name to the environments' Service and every other afk.localhost name to the door", () => {
    const service = `${COPY_VALUES.environments.gateway.envoyProxy.provider.kubernetes.envoyService.name}.envoy-gateway-system.svc.cluster.local`;
    expect(service).toBe("afk-environments.envoy-gateway-system.svc.cluster.local");
    expect(rewritten(COREDNS, `do-copy-1-fixture-virtual.${COPY_VALUES.environments.domain}.`)).toBe(service);
    expect(rewritten(COREDNS, "afk.localhost.")).toBe("afk-door.envoy-gateway-system.svc.cluster.local");
    expect(rewritten(COREDNS, "machines.afk.localhost.")).toBe("afk-door.envoy-gateway-system.svc.cluster.local");
    expect(rewritten(COREDNS, "zot.copy.afk.localhost.")).toBe("zot.afk-cell-copy.svc.cluster.local");
  });

  it("would send an environment's name to the door with the two rules the other way round", () => {
    const env = COREDNS.findIndex((l) => l.includes("env\\.afk\\.localhost"));
    const swapped = [...COREDNS];
    [swapped[env], swapped[env + 1]] = [swapped[env + 1], swapped[env]];
    expect(rewritten(swapped, "do-copy-1-fixture-virtual.env.afk.localhost.")).toBe("afk-door.envoy-gateway-system.svc.cluster.local");
  });

  it("gives the copy's cell a Gateway on its own EnvoyProxy, with a wildcard from the copy's CA", () => {
    const docs = renderCell([path.join(__dirname, "cells/copy/values.yaml")]);
    const gateway = docs.find((d) => d.kind === "Gateway" && d.metadata.name === "environments");
    const proxy = docs.find((d) => d.kind === "EnvoyProxy");
    const cert = docs.find((d) => d.kind === "Certificate" && d.metadata.name === "environments-wildcard");
    expect(gateway.spec.infrastructure).toEqual({ parametersRef: { group: "gateway.envoyproxy.io", kind: "EnvoyProxy", name: "environments" } });
    expect(gateway.spec.listeners[0].hostname).toBe("*.env.afk.localhost");
    expect({ name: proxy.metadata.name, namespace: proxy.metadata.namespace, service: proxy.spec.provider.kubernetes.envoyService }).toEqual({
      name: "environments",
      namespace: "afk-cell-copy",
      service: { name: "afk-environments", type: "ClusterIP" },
    });
    expect({ issuer: cert.spec.issuerRef.name, names: cert.spec.dnsNames }).toEqual({ issuer: "local", names: ["*.env.afk.localhost"] });
  });

  it("leaves a cell that names no EnvoyProxy on Envoy Gateway's own Service", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-copy-envs-"));
    dirs.push(dir);
    const values = path.join(dir, "v.yaml");
    writeFileSync(values, "name: fixture\nhub: { machines: https://m.example.test, join: https://j.example.test }\nenvironments: { domain: fixture.example.test }\n");
    const docs = renderCell([values]);
    expect(docs.find((d) => d.kind === "Gateway" && d.metadata.name === "environments").spec.infrastructure).toBeUndefined();
    expect(docs.some((d) => d.kind === "EnvoyProxy")).toBe(false);
  });

  it("hands the agent the API server's addresses where the cell names them, and nothing where it names none", () => {
    const agentEnv = (docs: any[]) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent").spec.template.spec.containers[0].env;
    const named = agentEnv(renderCell([path.join(__dirname, "cells/copy/values.yaml")], "cell")).find((e: any) => e.name === "CELL_API_SERVER_CIDRS");
    expect(JSON.parse(named.value)).toEqual(COPY_VALUES.network.apiServerCidrs);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-copy-envs-"));
    dirs.push(dir);
    const values = path.join(dir, "v.yaml");
    writeFileSync(values, "network: { apiServerCidrs: [] }\n");
    expect(agentEnv(renderCell([path.join(__dirname, "cells/copy/values.yaml"), values], "cell")).some((e: any) => e.name === "CELL_API_SERVER_CIDRS")).toBe(false);
  });
});
