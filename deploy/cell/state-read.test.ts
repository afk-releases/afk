import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The cells' deliverer's read of what the state role hands out (AFK-8750),
 * before a fence delivery binds it: state-read.py run against a stand-in
 * kubectl that answers from fixtures. Every credential here is made at run
 * time, so none sits in the source for a scanner to find.
 */

const SCRIPT = path.join(__dirname, "state-read.py");
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const GITHUB = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const JWT = [b64({ alg: "RS256", kid: "fixture" }), b64({ sub: "system:serviceaccount:x:y" }), "c2lnbmF0dXJlLWZpeHR1cmU"].join(".");
const PASSWORD = "correct-horse-battery";
const SECRETS = [GITHUB, JWT, PASSWORD];

const ROLE = {
  kind: "ClusterRole",
  metadata: { name: "afk-sessions-kube-state" },
  rules: [
    { apiGroups: [""], resources: ["pods", "pods/status", "events"], verbs: ["get", "list", "watch"] },
    { apiGroups: ["apps"], resources: ["*"], verbs: ["get", "list", "watch"] },
  ],
};
const GATEWAY_ROLE = {
  kind: "ClusterRole",
  metadata: { name: "afk-sessions-kube-gateway" },
  rules: [
    { apiGroups: ["gateway.networking.k8s.io"], resources: ["gateways", "httproutes"], verbs: ["get", "list", "watch"] },
    { apiGroups: ["gateway.envoyproxy.io"], resources: ["backendtrafficpolicies", "clienttrafficpolicies"], verbs: ["get", "list", "watch"] },
  ],
};
const pod = (name: string, container: object) => ({ kind: "Pod", metadata: { name }, spec: { containers: [{ name: "c", ...container }] } });
const CLEAN = pod("clean", {
  command: ["/bin/agent", "--config-path=/etc/agent/config.yaml", "--cluster-resource-namespace=$(POD_NAMESPACE)", "--token-file", "/var/run/secrets/tokens/t"],
  env: [
    { name: "CELL_WILDCARD_SECRET", value: "environments-wildcard" },
    { name: "AZURE_FEDERATED_TOKEN_FILE", value: "/var/run/secrets/azure/tokens/azure-identity-token" },
    { name: "AZURE_AUTHORITY_HOST", value: "https://login.microsoftonline.com/" },
    { name: "ENABLE_SECRET_ROTATION", value: "false" },
    { name: "FROM_A_SECRET", valueFrom: { secretKeyRef: { name: "s", key: "k" } } },
  ],
});

