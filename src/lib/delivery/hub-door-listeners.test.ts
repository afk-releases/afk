import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// The door's listeners and origins (AFK-8589): a hosted hub's as they were,
// and deploy/local's over a tailnet, where the board and designs answer at the
// Mac's own names and again at its tailnet name, sharing it on two ports
// (AFK-8628). Where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const NAME = "mac.tail1234.ts.net";

const render = (values: string, more: string[] = []) =>
  parseAllDocuments(
    execFileSync("helm", ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...more], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  )
    .map((d) => d.toJS())
    .filter(Boolean) as any[];
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const envOf = (docs: any[]) => {
  const server = find(docs, "Deployment", "afk-hub");
  const env = server.spec.template.spec.containers.find((c: any) => c.name === "afk").env as { name: string; value?: string }[];
  return (name: string) => env.find((e) => e.name === name)?.value;
};

// The probe's one rule past sign-in: the version's GET and its HEAD, which an
// outside monitor sends by default (AFK-11492), and nothing of who is asking.
const VERSION = { type: "Exact", value: "/api/version" };
const PROBE_RULES = [
  {
    matches: [
      { method: "GET", path: VERSION },
      { method: "HEAD", path: VERSION },
    ],
    filters: [
      {
        type: "RequestHeaderModifier",
        requestHeaderModifier: { set: [{ name: "x-afk-door", value: "probe" }], remove: ["x-afk-door-person", "x-afk-id-token", "authorization", "cookie"] },
      },
    ],
    backendRefs: [{ name: "afk-hub", port: 2350 }],
  },
];

// What up.sh adds to deploy/local's values over the tailnet: the alias, whose
// two listeners Serve's hop reaches with no SNI, the browser's sign-in there,
// and Dex's own name on the door for the Mac (AFK-8628).
const TAILNET = [
  "--set-json", `door.alias={"name":"${NAME}","designsPort":8443,"authorizationEndpoint":"https://${NAME}:5556/dex/auth"}`,
  "--set-json", `door.extraListeners=[{"name":"dex","hostname":"dex.afk.localhost","port":8443}]`,
];

