import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments, stringify } from "yaml";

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

// Spellings of a metadata or link-local address the chart once let through
// as text, and IPv6 forms carrying an IPv4 address such as 169.254.169.254
// (AFK-11918): each is refused for both shells.proxyEgress.address and
// shells.wayOut.
const METADATA_SPELLINGS = ["fd00:ec2:0::254", "fd00:0ec2::254", "fd00:ec2:0:0:0:0:0:254", "fd00:ec2::0254", "FD00:EC2:0::254/128", "fd20:ce::254", "fd20:00ce:0:0:0:0:0:254", "fe80:0::1", "febf::1"];
const CARRIES_IPV4 = ["0::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:a9fe:a9fe", "::ffff:a9fe:a9fe", "::a9fe:a9fe", "::ffff:a00:5", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a9fe:a9fe"];
const NOT_IPV6 = [":::", "1::2::3", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "12345::1", "::ffff:169.254.169.254"];

/** A kubeconfig as an installation declares one: two contexts, one user signing in through the shell image's helper. */
function kubeconfig(user: Record<string, unknown> = {}, exec: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name: "alpha", cluster: { server: "https://alpha.example.com:443", "certificate-authority-data": "Q0E=" } }],
    contexts: [
      { name: "alpha", context: { cluster: "alpha", user: "alpha" } },
      { name: "beta", context: { cluster: "alpha", user: "alpha" } },
    ],
    users: [
      {
        name: "alpha",
        user: {
          exec: {
            apiVersion: "client.authentication.k8s.io/v1beta1",
            command: "afk-kube-signin",
            args: ["--tenant", "00000000-0000-0000-0000-000000000000", "--server-id", "11111111-1111-1111-1111-111111111111"],
            interactiveMode: "IfAvailable",
            provideClusterInfo: false,
            ...exec,
          },
          ...user,
        },
      },
    ],
  };
}

/**
 * The installation's kube contexts in every person's shell pod (AFK-4805):
 * what the chart lets into that ConfigMap reaches everyone who opens a shell,
 * so it renders a kubeconfig only where no user carries a credential.
 */
describe.skipIf(!helm)("the hub chart's shell kubeconfig (AFK-4805)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-shells-chart-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const render = (kc?: Record<string, unknown>) => {
    const args = ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml")];
    args.push("--set", "shells.image.digest=sha256:aa", "--set-json", 'shells.nodeSelector={"kubernetes.azure.com/agentpool":"system"}');
    if (kc) {
      const file = path.join(dir, `kc-${Math.random().toString(36).slice(2)}.yaml`);
      writeFileSync(file, stringify(kc));
      args.push("--set-file", `shells.kubeconfig=${file}`);
    }
    const out = execFileSync("helm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const refusal = (kc: Record<string, unknown>) => {
    try {
      render(kc);
    } catch (e) {
      return String((e as { stderr?: string }).stderr ?? e);
    }
    return "rendered";
  };
  const configMap = (docs: any[]) => docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-shell-kubeconfig");
  const serverEnv = (docs: any[]) =>
    docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk").env as { name: string; value: string }[];

  it("renders the kubeconfig into a ConfigMap in the shells namespace, and names it and its contexts to the server", () => {
    const docs = render(kubeconfig());
    const cm = configMap(docs);
    expect(cm.metadata.namespace).toBe("afk-shells");
    expect(parseAllDocuments(cm.data.kubeconfig)[0].toJS()).toEqual(kubeconfig());
    const env = serverEnv(docs);
    expect(env).toContainEqual({ name: "AFK_SHELL_KUBECONFIG", value: "afk-shell-kubeconfig" });
    expect(env).toContainEqual({ name: "AFK_SHELL_CONTEXTS", value: "alpha,beta" });
  });

  it("renders none, and tells the server of none, where the value is unset", () => {
    const docs = render();
    expect(configMap(docs)).toBeUndefined();
    expect(serverEnv(docs).map((e) => e.name)).not.toContain("AFK_SHELL_KUBECONFIG");
    expect(serverEnv(docs).map((e) => e.name)).not.toContain("AFK_SHELL_CONTEXTS");
  });

  for (const field of ["token", "tokenFile", "client-key-data", "client-certificate-data", "username", "password", "auth-provider"]) {
    it(`refuses a user carrying ${field}`, () => {
      expect(refusal(kubeconfig({ [field]: field === "auth-provider" ? { name: "azure" } : "x" }))).toMatch(new RegExp(`user alpha carries ${field}`));
    });
  }

  it("refuses an exec carrying env, or any key besides the five", () => {
    expect(refusal(kubeconfig({}, { env: [{ name: "AZURE_CLIENT_SECRET", value: "x" }] }))).toMatch(/exec carries env/);
    expect(refusal(kubeconfig({}, { installHint: "x" }))).toMatch(/exec carries installHint/);
  });

  it("refuses an arg naming a secret or a password", () => {
    expect(refusal(kubeconfig({}, { args: ["--client-secret", "x"] }))).toMatch(/arg naming a secret or password/);
    expect(refusal(kubeconfig({}, { args: ["--Password=x"] }))).toMatch(/arg naming a secret or password/);
  });

  it("refuses a kubeconfig with no context", () => {
    expect(refusal({ ...kubeconfig(), contexts: [] })).toMatch(/names no context/);
  });
});