describe("the state reads' read (state-read.py)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-state-read-"));
  const calls = path.join(dir, "calls");

  beforeAll(() => {
    // kubectl --context <ctx> <verb> …: namespaces, api-resources by group,
    // and each namespace's objects from <dir>/<namespace>.json.
    writeFileSync(
      path.join(dir, "kubectl"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${calls}"`,
        "shift 2",
        `case "$1" in`,
        `  api-resources) case "$*" in *--api-group=apps*) printf 'deployments.apps\\ncontrollerrevisions.apps\\n' ;; esac ;;`,
        `  get) if [ "$2" = namespaces ]; then printf 'namespace/clean\\nnamespace/leaky\\n'; else cat "${dir}/$4.json"; fi ;;`,
        "esac",
      ].join("\n"),
    );
    chmodSync(path.join(dir, "kubectl"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const read = (namespaces: Record<string, object[]>, values: object = { enabled: true, stateReads: Object.keys(namespaces) }, roles: object[] = [ROLE]) => {
    for (const [ns, items] of Object.entries(namespaces)) writeFileSync(path.join(dir, `${ns}.json`), JSON.stringify({ kind: "List", items }));
    writeFileSync(path.join(dir, "role.json"), roles.map((r) => JSON.stringify(r)).join("\n"));
    writeFileSync(path.join(dir, "values.json"), `---\n# Source: values/templates/values.json\n${JSON.stringify({ sessionsKube: values })}\n`);
    writeFileSync(calls, "");
    return new Promise<{ code: number; out: string }>((resolve) =>
      execFile(
        "python3",
        ["-I", SCRIPT, "ctx", path.join(dir, "values.json"), path.join(dir, "role.json")],
        { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
        (e, stdout, stderr) => resolve({ code: e ? Number((e as { code?: number }).code) : 0, out: `${stdout}${stderr}`.trim() }),
      ),
    );
  };
  // No line holds any part of a value: the whole, or any 8 characters of it.
  const holdsNoValue = (out: string) => {
    for (const s of SECRETS) for (let i = 0; i + 8 <= s.length; i++) expect(out).not.toContain(s.slice(i, i + 8));
  };

  it("passes a clean pod, a Secret's name under the exact list, paths, URLs, $(VAR)s and booleans", async () => {
    const r = await read({ clean: [CLEAN] });
    expect(r).toEqual({ code: 0, out: "✓ the state reads' read: 1 objects of 4 kinds, 9 literal fields, in clean: no credential" });
  });

  it("reads every kind the role names, its `*` groups expanded, in the top level's and each explorer's namespaces", async () => {
    await read({ clean: [CLEAN] }, { enabled: true, stateReads: ["clean"], explorers: [{ product: "afk", stateReads: ["clean", "gone"] }] });
    const said = readFileSync(calls, "utf8");
    expect(said).toContain("--context ctx api-resources --namespaced=true --verbs=list --api-group=apps -o name");
    expect(said).toContain("--context ctx get controllerrevisions.apps,deployments.apps,events,pods -n clean -o json");
    expect(said).not.toContain("-n gone");
  });

  it("refuses a pod's literal token, naming where and how long, never the value", async () => {
    const r = await read({ leaky: [pod("app-0", { env: [{ name: "GITHUB", value: GITHUB }] })] });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`leaky Pod/app-0 spec.containers[0].env[GITHUB]: holds a GitHub token, ${GITHUB.length} characters`);
    holdsNoValue(r.out);
  });

  it("refuses a literal held only in a ControllerRevision's data, with no pod carrying it", async () => {
    const revision = {
      kind: "ControllerRevision",
      metadata: { name: "openbao-7c9" },
      data: { spec: { template: { spec: { containers: [{ name: "openbao", args: [`--token=${JWT}`] }] } } } },
    };
    const r = await read({ leaky: [CLEAN, revision] });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`leaky ControllerRevision/openbao-7c9 data.spec.template.spec.containers[0].args[0]: holds a JWT, ${JWT.length} characters`);
    expect(r.out).not.toContain("Pod/clean");
    holdsNoValue(r.out);
  });

  it("reads a last-applied-configuration as the manifest it holds, and a literal under a credential's name", async () => {
    const applied = JSON.stringify(pod("old", { env: [{ name: "DB_PASSWORD", value: PASSWORD }] }));
    const deployment = {
      kind: "Deployment",
      metadata: { name: "web", annotations: { "kubectl.kubernetes.io/last-applied-configuration": applied } },
      spec: { template: { spec: { containers: [{ name: "c" }] } } },
    };
    const r = await read({ leaky: [deployment] });
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `leaky Deployment/web metadata.annotations[kubectl.kubernetes.io/last-applied-configuration].spec.containers[0].env[DB_PASSWORD]: a literal under DB_PASSWORD, ${PASSWORD.length} characters`,
    );
    holdsNoValue(r.out);
  });

  // Each prefixed shape but the AWS key's, made at run time, as it would sit
  // after a %XX byte in a URL-encoded value (AFK-10080).
  const tail = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6";
  const PREFIXED: { why: string; key: string }[] = [
    { why: "a GitHub token", key: ["gh", "p_", tail].join("") },
    { why: "a GitHub token", key: ["github", "_pat_", tail].join("") },
    { why: "an Anthropic key", key: ["sk-", "ant-", "api03-", tail].join("") },
    { why: "an OpenBao token", key: ["hv", "s.", tail].join("") },
    { why: "a GitLab token", key: ["gl", "pat-", tail].join("") },
    { why: "a Slack token", key: ["xo", "xb-", tail].join("") },
    { why: "an afk gateway token", key: ["afk", "gw1.", tail].join("") },
    { why: "an afk boot ticket", key: ["afk", "boot.", tail].join("") },
  ];
  it.each(PREFIXED)("refuses $why written straight after a percent-encoded byte", async ({ why, key }) => {
    const value = `authorization=Bearer%20${key}`;
    const r = await read({ leaky: [pod("otel-0", { env: [{ name: "OTEL_EXPORTER_OTLP_HEADERS", value }] })] });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`leaky Pod/otel-0 spec.containers[0].env[OTEL_EXPORTER_OTLP_HEADERS]: holds ${why}, ${value.length} characters`);
    expect(r.out).not.toContain(key.slice(-8));
  });

  it("counts no credential in a URL-encoded sentence naming each prefix", async () => {
    const prefixes = ["ghp_", "github_pat_", "sk-ant-", "hvs.", "glpat-", "xoxb-", "afkgw1.", "afkboot."];
    const note = `keys%20start%20${prefixes.join("%2C%20")}%20and%20nothing%20follows`;
    const quiet = { ...CLEAN, metadata: { name: "clean", annotations: { "afk.dev/note": note } } };
    expect(await read({ clean: [quiet] })).toEqual({ code: 0, out: "✓ the state reads' read: 1 objects of 4 kinds, 10 literal fields, in clean: no credential" });
  });

  // Each SECRET_NAMES entry where its chart puts it, with the Secret's (or
  // namespace's) name each chart renders (AFK-9188). A literal there passes
  // only as a whole Kubernetes name: one with a capital, a symbol, a trailing
  // newline or past 253 characters is read as a credential.
  const NOT_A_NAME = ["Tr0ub4dor", "&3"].join("");
  const placed = (entry: string, value: string) =>
    entry === "CELL_WILDCARD_SECRET"
      ? pod("named", { env: [{ name: entry, value }] })
      : entry.startsWith("--")
        ? pod("named", { args: [`${entry}=${value}`] })
        : { kind: "Deployment", metadata: { name: "named", annotations: { [entry]: value } }, spec: {} };
  const ENTRIES = [
    { entry: "CELL_WILDCARD_SECRET", value: "environments-wildcard" },
    { entry: "--dynamic-serving-ca-secret-name", value: "cert-manager-webhook-ca" },
    { entry: "cnpg.io/pluginClientSecret", value: "barman-cloud-client-tls" },
    { entry: "cnpg.io/pluginServerSecret", value: "barman-cloud-server-tls" },
    { entry: "--secret-name", value: "external-secrets-webhook" },
    { entry: "--secret-namespace", value: "external-secrets" },
  ];
  it.each(ENTRIES)("passes a Secret's name under $entry, and refuses anything else there", async ({ entry, value }) => {
    expect((await read({ clean: [placed(entry, value)] })).code).toBe(0);
    for (const bad of [NOT_A_NAME, `${value}\n`, "a".repeat(254)]) {
      const r = await read({ leaky: [placed(entry, bad)] });
      expect(r.code).toBe(1);
      expect(r.out).toContain(`: a literal under ${entry}, ${bad.length} characters`);
      expect(r.out).not.toContain(NOT_A_NAME);
    }
    // A credential's shape is read first, even one that is also a name.
    const ticket = ["afk", "boot.", "a1b2c3d4e5f6g7h8i9j0k1l2"].join("");
    const r = await read({ leaky: [placed(entry, `${value}.${ticket}`)] });
    expect(r.out).toContain(`: holds an afk boot ticket, ${value.length + 1 + ticket.length} characters`);
    expect(r.out).not.toContain(ticket.slice(-8));
  });

  it("passes a Secret's name given as the next arg, and a 253-character one", async () => {
    const r = await read({ clean: [pod("named", { args: ["--secret-namespace", "external-secrets", `--secret-name=${"a".repeat(253)}`] })] });
    expect(r).toEqual({ code: 0, out: "✓ the state reads' read: 1 objects of 4 kinds, 3 literal fields, in clean: no credential" });
  });

  it("refuses a Kubernetes name under a credential's name SECRET_NAMES doesn't list", async () => {
    const r = await read({ leaky: [pod("named", { args: ["--ca-secret-name=cert-manager-webhook-ca"] })] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("args[0]: a literal under --ca-secret-name, 23 characters");
  });

  it("passes a Windows path under a credential's name, and refuses one with a space or no drive", async () => {
    const env = (value: string) => pod("csi-azuredisk-node-win", { env: [{ name: "AZURE_CREDENTIAL_FILE", value }] });
    expect((await read({ clean: [env("C:\\k\\azure.json")] })).code).toBe(0);
    for (const bad of ["C:\\k\\azure json", "k\\azure.json", "CD:\\k"]) {
      const r = await read({ leaky: [env(bad)] });
      expect(r.code).toBe(1);
      expect(r.out).toContain(`env[AZURE_CREDENTIAL_FILE]: a literal under AZURE_CREDENTIAL_FILE, ${bad.length} characters`);
    }
  });

  it("reads nothing where the values name no stateReads", async () => {
    expect(await read({}, { enabled: false, stateReads: ["leaky"], gatewayReads: ["leaky"] })).toEqual({
      code: 0,
      out: "the state reads' read: the cell's values name no stateReads or gatewayReads",
    });
  });

  describe("the gateway role, in each of gatewayReads (AFK-10911)", () => {
    const policy = (annotations: Record<string, string>) => ({ kind: "BackendTrafficPolicy", metadata: { name: "afk-hub-join", annotations } });
    const GATEWAY_KINDS = "backendtrafficpolicies.gateway.envoyproxy.io,clienttrafficpolicies.gateway.envoyproxy.io,gateways.gateway.networking.k8s.io,httproutes.gateway.networking.k8s.io";

    it("reads the gateway role's kinds where gatewayReads names, and the state role's only where stateReads does", async () => {
      const r = await read({ clean: [CLEAN], leaky: [policy({ "afk.dev/note": "door" })] }, { enabled: true, stateReads: ["clean"], gatewayReads: ["leaky"] }, [ROLE, GATEWAY_ROLE]);
      expect(r).toEqual({
        code: 0,
        out: [
          "✓ the state reads' read: 1 objects of 4 kinds, 9 literal fields, in clean: no credential",
          "✓ the state reads' read of afk-sessions-kube-gateway: 1 objects of 4 kinds, 1 literal fields, in leaky: no credential",
        ].join("\n"),
      });
      const said = readFileSync(calls, "utf8");
      expect(said).toContain(`--context ctx get ${GATEWAY_KINDS} -n leaky -o json`);
      expect(said).not.toContain("pods -n leaky");
      expect(said).not.toContain(`get ${GATEWAY_KINDS} -n clean`);
    });

    it("refuses a policy's literal credential, never binding the gateway role", async () => {
      const r = await read({ leaky: [policy({ "afk.dev/authorization": `Bearer ${GITHUB}` })] }, { enabled: true, gatewayReads: ["leaky"] }, [ROLE, GATEWAY_ROLE]);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`leaky BackendTrafficPolicy/afk-hub-join metadata.annotations[afk.dev/authorization]: holds a GitHub token`);
      expect(r.out).toContain("where afk-sessions-kube-gateway would bind: not bound");
      holdsNoValue(r.out);
    });

    it("stops where the values name gatewayReads and no gateway role is there to read", async () => {
      const r = await read({ leaky: [] }, { enabled: true, gatewayReads: ["leaky"] });
      expect(r).toEqual({ code: 1, out: "the state reads' read: no ClusterRole afk-sessions-kube-gateway to read its kinds from" });
    });
  });
});
