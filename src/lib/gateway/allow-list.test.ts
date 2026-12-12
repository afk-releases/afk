import { describe, expect, it } from "vitest";
import type { EgressEntryRecord } from "../domain/delivery-chains";
import { actionsPath, changeDiff, changeDigest, ciSpec, describeSpec, entryProblem, ENVIRONMENT_BINDING, productEntries, rowLines } from "./allow-list";
import { hostMatches } from "./suggestions";

const record = (productId: string, host: string, extra: Partial<EgressEntryRecord> = {}): EgressEntryRecord => ({
  productId,
  host,
  port: 443,
  mode: "tunnel",
  why: "",
  addedBy: "AFK-1",
  createdAt: "2026-10-19T00:00:00.000Z",
  updatedAt: "2026-10-19T00:00:00.000Z",
  ...extra,
});

describe("an allow-list entry (AFK-1006)", () => {
  const vars = new Set(["STRIPE_SECRET_KEY"]);

  it("takes a host, a wildcard tunnel and a declared non-web port, and refuses what can't stand", () => {
    expect(entryProblem("api.stripe.com", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "STRIPE_SECRET_KEY", prefix: "Bearer " }] }, vars)).toBeNull();
    expect(entryProblem("*.acme.example", 443, { mode: "tunnel" }, vars)).toBeNull();
    expect(entryProblem("whois.nic.uk", 43, { mode: "tunnel" }, vars)).toBeNull();
    expect(entryProblem("dns.google", 53, { mode: "tunnel" }, vars)).toBeNull();
    expect(entryProblem("10.0.0.1", 443, { mode: "tunnel" }, vars)).toMatch(/not a host name/);
    expect(entryProblem("localhost", 443, { mode: "tunnel" }, vars)).toMatch(/not a host name/);
    expect(entryProblem("*.stripe.com", 443, { mode: "inspect" }, vars)).toMatch(/wildcard/);
    expect(entryProblem("whois.nic.uk", 43, { mode: "inspect" }, vars)).toMatch(/tunnelled/);
    expect(entryProblem("api.stripe.com", 443, { mode: "tunnel", rules: [{ methods: ["GET"] }] }, vars)).toMatch(/inspect it instead/);
    expect(entryProblem("api.stripe.com", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "OTHER_KEY" }] }, vars)).toMatch(/Settings › Credentials/);
    expect(entryProblem("api.stripe.com", 443, { mode: "inspect", rules: [{ methods: ["get"] }] }, vars)).toMatch(/not a method/);
    expect(entryProblem("api.stripe.com", 443, { mode: "inspect", rules: [{ methods: [], path: "(" }] }, vars)).toMatch(/regular expression/);
  });

  it("says what it allows and puts in", () => {
    expect(describeSpec({ mode: "inspect", rules: [{ methods: ["GET"], path: "^/v1/x$" }], inject: [{ header: "authorization", credential: "STRIPE_SECRET_KEY", prefix: "Bearer " }] })).toEqual([
      "Inspected",
      "GET on ^/v1/x$",
      "Anything else is refused",
      "Puts in STRIPE_SECRET_KEY as a bearer token",
    ]);
    expect(describeSpec({ mode: "inspect", rules: [{ methods: ["GET"], path: "^/api/v2/organizations/acme/workspaces(/.*)?$" }] })[1]).toBe("GET on paths starting with /api/v2/organizations/acme/workspaces");
    expect(describeSpec({ mode: "inspect", rules: [{ methods: ["GET"], path: "^/api/v2\\.x(/.*)?$" }] })[1]).toBe("GET on paths starting with /api/v2.x");
    expect(describeSpec({ mode: "tunnel" }, 43)).toEqual(["Tunnelled on port 43: only TLS naming its host passes, unread"]);
    expect(describeSpec({ mode: "tunnel" }, 22)).toEqual(["Tunnelled on port 22: its traffic passes unread"]);
    expect(describeSpec({ mode: "tunnel" }, 80)).toEqual(["Tunnelled on port 80: its traffic passes unread"]);
  });

  it("says a row's lines without the mode and port its badges show (AFK-13975)", () => {
    expect(rowLines({ mode: "tunnel" })).toEqual(["Only TLS naming its host passes, unread"]);
    expect(rowLines({ mode: "tunnel" }, 8443)).toEqual(["Only TLS naming its host passes, unread"]);
    expect(rowLines({ mode: "tunnel" }, 80)).toEqual(["Its traffic passes unread"]);
    expect(rowLines({ mode: "inspect", rules: [{ methods: ["GET"] }] })).toEqual(["GET", "Anything else is refused"]);
  });

  it("shows a change as it stands and as it would be, and binds a yes to exactly it", () => {
    const add = { action: "add" as const, productId: "p", host: "api.stripe.com", port: 443, entry: { mode: "tunnel" as const }, before: null, why: "checkout", by: "AFK-1" };
    const diff = changeDiff(add, "shop", true);
    expect(diff).toContain("+Tunnelled: only TLS naming its host passes, unread");
    expect(diff).toContain("(not listed today)");
    expect(diff).toContain("never with its credentials");
    expect(changeDigest(add)).not.toBe(changeDigest({ ...add, why: "other" }));
    expect(changeDigest(add)).toBe(changeDigest({ ...add, by: "AFK-2" }));
  });

  it("gives a product its siblings' hosts and rules, never their credentials, its own standing in for theirs", () => {
    const sibling = record("b", "api.stripe.com", { mode: "inspect", rules: [{ methods: ["GET"] }], inject: [{ header: "authorization", credential: "B_KEY" }] });
    const both = record("b", "graph.microsoft.com");
    const own = record("a", "graph.microsoft.com", { mode: "inspect", inject: [{ header: "authorization", credential: "A_KEY" }] });
    const out = productEntries("a", [sibling, both, own], [own]);
    const stripe = out.find((e) => e.host === "api.stripe.com")!;
    expect(stripe.rules).toEqual([{ methods: ["GET"] }]);
    expect(stripe.inject).toBeUndefined();
    expect(out.find((e) => e.host === "graph.microsoft.com")!.inject).toEqual([{ header: "authorization", credential: "A_KEY" }]);
    expect(productEntries("a", [], [own])).toHaveLength(1);
  });

  it("reads CI with GET on its own repos' Actions only, and the rest of the API with nothing put in", () => {
    const spec = ciSpec([{ owner: "acme", repo: "shop" }, { owner: "acme", repo: "shop.infra" }], "cred");
    const source = actionsPath([{ owner: "acme", repo: "shop" }, { owner: "acme", repo: "shop.infra" }]);
    const path = new RegExp(source);
    expect(path.test("/repos/acme/shop/actions/runs")).toBe(true);
    expect(path.test("/repos/acme/shop.infra/actions")).toBe(true);
    expect(path.test("/repos/acme/shopxinfra/actions")).toBe(false);
    expect(path.test("/repos/acme/other/actions/runs")).toBe(false);
    expect(spec.rules).toEqual([
      { methods: ["GET", "HEAD"], path: source },
      { methods: [], path: source, deny: true },
      { methods: [], bare: true },
    ]);
    expect(spec.inject).toEqual([{ header: "authorization", credential: "cred", prefix: "Bearer " }]);
  });

  it("matches a suggested host against a list's wildcards", () => {
    expect(hostMatches("*.githubusercontent.com", "raw.githubusercontent.com")).toBe(true);
    expect(hostMatches("*.githubusercontent.com", "githubusercontent.com")).toBe(false);
    expect(hostMatches("docs.stripe.com", "docs.stripe.com")).toBe(true);
  });

  it("puts an environment's driver token in only on that environment's own host (AFK-1367)", () => {
    const spec = { mode: "inspect" as const, inject: [{ header: "authorization", credential: ENVIRONMENT_BINDING }] };
    expect(entryProblem("integration-fixture.cell.example.com", 443, spec, new Set(), "integration")).toBeNull();
    expect(entryProblem("api.stripe.com", 443, spec, new Set(), null)).toMatch(/own environments' hosts/);
    expect(entryProblem("integration-fixture.cell.example.com", 443, { mode: "inspect", inject: [{ header: "authorization", credential: ENVIRONMENT_BINDING, field: "a.b" }] }, new Set(), "integration")).toMatch(/no fields/);
    expect(describeSpec(spec)).toContain("Puts in the environment's driver token as authorization");
  });
});