const CA = "-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----\n";
// A key's armour, put together here so no file carries a key's opening line.
const pem = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
const KEY = pem(["PRIVATE", "KEY"].join(" "), "fixture");

/**
 * A hub's terminals behind the installation's proxy (AFK-8593): shell pods
 * reach the proxy at one address and port past only-the-internet's blocked
 * ranges, get it in their environment with no credential, and trust the
 * installation's CA from a ConfigMap of their own namespace. With neither
 * value set the render is as before.
 */
describe.skipIf(!helm)("the hub chart's shells behind the installation's proxy (AFK-8593)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-shells-proxy-chart-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let n = 0;
  const render = (values: Record<string, unknown> = {}) => {
    const file = path.join(dir, `values-${n++}.yaml`);
    writeFileSync(file, stringify(values));
    const args = ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml")];
    args.push("--set", "shells.image.digest=sha256:aa", "--set-json", 'shells.nodeSelector={"kubernetes.azure.com/agentpool":"system"}', "-f", file);
    const out = execFileSync("helm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const refusal = (values: Record<string, unknown>) => {
    try {
      render(values);
    } catch (e) {
      return String((e as { stderr?: string }).stderr ?? e);
    }
    return "rendered";
  };
  const shellDocs = (docs: any[]) => docs.filter((d) => d.metadata?.namespace === "afk-shells" || d.metadata?.name === "afk-shells");
  const policy = (docs: any[]) => docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "only-the-internet");
  const serverEnv = (docs: any[]) =>
    docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk").env as { name: string; value: string }[];
  const envOf = (docs: any[], name: string) => serverEnv(docs).find((e) => e.name === name)?.value;
  const proxied = (egress: Record<string, unknown> = {}) => ({
    proxy: { url: "http://proxy.corp.example:3128", noProxy: [".corp.example"] },
    shells: { proxyEgress: { address: "10.20.0.5", port: 3128, ...egress } },
  });

  it("renders the shells as before, and tells the server of no proxy or CA, with neither value set", () => {
    const docs = render();
    const before = render({ shells: { proxyEgress: { address: "", port: 0 }, caBundle: "" } });
    expect(shellDocs(docs)).toEqual(shellDocs(before));
    expect(policy(docs).spec.egress).toHaveLength(2);
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-shell-ca")).toBeUndefined();
    for (const name of ["AFK_SHELL_PROXY", "AFK_SHELL_NO_PROXY", "AFK_SHELL_CA"]) expect(envOf(docs, name)).toBeUndefined();
  });

  it("opens one egress rule to the proxy alone, at its one address and TCP port", () => {
    const egress = policy(render(proxied())).spec.egress;
    expect(egress).toHaveLength(3);
    expect(egress[2]).toEqual({ to: [{ ipBlock: { cidr: "10.20.0.5/32" } }], ports: [{ port: 3128, protocol: "TCP" }] });
    // The internet rule keeps every blocked range, the proxy's included.
    expect(egress[1].to[0].ipBlock.except).toContain("10.0.0.0/8");
  });

  it("takes an address written as a /32, or an IPv6 one as a /128", () => {
    expect(policy(render(proxied({ address: "10.20.0.5/32" }))).spec.egress[2].to[0].ipBlock.cidr).toBe("10.20.0.5/32");
    expect(policy(render(proxied({ address: "FD12:3456::5" }))).spec.egress[2].to[0].ipBlock.cidr).toBe("fd12:3456::5/128");
    expect(policy(render(proxied({ address: "fd12:3456::5/128" }))).spec.egress[2].to[0].ipBlock.cidr).toBe("fd12:3456::5/128");
  });

  it("tells the server the proxy and what goes past it", () => {
    const docs = render(proxied());
    expect(envOf(docs, "AFK_SHELL_PROXY")).toBe("http://proxy.corp.example:3128");
    expect(envOf(docs, "AFK_SHELL_NO_PROXY")).toBe("localhost,127.0.0.1,.corp.example");
  });

  it("opens no way where proxy.url names a proxy but no address, as at a public address", () => {
    const docs = render({ proxy: { url: "http://203.0.113.9:3128" } });
    expect(policy(docs).spec.egress).toHaveLength(2);
    expect(envOf(docs, "AFK_SHELL_PROXY")).toBe("http://203.0.113.9:3128");
  });

  for (const [what, address] of [
    ["a /24", "10.20.0.0/24"],
    ["an IPv4 /128", "10.20.0.5/128"],
    ["an IPv6 /64", "fd12:3456::/64"],
    ["two addresses", "10.20.0.5/32/32"],
    ["a name", "proxy.corp.example"],
    ["an octet past 255", "10.20.0.256"],
    ["an octet with a leading zero", "010.20.0.5"],
  ]) {
    it(`refuses ${what} for the proxy's address`, () => {
      expect(refusal(proxied({ address }))).toMatch(/shells\.proxyEgress\.address (is one address|isn't an IPv)/);
    });
  }

  for (const [what, address] of [
    ["link-local", "169.254.10.1"],
    ["the metadata endpoint", "169.254.169.254"],
    ["IPv6 link-local", "fe80::1"],
    ["IPv6 metadata", "fd00:ec2::254"],
  ]) {
    it(`refuses ${what} for the proxy's address`, () => {
      expect(refusal(proxied({ address }))).toMatch(/may not be a link-local or metadata address/);
    });
  }

  it.each(METADATA_SPELLINGS)("refuses %s for the proxy's address, a metadata or link-local address however written", (address) => {
    expect(refusal(proxied({ address }))).toContain(`shells.proxyEgress.address may not be a link-local or metadata address: ${address}`);
  });

  it.each(CARRIES_IPV4)("refuses %s for the proxy's address, an IPv6 address carrying an IPv4 one", (address) => {
    expect(refusal(proxied({ address }))).toContain(`shells.proxyEgress.address may not be an IPv4-mapped, IPv4-compatible or NAT64 address: write it as IPv4, not ${address}`);
  });

  it.each(NOT_IPV6)("refuses %s for the proxy's address, which isn't eight groups of IPv6", (address) => {
    expect(refusal(proxied({ address }))).toContain(`shells.proxyEgress.address isn't an IPv6 address: ${address}`);
  });

  it("still takes an ordinary private address, and one whose expanded form starts with zeros", () => {
    expect(policy(render(proxied({ address: "10.0.0.5" }))).spec.egress[2].to[0].ipBlock.cidr).toBe("10.0.0.5/32");
    expect(policy(render(proxied({ address: "fd12:3456::5" }))).spec.egress[2].to[0].ipBlock.cidr).toBe("fd12:3456::5/128");
    expect(policy(render(proxied({ address: "::1:0:0:0:5" }))).spec.egress[2].to[0].ipBlock.cidr).toBe("::1:0:0:0:5/128");
  });

  it("refuses more than one port, or none", () => {
    expect(refusal(proxied({ port: [3128, 8080] }))).toMatch(/shells\.proxyEgress\.port is one TCP port/);
    expect(refusal(proxied({ port: "3128,8080" }))).toMatch(/shells\.proxyEgress\.port is one TCP port/);
    expect(refusal(proxied({ port: 0 }))).toMatch(/shells\.proxyEgress\.port is one TCP port/);
    expect(refusal(proxied({ port: 70000 }))).toMatch(/shells\.proxyEgress\.port is one TCP port/);
  });

  it("refuses an address with no proxy.url", () => {
    expect(refusal({ shells: { proxyEgress: { address: "10.20.0.5", port: 3128 } } })).toMatch(/proxy\.url isn't/);
  });

  it("refuses a proxy.url carrying a user or password", () => {
    expect(refusal({ ...proxied(), proxy: { url: "http://someone:hunter2@proxy.corp.example:3128" } })).toMatch(/proxy\.url carries a user or password/);
    expect(refusal({ ...proxied(), proxy: { url: "http://someone@proxy.corp.example:3128" } })).toMatch(/proxy\.url carries a user or password/);
    expect(refusal({ ...proxied(), proxy: { url: "someone:hunter2@proxy.corp.example:3128" } })).toMatch(/proxy\.url carries a user or password/);
  });

  it("renders the CA into a ConfigMap in the shells namespace and names it to the server, with or without a proxy", () => {
    for (const values of [{ shells: { caBundle: CA } }, { ...proxied(), shells: { ...proxied().shells, caBundle: CA } }]) {
      const docs = render(values);
      const cm = docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-shell-ca");
      expect(cm.metadata.namespace).toBe("afk-shells");
      expect(cm.data).toEqual({ "ca.crt": CA });
      expect(envOf(docs, "AFK_SHELL_CA")).toBe("afk-shell-ca");
    }
  });

  it("keeps afk-hub-shells to what it was, with no ConfigMap verb, where the CA is set", () => {
    const role = (docs: any[]) => docs.find((d) => d.kind === "Role" && d.metadata.name === "afk-hub-shells");
    const docs = render({ ...proxied(), shells: { ...proxied().shells, caBundle: CA } });
    expect(role(docs)).toEqual(role(render()));
    expect(role(docs).rules.flatMap((r: any) => r.resources)).not.toContain("configmaps");
  });

  it("refuses a CA bundle carrying a private key, or no certificate", () => {
    expect(refusal({ shells: { caBundle: CA + KEY } })).toMatch(/shells\.caBundle is the installation's CA as PEM certificates alone/);
    expect(refusal({ shells: { caBundle: pem(["EC", "PRIVATE", "KEY"].join(" "), "x") } })).toMatch(/PEM certificates alone/);
    expect(refusal({ shells: { caBundle: "not a certificate" } })).toMatch(/PEM certificates alone/);
  });
});

/**
 * A network's own way out for shell pods (AFK-10884): where its DNS answers
 * outside names with a transparent egress appliance's private address, as a
 * kind copy's sandbox does, only-the-internet lets that one address through on
 * 443 alone, and never a range.
 */
describe.skipIf(!helm)("the hub chart's way out for shell pods (AFK-10884)", () => {
  const render = (wayOut?: string) => {
    const args = ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml")];
    args.push("--set", "shells.image.digest=sha256:aa", "--set-json", 'shells.nodeSelector={"kubernetes.azure.com/agentpool":"system"}');
    if (wayOut !== undefined) args.push("--set-string", `shells.wayOut=${wayOut}`);
    const out = execFileSync("helm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const refusal = (wayOut: string) => {
    try {
      render(wayOut);
    } catch (e) {
      return String((e as { stderr?: string }).stderr ?? e);
    }
    return "rendered";
  };
  const egress = (docs: any[]) => docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "only-the-internet").spec.egress as any[];

  it("adds no rule where the value is unset", () => {
    expect(egress(render())).toEqual(egress(render("")));
    expect(egress(render())).toHaveLength(2);
  });

  it.each([
    ["10.100.0.9", "10.100.0.9/32"],
    ["10.100.0.9/32", "10.100.0.9/32"],
    ["2001:DB8::5", "2001:db8::5/128"],
    ["2001:db8::5/128", "2001:db8::5/128"],
  ])("lets %s through as %s on TCP 443 alone, beside the rules it had", (wayOut, cidr) => {
    const rules = egress(render(wayOut));
    expect(rules.slice(0, 2)).toEqual(egress(render()));
    expect(rules.slice(2)).toEqual([{ to: [{ ipBlock: { cidr } }], ports: [{ port: 443, protocol: "TCP" }] }]);
  });

  it("keeps the installation's proxy rule and the way out apart, each its own entry, where both are set", () => {
    const args = ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml")];
    args.push("--set", "shells.image.digest=sha256:aa", "--set-json", 'shells.nodeSelector={"kubernetes.azure.com/agentpool":"system"}');
    args.push("--set", "proxy.url=http://10.20.0.5:3128", "--set", "shells.proxyEgress.address=10.20.0.5", "--set", "shells.proxyEgress.port=3128", "--set-string", "shells.wayOut=10.100.0.9");
    const docs = parseAllDocuments(execFileSync("helm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).map((d) => d.toJS()).filter(Boolean) as any[];
    expect(egress(docs).slice(2)).toEqual([
      { to: [{ ipBlock: { cidr: "10.20.0.5/32" } }], ports: [{ port: 3128, protocol: "TCP" }] },
      { to: [{ ipBlock: { cidr: "10.100.0.9/32" } }], ports: [{ port: 443, protocol: "TCP" }] },
    ]);
  });

  it.each(["10.100.0.0/24", "10.100.0.9/31", "0.0.0.0/0", "2001:db8::/64", "10.100.0.9/32/32"])("refuses %s, which is wider than one address", (wayOut) => {
    expect(refusal(wayOut)).toContain(`shells.wayOut is one address, as a /32 or a /128: not ${wayOut}`);
  });

  it.each([["10.0.0.256", "IPv4"], ["proxy.example.com", "IPv4"], ["2001:db8::g", "IPv6"]])("refuses %s, which isn't an address", (wayOut, family) => {
    expect(refusal(wayOut)).toContain(`shells.wayOut isn't an ${family} address: ${wayOut}`);
  });

  it.each(["169.254.169.254", "169.254.0.1/32", "fe80::1", "FEBF::1/128", "fd00:ec2::254"])("refuses %s, a link-local or metadata address", (wayOut) => {
    expect(refusal(wayOut)).toContain(`shells.wayOut may not be a link-local or metadata address: ${wayOut}`);
  });

  it.each(METADATA_SPELLINGS)("refuses %s, a metadata or link-local address however written", (wayOut) => {
    expect(refusal(wayOut)).toContain(`shells.wayOut may not be a link-local or metadata address: ${wayOut}`);
  });

  it.each(CARRIES_IPV4)("refuses %s, an IPv6 address carrying an IPv4 one", (wayOut) => {
    expect(refusal(wayOut)).toContain(`shells.wayOut may not be an IPv4-mapped, IPv4-compatible or NAT64 address: write it as IPv4, not ${wayOut}`);
  });

  it.each(NOT_IPV6)("refuses %s, which isn't eight groups of IPv6", (wayOut) => {
    expect(refusal(wayOut)).toContain(`shells.wayOut isn't an IPv6 address: ${wayOut}`);
  });

  it.each([
    ["10.0.0.5", "10.0.0.5/32"],
    ["fd12:3456::5", "fd12:3456::5/128"],
    ["::1:0:0:0:5", "::1:0:0:0:5/128"],
  ])("still lets %s through as %s", (wayOut, cidr) => {
    expect(egress(render(wayOut)).slice(2)).toEqual([{ to: [{ ipBlock: { cidr } }], ports: [{ port: 443, protocol: "TCP" }] }]);
  });
});