describe.skipIf(!helm)("the hub door's listeners (AFK-8589)", () => {
  for (const example of ["azure", "aws"]) {
    it(`keeps a hosted hub's door as it was on ${example}: every listener a hostname of its own on 443, every name on the certificate`, () => {
      const docs = render(`examples/${example}/hub/values.yaml`);
      const listeners = find(docs, "Gateway", "afk-hub").spec.listeners;
      for (const l of listeners) {
        expect(l.port, l.name).toBe(443);
        expect(l.hostname, l.name).toBeTruthy();
      }
      const names = find(docs, "Certificate", "afk-hub-door").spec.dnsNames;
      for (const l of listeners) expect(names).toContain(l.hostname);
      const env = envOf(docs);
      const board = listeners.find((l: any) => l.name === "board").hostname;
      const designs = listeners.find((l: any) => l.name === "designs").hostname;
      expect(env("AFK_BOARD_ORIGIN")).toBe(`https://${board}`);
      expect(env("AFK_DESIGN_ORIGIN")).toBe(`https://${designs}`);
      const oidc = find(docs, "SecurityPolicy", "afk-hub-board").spec.oidc;
      expect(oidc.redirectURL).toBe(`https://${board}/oauth2/callback`);
      expect(oidc.provider.authorizationEndpoint).toBeUndefined();
      expect(oidc.provider.tokenEndpoint).toBeUndefined();
      const route = find(docs, "HTTPRoute", "afk-hub-designs");
      expect(route.spec.rules[0].matches).toEqual([{ method: "GET" }, { method: "HEAD" }]);
      // Nothing of door.alias (AFK-8628).
      expect(docs.filter((d) => d.kind === "SecurityPolicy").map((d) => d.metadata.name)).toEqual(["afk-hub-board"]);
      expect(docs.filter((d) => d.metadata?.name?.endsWith("-alias"))).toEqual([]);
      const { parentRefs, rules } = find(docs, "HTTPRoute", "afk-hub-board-probe").spec;
      expect({ parentRefs, rules }).toEqual({ parentRefs: [{ name: "afk-hub", sectionName: "board" }], rules: PROBE_RULES });
    });
  }

  for (const values of ["examples/azure/hub/values.yaml", "examples/aws/hub/values.yaml", "deploy/local/hub/values.yaml"]) {
    it(`drops the cookie on the designs route, so the door's refresh token never reaches afk's server from there (${values})`, () => {
      const route = find(render(values), "HTTPRoute", "afk-hub-designs");
      expect(route.spec.rules).toHaveLength(1);
      expect(route.spec.rules[0].filters).toEqual([{ type: "RequestHeaderModifier", requestHeaderModifier: { remove: ["cookie"] } }]);
    });
  }

  it("serves deploy/local at afk.localhost:9443 without the tailnet, every name on its own listener, and names Dex's endpoints there", () => {
    const docs = render("deploy/local/hub/values.yaml");
    for (const l of find(docs, "Gateway", "afk-hub").spec.listeners) {
      expect(l.port, l.name).toBe(443);
      expect(l.hostname, l.name).toMatch(/afk\.localhost$/);
    }
    const env = envOf(docs);
    expect(env("AFK_BOARD_ORIGIN")).toBe("https://afk.localhost:9443");
    expect(env("AFK_DESIGN_ORIGIN")).toBe("https://designs.afk.localhost:9443");
    const provider = find(docs, "SecurityPolicy", "afk-hub-board").spec.oidc.provider;
    expect(provider.authorizationEndpoint).toBe("https://dex.afk.localhost:5556/dex/auth");
    expect(provider.tokenEndpoint).toBe("https://dex.afk.localhost:5556/dex/token");
  });

  it("serves the board and designs at the tailnet name too, on listeners taking a connection with no SNI, and the Mac's own names as before (AFK-8628)", () => {
    const docs = render("deploy/local/hub/values.yaml", TAILNET);
    const listeners = find(docs, "Gateway", "afk-hub").spec.listeners;
    const by = (n: string) => listeners.find((l: any) => l.name === n);
    // The Mac's names, matched by SNI on 443, as without the tailnet.
    expect(by("board")).toMatchObject({ port: 443, hostname: "afk.localhost" });
    expect(by("designs")).toMatchObject({ port: 443, hostname: "designs.afk.localhost" });
    expect(by("machines")).toMatchObject({ port: 443, hostname: "machines.afk.localhost" });
    expect(by("join")).toMatchObject({ port: 443, hostname: "join.afk.localhost" });
    // The tailnet name, with no hostname: Serve's hop carries no SNI.
    expect(by("board-alias")).toMatchObject({ port: 443, protocol: "HTTPS" });
    expect(by("board-alias").hostname).toBeUndefined();
    expect(by("designs-alias")).toMatchObject({ port: 8443, protocol: "HTTPS" });
    expect(by("designs-alias").hostname).toBeUndefined();
    // Dex's name for the Mac, on the door's own certificate and never Dex's key (the Security lead, AFK-9083).
    expect(by("dex")).toMatchObject({ port: 8443, hostname: "dex.afk.localhost", tls: { mode: "Terminate", certificateRefs: [{ name: "afk-hub-door-tls" }] } });
    // The sample's CA signs nothing outside afk.localhost, so the tailnet name stays off the certificate.
    expect(find(docs, "Certificate", "afk-hub-door").spec.dnsNames).toEqual([
      "afk.localhost",
      "machines.afk.localhost",
      "designs.afk.localhost",
      "join.afk.localhost",
      "dex.afk.localhost",
    ]);
    const env = envOf(docs);
    expect(env("AFK_BOARD_ORIGIN")).toBe(`https://afk.localhost:9443,https://${NAME}`);
    expect(env("AFK_DESIGN_ORIGIN")).toBe(`https://designs.afk.localhost:9443,https://${NAME}:8443`);
    expect(env("AFK_JOIN_URL")).toBe("https://join.afk.localhost:9443");
    expect(env("AFK_OIDC_ISSUER")).toBe("https://dex.afk.localhost:5556/dex");
    // A policy at each name: its own callback and sign-in page, the same provider, client and token check,
    // so the same person either way, and each name's cookies on that name alone.
    const board = find(docs, "SecurityPolicy", "afk-hub-board").spec;
    const alias = find(docs, "SecurityPolicy", "afk-hub-board-alias").spec;
    expect(board.targetRefs).toEqual([{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "afk-hub-board" }]);
    expect(alias.targetRefs).toEqual([{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "afk-hub-board-alias" }]);
    expect(board.oidc.redirectURL).toBe("https://afk.localhost:9443/oauth2/callback");
    expect(alias.oidc.redirectURL).toBe(`https://${NAME}/oauth2/callback`);
    expect(board.oidc.provider.authorizationEndpoint).toBe("https://dex.afk.localhost:5556/dex/auth");
    expect(alias.oidc.provider.authorizationEndpoint).toBe(`https://${NAME}:5556/dex/auth`);
    const { redirectURL: _a, provider: pa, ...restAlias } = alias.oidc;
    const { redirectURL: _b, provider: pb, ...restBoard } = board.oidc;
    expect(restAlias).toEqual(restBoard);
    expect({ ...pa, authorizationEndpoint: null }).toEqual({ ...pb, authorizationEndpoint: null });
    expect(alias.jwt).toEqual(board.jwt);
    // Neither sets a cookie domain, so each refresh token is on its own board's host alone, and 7 days at most.
    expect(board.oidc.cookieDomain).toBeUndefined();
    expect(alias.oidc.cookieDomain).toBeUndefined();
    expect(board.oidc.defaultRefreshTokenTTL).toBe("168h");
    // The board's routes again at the tailnet name, every rule the same.
    const boardRoute = find(docs, "HTTPRoute", "afk-hub-board").spec;
    const aliasRoute = find(docs, "HTTPRoute", "afk-hub-board-alias").spec;
    expect(boardRoute.hostnames).toEqual(["afk.localhost"]);
    expect(aliasRoute.hostnames).toEqual([NAME]);
    expect(aliasRoute.parentRefs).toEqual([{ name: "afk-hub", sectionName: "board-alias" }]);
    expect(aliasRoute.rules).toEqual(boardRoute.rules);
    // The probe at both, with no sign-in.
    const probe = find(docs, "HTTPRoute", "afk-hub-board-probe").spec;
    expect(probe.parentRefs).toEqual([{ name: "afk-hub", sectionName: "board" }, { name: "afk-hub", sectionName: "board-alias" }]);
    expect({ hostnames: probe.hostnames, rules: probe.rules }).toEqual({ hostnames: ["afk.localhost", NAME], rules: PROBE_RULES });
    // Designs at the Mac's name as before, and at the tailnet name only what came by Serve's :8443, cookie dropped.
    expect(find(docs, "HTTPRoute", "afk-hub-designs").spec.rules[0].matches).toEqual([{ method: "GET" }, { method: "HEAD" }]);
    const designs = find(docs, "HTTPRoute", "afk-hub-designs-alias").spec;
    expect(designs.parentRefs).toEqual([{ name: "afk-hub", sectionName: "designs-alias" }]);
    expect(designs.hostnames).toEqual([NAME]);
    const header = [{ name: "x-forwarded-host", value: `${NAME}:8443` }];
    expect(designs.rules[0].matches).toEqual([
      { method: "GET", headers: header },
      { method: "HEAD", headers: header },
    ]);
    expect(designs.rules[0].filters).toEqual([{ type: "RequestHeaderModifier", requestHeaderModifier: { remove: ["cookie"] } }]);
    // The door's retries reach afk's server on both new routes.
    const toServer = find(docs, "BackendTrafficPolicy", "afk-hub-to-server").spec.targetRefs.map((t: any) => t.name);
    expect(toServer).toEqual(expect.arrayContaining(["afk-hub-board-alias", "afk-hub-designs-alias"]));
  });

  it("revokes the person behind both names at once at Dex: one client, one issuer, so one offline session (AFK-8628)", () => {
    // Dex keeps a person's refresh tokens in one offline session per user and connector, one token per client
    // (dexidp/dex server/tokens/refresh_store.go), so a revoke of that client's token for the person ends both.
    const docs = render("deploy/local/hub/values.yaml", TAILNET);
    const clients = docs.filter((d) => d.kind === "SecurityPolicy").map((d) => [d.spec.oidc.clientID, d.spec.oidc.provider.issuer]);
    expect(clients).toEqual([
      ["afk", "https://dex.afk.localhost:5556/dex"],
      ["afk", "https://dex.afk.localhost:5556/dex"],
    ]);
  });
});