// Public fixture certificates, made for this test with openssl, keys discarded (AFK-1933).
const FIXTURE_CA = `-----BEGIN CERTIFICATE-----
MIIBcDCCARagAwIBAgIUPXdT6RH27o3eJglcDPaon7xyACcwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSZml4dHVyZS1jbHVzdGVyLWNhMCAXDTI2MTAyNzEyMDQ0NVoY
DzIxMjYxMDAzMTIwNDQ1WjAdMRswGQYDVQQDDBJmaXh0dXJlLWNsdXN0ZXItY2Ew
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAS+oQuEFIy/h0I4WNAwJGlnlg1DBC8C
ZXS4/Y9RXTzOvrUYPHK5KEP85UKgUNoTGvnyY2DCh4fzJDt//PHUnVFhozIwMDAd
BgNVHQ4EFgQUk1LsZxTmc3z0gQN4/qYeZnN8/twwDwYDVR0TAQH/BAUwAwEB/zAK
BggqhkjOPQQDAgNIADBFAiEAzCt4GBta1RhHAquK/u5JMUee5BNUufPMLNOHIhJ7
R74CIAEHPgHuBdShgHXUGGjuiAVEYbpBr6SBgKL3liGGuiVX
-----END CERTIFICATE-----\n`;
const FIXTURE_LEAF = `-----BEGIN CERTIFICATE-----
MIIBaDCCAQ+gAwIBAgIUFq/4CvmQw787WXEjnSd0ahoHdd4wCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQYXBpLmZpeHR1cmUudGVzdDAgFw0yNjEwMjcxMjA0NDVaGA8y
MTI2MTAwMzEyMDQ0NVowGzEZMBcGA1UEAwwQYXBpLmZpeHR1cmUudGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABKDyqqSj1Ifn1/NDAzBfxwIYKQsdIX39cmeu
8DnDHmCBkRxBsFhYmjjyeJoBqOQ7xKba1z5luQXAX/sGMbh0ISajLzAtMB0GA1Ud
DgQWBBTr18w1wGJ6//yr863X3bLQZ7pfATAMBgNVHRMBAf8EAjAAMAoGCCqGSM49
BAMCA0cAMEQCIGDaahQT2t1SS/rXCqe2oxSrO0goZED8y1l3m9LT8s4YAiA+wuIr
SKM24cnlBNr7Fp+KH9PVvUcakQtc9izNgIhsSw==
-----END CERTIFICATE-----\n`;
const FIXTURE_OLD_CA = `-----BEGIN CERTIFICATE-----
MIIBZjCCAQygAwIBAgIUTcZB7fmsQXtmPoWk5DfEsHCcrBUwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOZml4dHVyZS1vbGQtY2EwHhcNMjAwMTAxMDAwMDAwWhcNMjEw
MTAxMDAwMDAwWjAZMRcwFQYDVQQDDA5maXh0dXJlLW9sZC1jYTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABJz7vEdw1v5uv0ts2eYkLDMkkK/Hht9t4NlWZIwTNOPj
xleiWPp/T5Vy+nFzkcjcvA9OYB7ZJY43EX99ajuH1MqjMjAwMB0GA1UdDgQWBBQY
ow8zm/rsiomH2v+RETUdn2SHADAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMC
A0gAMEUCIQCyImA7nyKx/Xa6msyWD1OjcbJuh49MCtPbQYr8FOAYSgIgEnHKYGUB
v7RvRW7ha5qIfwbTFlrP5EJySOLMsK/MJoA=
-----END CERTIFICATE-----\n`;

