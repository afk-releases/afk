import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { DOOR_LOG_PORT } from "../door-log";
import { DOOR_IDLE_MS } from "../door-idle";
import { DOOR_RETRY } from "../leader-slice";

// The door's access log to afk's server (AFK-4641), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const render = (...set: string[]) => {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-hub",
      path.join(ROOT, "deploy/hub/chart"),
      "-n",
      "afk",
      "-f",
      path.join(ROOT, "examples/azure/hub/values.yaml"),
      ...set.flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);

describe.skipIf(!helm)("the door's access log in the hub chart (AFK-4641)", () => {
  it("sends the door's log to the server's door-log port, with the format fixed to seven fields", () => {
    const docs = render("server.replicas=2", "server.sharedHome.mode=nfs");
    expect(find(docs, "Gateway", "afk-hub").spec.infrastructure.parametersRef).toEqual({ group: "gateway.envoyproxy.io", kind: "EnvoyProxy", name: "afk-hub-door" });
    const settings = find(docs, "EnvoyProxy", "afk-hub-door").spec.telemetry.accessLog.settings;
    expect(settings).toHaveLength(2);
    const [toAfk, stdout] = settings;
    expect(toAfk.format).toEqual({
      type: "JSON",
      json: {
        method: "%REQ(:METHOD)%",
        path: "%REQ_WITHOUT_QUERY(X-ENVOY-ORIGINAL-PATH?:PATH)%",
        status: "%RESPONSE_CODE%",
        duration: "%DURATION%",
        user_agent: "%REQ(USER-AGENT)%",
        // Why the door answered as it did (AFK-5335).
        flags: "%RESPONSE_FLAGS%",
        details: "%RESPONSE_CODE_DETAILS%",
      },
    });
    expect(toAfk.sinks).toEqual([
      {
        type: "OpenTelemetry",
        openTelemetry: {
          backendRefs: [{ name: "afk-hub", namespace: "afk", port: DOOR_LOG_PORT }],
          resourceAttributes: { log_name: "door", zone_name: "door", cluster_name: "door", node_name: "door" },
        },
      },
    ]);
    // The pod's own log keeps Envoy Gateway's default entry, as before.
    expect(stdout).toEqual({ sinks: [{ type: "File", file: { path: "/dev/stdout" } }] });
  });

  it("listens on a port of the server's own that no HTTPRoute serves, open to the door's pods alone", () => {
    const docs = render("server.replicas=2", "server.sharedHome.mode=nfs");
    const service = find(docs, "Service", "afk-hub");
    expect(service.spec.ports).toContainEqual({ name: "door-log", port: DOOR_LOG_PORT, targetPort: "door-log", appProtocol: "kubernetes.io/h2c" });
    expect(find(docs, "EndpointSlice", "afk-hub-leader").ports).toContainEqual({ name: "door-log", port: DOOR_LOG_PORT, protocol: "TCP", appProtocol: "kubernetes.io/h2c" });
    const server = find(docs, "Deployment", "afk-hub") ?? find(docs, "StatefulSet", "afk-hub");
    const afk = server.spec.template.spec.containers.find((c: any) => c.name === "afk");
    expect(afk.ports).toContainEqual({ name: "door-log", containerPort: DOOR_LOG_PORT });
    expect(afk.env).toContainEqual({ name: "AFK_DOOR_LOG_PORT", value: String(DOOR_LOG_PORT) });

    // No route sends anyone to it.
    const routed = docs.filter((d) => d.kind === "HTTPRoute").flatMap((d) => (d.spec.rules ?? []).flatMap((r: any) => r.backendRefs ?? []));
    expect(routed.length).toBeGreaterThan(0);
    expect(routed.filter((b: any) => b.port === DOOR_LOG_PORT)).toEqual([]);

    // Every pod is refused but by a policy that admits it: the door's pods alone reach the server's ports.
    expect(find(docs, "NetworkPolicy", "default-deny-ingress").spec).toEqual({ podSelector: {}, policyTypes: ["Ingress"] });
    const toServer = docs.filter((d) => d.kind === "NetworkPolicy" && d.spec.podSelector?.matchLabels?.app === "afk-hub");
    expect(toServer.map((d) => d.metadata.name)).toEqual(["afk-hub-from-the-door"]);
    const [rule] = toServer[0].spec.ingress;
    expect(rule.from).toEqual([
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "envoy-gateway-system" } },
        podSelector: { matchLabels: { "gateway.envoyproxy.io/owning-gateway-name": "afk-hub", "gateway.envoyproxy.io/owning-gateway-namespace": "afk" } },
      },
    ]);
    expect(rule.ports).toContainEqual({ port: DOOR_LOG_PORT });
  });

  it("keeps an installation's own door proxy beside the access log", () => {
    const docs = render("door.envoyProxy.provider.type=Kubernetes", "door.envoyProxy.provider.kubernetes.envoyService.type=NodePort");
    const proxy = find(docs, "EnvoyProxy", "afk-hub-door").spec;
    expect(proxy.provider.kubernetes.envoyService).toEqual({ type: "NodePort" });
    expect(proxy.telemetry.accessLog.settings[0].sinks[0].type).toBe("OpenTelemetry");
  });
});