const renderDex = (more: string[] = []) =>
  parseAllDocuments(
    execFileSync("helm", ["template", "dex", path.join(ROOT, "deploy/local/dex"), "-n", "dex", ...more], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  )
    .map((d) => d.toJS())
    .filter(Boolean) as any[];
const dexConfig = (docs: any[]) => find(docs, "Secret", "dex-config").stringData["config.yaml"] as string;

describe.skipIf(!helm)("the local sample's Dex over the tailnet (AFK-8589)", () => {
  it("quotes its config's checksum, so a hash of digits alone stays a string to the API server (AFK-6901)", () => {
    const text = execFileSync("helm", ["template", "dex", path.join(ROOT, "deploy/local/dex"), "-n", "dex"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(text).toMatch(/^ +checksum\/config: "[0-9a-f]{16}"$/m);
  });

  it("keeps its node port, its issuer and the board's one callback without the tailnet", () => {
    const docs = renderDex();
    expect(find(docs, "Service", "dex").spec).toMatchObject({ type: "NodePort", ports: [{ nodePort: 30556 }] });
    expect(dexConfig(docs)).toContain("issuer: https://dex.afk.localhost:5556/dex\n");
    expect(dexConfig(docs)).toContain('redirectURIs: ["https://afk.localhost:9443/oauth2/callback"]');
    expect(find(docs, "HTTPRoute", "dex")).toBeUndefined();
    expect(find(docs, "HTTPRoute", "dex-local")).toBeUndefined();
  });

  it("gives the door its node port, keeps its issuer, takes the tailnet's callback, and is reached only by what Serve sent from :5556", () => {
    const docs = renderDex(["--set-string", `tailnet=${NAME}`]);
    const service = find(docs, "Service", "dex").spec;
    expect(service.type).toBe("ClusterIP");
    expect(service.ports[0].nodePort).toBeUndefined();
    // The same issuer, so the same person signs in either way (src/lib/people.ts keys a person by issuer and subject).
    expect(dexConfig(docs)).toContain("issuer: https://dex.afk.localhost:5556/dex\n");
    expect(dexConfig(docs)).toContain(`redirectURIs: ["https://afk.localhost:9443/oauth2/callback","https://${NAME}/oauth2/callback"]`);
    const route = find(docs, "HTTPRoute", "dex");
    expect(route.metadata.namespace).toBe("afk");
    expect(route.spec.parentRefs).toEqual([{ name: "afk-hub", sectionName: "designs-alias" }]);
    expect(route.spec.hostnames).toEqual([NAME]);
    expect(route.spec.rules).toEqual([
      {
        matches: [{ path: { type: "PathPrefix", value: "/dex/" }, headers: [{ name: "x-forwarded-host", value: `${NAME}:5556` }] }],
        filters: [{ type: "RequestHeaderModifier", requestHeaderModifier: { remove: ["cookie"] } }],
        backendRefs: [{ name: "dex", namespace: "dex", port: 5556 }],
      },
    ]);
    expect(find(docs, "ReferenceGrant", "afk-hub-door").spec.from).toContainEqual({ group: "gateway.networking.k8s.io", kind: "HTTPRoute", namespace: "afk" });
    // Dex at its own name for the Mac (AFK-8628), through the door's listener for it.
    const local = find(docs, "HTTPRoute", "dex-local");
    expect(local.metadata.namespace).toBe("afk");
    expect(local.spec.parentRefs).toEqual([{ name: "afk-hub", sectionName: "dex" }]);
    expect(local.spec.hostnames).toEqual(["dex.afk.localhost"]);
    expect(local.spec.rules).toEqual([
      {
        matches: [{ path: { type: "PathPrefix", value: "/dex/" } }],
        filters: [{ type: "RequestHeaderModifier", requestHeaderModifier: { remove: ["cookie"] } }],
        backendRefs: [{ name: "dex", namespace: "dex", port: 5556 }],
      },
    ]);
    // Nothing grants the door Dex's own key.
    expect(docs.filter((d) => d.kind === "ReferenceGrant").flatMap((d) => d.spec.to)).not.toContainEqual(expect.objectContaining({ kind: "Secret" }));
  });

  it("keeps its signing keys on a volume, so a token signed before stop.sh or a switch still verifies after", () => {
    const docs = renderDex(["--set-string", `tailnet=${NAME}`]);
    expect(dexConfig(docs)).toContain("storage:\n  type: sqlite3\n  config:\n    file: /var/dex/dex.db\n");
    expect(find(docs, "PersistentVolumeClaim", "dex").spec).toMatchObject({ storageClassName: "standard", accessModes: ["ReadWriteOnce"] });
    const dex = find(docs, "Deployment", "dex").spec;
    expect(dex.strategy).toEqual({ type: "RollingUpdate", rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
    expect(dex.template.spec.containers[0].volumeMounts).toContainEqual({ name: "data", mountPath: "/var/dex" });
    expect(dex.template.spec.volumes).toContainEqual({ name: "data", persistentVolumeClaim: { claimName: "dex" } });
  });

  it("runs a Dex whose refresh grant can't wedge its sqlite3 store, and restarts one whose store hangs", () => {
    const dex = find(renderDex(), "Deployment", "dex").spec.template.spec;
    const container = dex.containers[0];
    // v2.46.x deadlocks its one sqlite3 connection at the first refresh grant (dexidp/dex#5017).
    expect(container.image).toMatch(/^ghcr\.io\/dexidp\/dex:v2\.45\.1-distroless@sha256:[0-9a-f]{64}$/);
    // /dex/healthz keeps passing while storage hangs; /dex/keys reads storage on every request.
    expect(container.readinessProbe.httpGet.path).toBe("/dex/healthz");
    expect(container.livenessProbe).toEqual({
      httpGet: { path: "/dex/keys", port: "https", scheme: "HTTPS" },
      periodSeconds: 20,
      timeoutSeconds: 5,
      failureThreshold: 3,
    });
    expect(dex.terminationGracePeriodSeconds).toBe(10);
  });

  it("frees its node port while up.sh switches back, until the door gives it up", () => {
    expect(find(renderDex(["--set", "nodePort=0"]), "Service", "dex").spec.type).toBe("ClusterIP");
  });
});

describe.skipIf(!helm)("the disk that keeps Dex's keys (AFK-3161)", () => {
  const claimClass = (more: string[] = []) => find(renderDex(more), "PersistentVolumeClaim", "dex").spec.storageClassName;

  it("is on kind's class in the sample, and on the class the full copy's install names", () => {
    expect(claimClass()).toBe("standard");
    // AKS makes no class named standard, so a full copy's claim waited unbound until helm gave up.
    const install = readFileSync(path.join(ROOT, "deploy/copy/install.sh"), "utf8");
    const set = install.match(/h upgrade --install dex .*--set storageClass=(\S+)/)?.[1];
    expect(set).toBe("managed-csi");
    expect(claimClass(["--set", `storageClass=${set}`])).toBe("managed-csi");
  });
});

describe("the namespaces a full copy makes before its charts (AFK-3161)", () => {
  // The hub chart puts afk-terraform's Roles in a namespace it doesn't make, so its install fails without it.
  const made = (file: string) => readFileSync(path.join(ROOT, file), "utf8").match(/for ns in ((?:[\w-]+ )+)openbao; do/)?.[1].trim().split(" ");

  it("are the sample's, with the copy's cell for the sample's", () => {
    expect(made("deploy/copy/install.sh")).toEqual(made("deploy/local/up.sh")!.map((ns) => (ns === "afk-cell-local" ? "afk-cell-copy" : ns)));
  });
});

describe.skipIf(!helm)("the password of Dex's user (AFK-3161)", () => {
  it("is the one given where none is kept, as a full copy's install gives afk's minted one", () => {
    expect(find(renderDex(["--set", "password=minted-for-the-copy"]), "Secret", "dex-admin").stringData.password).toBe("minted-for-the-copy");
    expect(find(renderDex(), "Secret", "dex-admin").stringData.password).toMatch(/^\w{24}$/);
    const install = readFileSync(path.join(ROOT, "deploy/copy/install.sh"), "utf8");
    expect(install).toContain('--set-file "password=$CREDENTIAL/dex-password"');
  });
});