describe("an inspected entry's own upstream CA (AFK-1933)", () => {
  const spec = (upstreamCa: string, mode: "inspect" | "tunnel" = "inspect") => ({ mode, upstreamCa }) as const;

  it("stands where it is a CA that hasn't expired, on an inspected host alone", () => {
    expect(entryProblem("api.fixture.test", 443, spec(FIXTURE_CA), new Set())).toBeNull();
    expect(entryProblem("api.fixture.test", 443, spec(FIXTURE_CA, "tunnel"), new Set())).toMatch(/inspect it instead/);
  });

  it("refuses what isn't a CA certificate, or has expired", () => {
    expect(entryProblem("api.fixture.test", 443, spec("not a certificate"), new Set())).toMatch(/PEM certificates/);
    expect(entryProblem("api.fixture.test", 443, spec(FIXTURE_LEAF), new Set())).toMatch(/is not a CA certificate/);
    expect(entryProblem("api.fixture.test", 443, spec(FIXTURE_OLD_CA), new Set())).toMatch(/expired on 2021-01-01/);
    // Anything beside the certificates (a pasted key, stray text) is refused, since the whole goes to the gateway.
    const keyBlock = "-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----\n";
    expect(entryProblem("api.fixture.test", 443, spec(`${FIXTURE_CA}${keyBlock}`), new Set())).toMatch(/and nothing else/);
    expect(entryProblem("api.fixture.test", 443, spec(`note: ${FIXTURE_CA}`), new Set())).toMatch(/and nothing else/);
  });

  it("says on the card whose CA it is and when it expires, and a change of it is a change of the entry", () => {
    expect(describeSpec(spec(FIXTURE_CA))).toContain("Checks its upstream against its own CA alone (fixture-cluster-ca, expires 2126-10-03)");
    const change = (upstreamCa: string) => ({ action: "change" as const, productId: "p", host: "api.fixture.test", port: 443, entry: spec(upstreamCa), before: null, why: "w" });
    expect(changeDigest(change(FIXTURE_CA) as never)).not.toBe(changeDigest(change(FIXTURE_OLD_CA) as never));
  });
});