describe.skipIf(!helm)("how the door tries afk's server (AFK-5335)", () => {
  const ms = (n: number) => (n % 1000 === 0 ? `${n / 1000}s` : `${n}ms`);
  const toServer = {
    timeout: { tcp: { connectTimeout: ms(DOOR_RETRY.connectMs) }, http: { connectionIdleTimeout: ms(DOOR_IDLE_MS) } },
    retry: {
      numRetries: DOOR_RETRY.retries,
      retryOn: { triggers: ["connect-failure", "reset-before-request", "refused-stream"] },
      perRetry: { backOff: { baseInterval: ms(DOOR_RETRY.backoffMs[0]), maxInterval: ms(DOOR_RETRY.backoffMs[1]) } },
    },
    circuitBreaker: { maxParallelRetries: DOOR_RETRY.parallelRetries },
  };

  /** The policy Envoy Gateway applies to a route's rule: one on its section first, else one on its route; they never merge. */
  const policyOf = (docs: any[], route: string, section: string | undefined) => {
    const btps = docs.filter((d) => d.kind === "BackendTrafficPolicy");
    const on = (match: (t: any) => boolean) => btps.filter((b) => b.spec.targetRefs.some((t: any) => t.kind === "HTTPRoute" && t.name === route && match(t)));
    const bySection = section ? on((t) => t.sectionName === section) : [];
    return bySection.length > 0 ? bySection : on((t) => t.sectionName === undefined);
  };

  it("gives every rule that reaches the server a short connect and a retry of what never reached it, with room for a handover's posts", () => {
    // Every route to the server rendered: the join door, a staging hub's driver route and its own issuer's.
    const docs = render("server.replicas=2", "server.sharedHome.mode=nfs", "driver.host=driver.afk.example.com", "driver.key=k", "issuer.own=true");
    const rules = docs
      .filter((d) => d.kind === "HTTPRoute")
      .flatMap((d) => (d.spec.rules ?? []).map((r: any) => ({ route: d.metadata.name, section: r.name, backends: (r.backendRefs ?? []).map((b: any) => b.name) })))
      .filter((r: any) => r.backends.includes("afk-hub"));
    expect(new Set(rules.map((r: any) => r.route))).toEqual(
      new Set(["afk-hub-board", "afk-hub-machines", "afk-hub-machines-side", "afk-hub-designs", "afk-hub-board-probe", "afk-hub-board-driver", "afk-hub-join", "afk-hub-issuer"]),
    );
    expect(rules.some((r: any) => r.route === "afk-hub-machines" && r.section === "small")).toBe(true);
    for (const r of rules) {
      const policies = policyOf(docs, r.route, r.section);
      expect(policies, `${r.route} ${r.section ?? ""}`).toHaveLength(1);
      expect(policies[0].spec, `${r.route} ${r.section ?? ""}`).toMatchObject(toServer);
    }
    // The section's and the join route's own limits stay beside it.
    expect(find(docs, "BackendTrafficPolicy", "afk-hub-machines-small").spec.requestBuffer).toEqual({ limit: "16Mi" });
    expect(find(docs, "BackendTrafficPolicy", "afk-hub-join").spec.requestBuffer).toEqual({ limit: "64Ki" });
  });

  it("targets only routes the chart renders", () => {
    // No identity provider yet: no board route, so none is named.
    const docs = render("server.replicas=2", "server.sharedHome.mode=nfs", "identityProvider.clientId=");
    const routes = new Set(docs.filter((d) => d.kind === "HTTPRoute").map((d) => d.metadata.name));
    const targets = docs.filter((d) => d.kind === "BackendTrafficPolicy").flatMap((d) => d.spec.targetRefs.map((t: any) => t.name));
    expect(targets.filter((t: string) => !routes.has(t))).toEqual([]);
    expect(targets).toContain("afk-hub-machines");
  });
});
