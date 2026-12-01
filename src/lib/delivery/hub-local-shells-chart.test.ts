import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments, stringify } from "yaml";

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

/**
 * The local sample's terminal (AFK-8591): the sample's hub values, filled in
 * as deploy/local/up.sh's sed fills them (each `__NAME__` from the variable
 * its expression names, here from images.env's shape), render the shells'
 * namespace, the server's Role there and what the server is told.
 */
describe.skipIf(!helm)("the hub chart with the local sample's filled values (AFK-8591)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-local-shells-chart-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const BUILT: Record<string, string> = {
    HUB_DIGEST: "sha256:" + "a".repeat(64),
    SHELL_DIGEST: "sha256:" + "5".repeat(64),
    RUNNER: "afk/runner:0123456789ab",
    TOOLCHAIN: "afk/default:0123456789ab",
    CHART_VERSION: "0.1.0",
    CHART_DIGEST: "sha256:" + "c".repeat(64),
  };

  const filled = () => {
    const sed = readFileSync(path.join(ROOT, "deploy/local/up.sh"), "utf8");
    const fills = [...sed.matchAll(/-e "s\|(__[A-Z_]+__)\|\$([A-Z_]+)\|"/g)].map((m) => [m[1], m[2]] as const);
    expect(fills.map(([, v]) => v)).toContain("SHELL_DIGEST");
    let values = readFileSync(path.join(ROOT, "deploy/local/hub/values.yaml"), "utf8");
    for (const [name, v] of fills) values = values.replaceAll(name, BUILT[v]);
    expect(values).not.toMatch(/__[A-Z]+_[A-Z_]+__/);
    const file = path.join(dir, "hub-values.yaml");
    writeFileSync(file, values);
    return file;
  };

  const render = (file = filled()) => {
    const out = execFileSync("helm", ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };

  it("holds afk-shells, Role afk-hub-shells and its binding there, and tells the server its image and the sample's node", () => {
    const docs = render();
    const find = (kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
    expect(find("Namespace", "afk-shells")).toBeTruthy();
    expect(find("Role", "afk-hub-shells").metadata.namespace).toBe("afk-shells");
    expect(find("RoleBinding", "afk-hub-shells").metadata.namespace).toBe("afk-shells");
    const env = Object.fromEntries(
      find("Deployment", "afk-hub").spec.template.spec.containers.flatMap((c: any) => c.env ?? []).map((e: any) => [e.name, e.value]),
    );
    expect(env.AFK_SHELL_IMAGE).toMatch(new RegExp(`afk/shell@${BUILT.SHELL_DIGEST}$`));
    expect(JSON.parse(env.AFK_SHELL_NODE_SELECTOR)).toEqual({ "kubernetes.io/hostname": "afk-local-control-plane" });
  });

  /* AFK-8593: behind the installation's proxy, up.sh writes shells.proxyEgress and shells.caBundle under shells:, as up.test.ts reads them. */
  it("renders the terminal's way to the proxy and its CA from the keys up.sh writes under shells:", () => {
    const values = parse(readFileSync(filled(), "utf8"));
    values.proxy = { url: "http://172.17.0.1:8080", noProxy: [".localhost"] };
    values.shells.proxyEgress = { address: "172.17.0.1", port: 8080 };
    values.shells.caBundle = "-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----";
    const file = path.join(dir, "hub-values-proxied.yaml");
    writeFileSync(file, stringify(values));
    const docs = render(file);
    const policy = docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "only-the-internet");
    expect(policy.spec.egress).toContainEqual({ to: [{ ipBlock: { cidr: "172.17.0.1/32" } }], ports: [{ port: 8080, protocol: "TCP" }] });
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-shell-ca").metadata.namespace).toBe("afk-shells");
  });

  /* AFK-10249: the sample runs as the real board, and its server's memory is what up.sh's BASE_MIB counts. */
  it("runs the server as the real board, asking for its whole 3 GiB limit, as up.sh's BASE_MIB counts it", () => {
    const docs = render();
    const server = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
    expect(server.resources.limits.memory).toBe("3Gi");
    expect(server.resources.requests.memory).toBe("3Gi");
    expect(Object.fromEntries(server.env.map((e: any) => [e.name, e.value])).AFK_REAL_BOARD).toBe("true");
    const up = readFileSync(path.join(ROOT, "deploy/local/up.sh"), "utf8");
    // The sample's parts as the version matrix read them with the server's 2 GiB (AFK-6901); it is 1 GiB more now,
    // and Calico's 288 MiB stand in kindnet's 50 (AFK-10529).
    expect(up).toContain(`BASE_MIB, CONVERSATION_MIB = ${9946 + 1024 - 50 + 288}, 1536`);
  });
});
