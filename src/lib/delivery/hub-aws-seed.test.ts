import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// A rehearsal hub on EKS rebuilt from nothing with no person (AFK-2146): its
// secrets from Secrets Manager, its own issuer served live, and the seed's
// keyless Bedrock account at a fixed id. Where helm is on the machine.
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

describe.skipIf(!helm)("the hub chart's rebuild with no person (AFK-2146)", () => {
  const render = (values: string[], ...set: string[]) => {
    const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", ...values.flatMap((v) => ["-f", path.join(ROOT, v)]), ...set.flatMap((s) => ["--set", s])]);
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  // The AWS sample with a rehearsal's seed beside it: the sample names none (AFK-5004).
  const aws = (...set: string[]) => render(["examples/aws/hub/values.yaml", "src/lib/delivery/hub-aws-seed.values.yaml"], ...set);
  const azure = (...set: string[]) => render(["examples/azure/hub/values.yaml"], ...set);
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const pod = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.template.spec;
  const env = (docs: any[], container = "afk") => {
    const spec = pod(docs);
    const c = [...(spec.initContainers ?? []), ...spec.containers].find((x: any) => x.name === container);
    return Object.fromEntries(c.env.filter((e: any) => "value" in e).map((e: any) => [e.name, e.value]));
  };
  const mounts = (docs: any[]) => pod(docs).containers.find((c: any) => c.name === "afk").volumeMounts;
  const volume = (docs: any[], name: string) => pod(docs).volumes.find((v: any) => v.name === name);

  it("signs people in by afk itself with identityProvider.own: no OIDC policy at the door and no client secret, the board's route still marked people", () => {
    const own = aws("identityProvider.own=true");
    expect(find(own, "SecurityPolicy", "afk-hub-board")).toBeUndefined();
    expect(env(own).AFK_OIDC_OWN).toBe("1");
    const board = find(own, "HTTPRoute", "afk-hub-board");
    expect(JSON.stringify(board)).toContain('"name":"x-afk-door","value":"people"');
    // Every rule of the board's route drops an ID token a client sent.
    for (const rule of board.spec.rules) {
      const mod = rule.filters.find((f: any) => f.type === "RequestHeaderModifier").requestHeaderModifier;
      expect(mod.remove).toEqual(["x-afk-door-person", "x-afk-id-token"]);
    }
    // Off, as every hub but a rebuilt rehearsal's: the door's OIDC policy signs people in.
    const door = aws();
    expect(find(door, "SecurityPolicy", "afk-hub-board").spec.oidc.clientSecret.name).toBe("afk-hub-oidc");
    expect(env(door).AFK_OIDC_OWN).toBeUndefined();
  });

  it("seeds a scripted account only where seed.scriptedAccount names one, beside the keyed account (AFK-3561)", () => {
    const docs = aws("seed.scriptedAccount=scripted");
    expect(env(docs).AFK_SEED_SCRIPTED_ACCOUNT).toBe("scripted");
    expect(env(docs, "seed").AFK_SEED_SCRIPTED_ACCOUNT).toBe("scripted");
    expect(env(docs).AFK_SEED_ACCOUNT).toBe(env(aws()).AFK_SEED_ACCOUNT);
    expect(env(aws()).AFK_SEED_SCRIPTED_ACCOUNT).toBeUndefined();
    // A real board seeds nothing, so the chart refuses the value there.
    expect(() => aws("seed.scriptedAccount=scripted", "seedFixture=false")).toThrow(/a real board \(seedFixture false\) makes no scripted account/);
  });

  it("seeds quietly only where seed.quiet asks, and refuses it on a real board (AFK-7342)", () => {
    expect(env(aws("seed.quiet=true")).AFK_SEED_QUIET).toBe("1");
    expect(env(aws("seed.quiet=true"), "seed").AFK_SEED_QUIET).toBe("1");
    expect(env(aws()).AFK_SEED_QUIET).toBeUndefined();
    expect(() => aws("seed.quiet=true", "seedFixture=false")).toThrow(/seed.quiet is for a fixture board's seed/);
  });

  it("proves its releases only where releaseProof names a product, on a fixture board with a keyed account (AFK-5519)", () => {
    const on = aws("releaseProof.product=release-proof", "releaseProof.model=haiku", "releaseProof.perDay=12", "releaseProof.quietMinutes=5");
    for (const c of ["afk", "seed"]) {
      expect(env(on, c)).toMatchObject({ AFK_RELEASE_PROOF: "release-proof", AFK_RELEASE_PROOF_MODEL: "haiku", AFK_RELEASE_PROOF_PER_DAY: "12", AFK_RELEASE_PROOF_QUIET_MIN: "5" });
    }
    expect(env(aws("releaseProof.product=release-proof"))).toMatchObject({ AFK_RELEASE_PROOF_PER_DAY: "8", AFK_RELEASE_PROOF_QUIET_MIN: "20" });
    expect(env(aws("releaseProof.product=release-proof")).AFK_RELEASE_PROOF_MODEL).toBeUndefined();
    // The key's monthly limit, only where the values give one (AFK-11646).
    expect(env(aws("releaseProof.product=release-proof", "releaseProof.monthlyLimitUsd=50")).AFK_RELEASE_PROOF_LIMIT_USD).toBe("50");
    expect(env(aws("releaseProof.product=release-proof")).AFK_RELEASE_PROOF_LIMIT_USD).toBeUndefined();
    expect(env(aws()).AFK_RELEASE_PROOF).toBeUndefined();
    expect(env(azure()).AFK_RELEASE_PROOF).toBeUndefined();
    expect(() => aws("releaseProof.product=release-proof", "seedFixture=false")).toThrow(/a real board .* proves nothing on itself/);
    expect(() => aws("releaseProof.product=release-proof", "seed.account=")).toThrow(/releaseProof.product needs seed.account/);
  });

  it("builds its own release only where soakBuild names a product, on a fixture board (AFK-12618)", () => {
    expect(env(aws("soakBuild.product=fixture", "soakBuild.quietMinutes=3"))).toMatchObject({ AFK_SOAK_BUILD: "fixture", AFK_SOAK_BUILD_QUIET_MIN: "3" });
    expect([env(aws("soakBuild.product=fixture")).AFK_SOAK_BUILD_QUIET_MIN, env(aws()).AFK_SOAK_BUILD, env(azure()).AFK_SOAK_BUILD]).toEqual(["10", undefined, undefined]);
  });

  it("refuses soakBuild on a real board (AFK-12618)", () => {
    expect(() => aws("soakBuild.product=fixture", "seedFixture=false")).toThrow(/soakBuild is a fixture board's/);
    expect(() => aws("soakBuild.product=fixture", "realBoard=true")).toThrow(/soakBuild is a fixture board's/);
  });

  it("runs afk's own setup only where soakSetup names a product, and refuses it on a real board (AFK-14021)", () => {
    expect(env(aws("soakSetup.product=release-proof")).AFK_SOAK_SETUP).toBe("release-proof");
    expect([env(aws()).AFK_SOAK_SETUP, env(azure()).AFK_SOAK_SETUP]).toEqual([undefined, undefined]);
    expect(() => aws("soakSetup.product=release-proof", "seedFixture=false")).toThrow(/soakSetup is a fixture board's/);
    expect(() => aws("soakSetup.product=release-proof", "realBoard=true")).toThrow(/soakSetup is a fixture board's/);
  });

  it("names Proof session only where seed.proofSession asks, and refuses it on a real board (AFK-9601)", () => {
    expect(env(aws("seed.proofSession=true")).AFK_SEED_PROOF_SESSION).toBe("1");
    expect(env(aws("seed.proofSession=true"), "seed").AFK_SEED_PROOF_SESSION).toBe("1");
    expect(env(aws()).AFK_SEED_PROOF_SESSION).toBeUndefined();
    expect(env(azure()).AFK_SEED_PROOF_SESSION).toBeUndefined();
    expect(() => aws("seed.proofSession=true", "seedFixture=false")).toThrow(/a real board \(seedFixture false\) has no Proof session/);
    expect(() => aws("seed.proofSession=true", "realBoard=true")).toThrow(/the real board \(realBoard true\) has no Proof session/);
  });

  it("names the fixture Atlassian site only where seed.fixtureAtlassianSite does, and refuses it on a real board (AFK-14488)", () => {
    expect(env(aws("seed.fixtureAtlassianSite=fixture.atlassian.net")).AFK_FIXTURE_ATLASSIAN_SITE).toBe("fixture.atlassian.net");
    expect([env(aws()).AFK_FIXTURE_ATLASSIAN_SITE, env(azure()).AFK_FIXTURE_ATLASSIAN_SITE]).toEqual([undefined, undefined]);
    expect(() => aws("seed.fixtureAtlassianSite=fixture.atlassian.net", "seedFixture=false")).toThrow(/a real board \(seedFixture false\) has no fixture Atlassian site/);
    expect(() => aws("seed.fixtureAtlassianSite=fixture.atlassian.net", "realBoard=true")).toThrow(/the real board \(realBoard true\) has no fixture Atlassian site/);
  });

  it("leaves the AWS sample itself unseeded, naming no secret or role its bootstrap doesn't make (AFK-5004)", () => {
    const sample = render(["examples/aws/hub/values.yaml"]);
    expect(sample.filter((d) => ["SecretStore", "ExternalSecret"].includes(d.kind))).toEqual([]);
    expect(env(sample).AFK_SEED_ACCOUNT).toBeUndefined();
    expect(JSON.stringify(sample)).not.toMatch(/arn:aws:iam::\d+:role/);
  });

  it("tells the server its cloud, so an EKS hub's monitor scans what the bundle runs on EKS alone (AFK-3005)", () => {
    expect(env(aws()).AFK_HUB_CLOUD).toBe("aws");
    expect(env(azure()).AFK_HUB_CLOUD).toBe("azure");
  });

  it("reads the AWS sample's secrets from Secrets Manager as External Secrets' own identity, into the Secrets the server mounts", () => {
    const docs = aws();
    expect(find(docs, "SecretStore", "afk-hub-secrets-manager")).toMatchObject({
      apiVersion: "external-secrets.io/v1",
      spec: { provider: { aws: { service: "SecretsManager", region: "eu-west-2" } } },
    });
    expect(find(docs, "SecretStore", "afk-hub-secrets-manager").spec.provider.aws.auth).toBeUndefined();
    const accounts = find(docs, "ExternalSecret", "afk-hub-claude-accounts").spec;
    expect(accounts).toMatchObject({
      secretStoreRef: { name: "afk-hub-secrets-manager", kind: "SecretStore" },
      target: { name: "afk-hub-claude-accounts", creationPolicy: "CreateOrMerge" },
      data: [{ secretKey: "hub-fixture.token", remoteRef: { key: "afk-example-hub/claude-hub-fixture" } }],
    });
    expect(find(docs, "ExternalSecret", "afk-hub-github-app").spec).toMatchObject({
      target: { name: "afk-hub-github-app", creationPolicy: "CreateOrMerge" },
      data: [{ secretKey: "github-app.json", remoteRef: { key: "afk-example-hub/github-app" } }],
    });
    // The chart owns neither Secret: the ExternalSecret makes it, no release does.
    expect(docs.filter((d) => d.kind === "Secret").map((d) => d.metadata.name)).not.toContain("afk-hub-claude-accounts");
    expect(docs.filter((d) => d.kind === "Secret").map((d) => d.metadata.name)).not.toContain("afk-hub-github-app");
  });

  it("puts the App at afk's GITHUB_APP_PATH and the accounts at ~/.afk/accounts, and waits for both before the seed and the server start", () => {
    const docs = aws();
    const e = env(docs);
    // git-of-record.ts: GITHUB_APP_PATH is SECRETS_DIR/github-app.json, and SECRETS_DIR is AFK_SECRETS_DIR.
    expect(e.AFK_SECRETS_DIR).toBe("/data/secrets");
    expect(mounts(docs)).toContainEqual({ name: "github-app", mountPath: "/data/secrets/github-app.json", subPath: "github-app.json", readOnly: true });
    // hub-seed.mts's keyed account is $HOME/.afk/accounts/<slug>.token.
    expect(e.HOME).toBe("/data/home");
    expect(e.AFK_SEED_ACCOUNT).toBe("hub-fixture");
    expect(mounts(docs)).toContainEqual({ name: "accounts", mountPath: "/data/home/.afk/accounts", readOnly: true });
    expect(volume(docs, "accounts").secret).toEqual({ secretName: "afk-hub-claude-accounts", optional: false });
    expect(volume(docs, "github-app").secret.optional).toBeUndefined();
    expect(env(docs, "seed").AFK_SEED_ACCOUNT).toBe("hub-fixture");
    // Without them, the put Secret stays optional, as before.
    const put = aws("seed.secretsManager.claudeAccounts=null", "seed.secretsManager.githubApp.secret=");
    expect(volume(put, "accounts").secret.optional).toBe(true);
    expect(put.find((d) => d.kind === "SecretStore" || d.kind === "ExternalSecret")).toBeUndefined();
  });

  it("refuses Secrets Manager off EKS, without the Secret it writes, or with a seed account it doesn't write", () => {
    expect(azure().find((d) => d.kind === "SecretStore")).toBeUndefined();
    expect(() => azure("seed.secretsManager.region=eu-west-2", "seed.secretsManager.githubApp.secret=x/github-app", "server.githubAppSecret=afk-hub-github-app")).toThrow(
      /for cloud aws alone/,
    );
    expect(() => aws("server.githubAppSecret=")).toThrow(/needs server.githubAppSecret/);
    expect(() => aws("server.claudeAccountsSecret=")).toThrow(/needs server.claudeAccountsSecret/);
    expect(() => aws("seed.secretsManager.region=")).toThrow(/seed.secretsManager.region is required/);
    expect(() => aws("seed.account=someone-else")).toThrow(/none of seed.secretsManager.claudeAccounts' slugs/);
    expect(() => aws("seed.account=", "seed.secretsManager.claudeAccounts[0].slug=Not A Slug")).toThrow(/has a slug/);
  });

  it("serves the hub's own issuer on its hostname, rewritten to the server's two routes, unsigned", () => {
    const docs = aws();
    expect(env(docs).AFK_ISSUER).toBe("https://issuer.afk.example.com");
    const rules = find(docs, "HTTPRoute", "afk-hub-issuer").spec.rules;
    const byPath = Object.fromEntries(rules.map((r: any) => [r.matches[0].path.value, r]));
    // account-issuer.ts's discovery document names `${iss}/jwks`.
    for (const [from, to] of [
      ["/.well-known/openid-configuration", "/api/issuer/openid-configuration"],
      ["/jwks", "/api/issuer/jwks"],
    ]) {
      const rule = byPath[from];
      expect(rule.matches).toEqual([{ method: "GET", path: { type: "Exact", value: from } }]);
      expect(rule.backendRefs).toEqual([{ name: "afk-hub", port: 2350 }]);
      expect(rule.filters).toContainEqual({ type: "URLRewrite", urlRewrite: { path: { type: "ReplaceFullPath", replaceFullPath: to } } });
      const headers = rule.filters.find((f: any) => f.type === "RequestHeaderModifier").requestHeaderModifier;
      expect(headers.set).toEqual([{ name: "x-afk-door", value: "issuer" }]);
      expect(headers.remove).toEqual(expect.arrayContaining(["x-afk-id-token", "authorization", "cookie"]));
    }
    // No SecurityPolicy covers it: the board's targets its own route alone.
    expect(docs.filter((d) => d.kind === "SecurityPolicy").flatMap((p) => p.spec.targetRefs.map((t: any) => t.name))).not.toContain("afk-hub-issuer");
  });

  it("keeps the issuer static where issuer.own is off, and refuses a document at one of its paths, or no hostname", () => {
    const off = azure();
    expect(env(off).AFK_ISSUER).toBeUndefined();
    expect(JSON.stringify(find(off, "HTTPRoute", "afk-hub-issuer"))).not.toMatch(/backendRefs/);
    expect(() => aws("issuer.documents./jwks={}")).toThrow(/issuer.documents names \/jwks, which issuer.own serves/);
    expect(() => aws("hostnames.issuer=")).toThrow(/hostnames.issuer/);
  });

  it("hands the seed its keyless Bedrock account's fixed id, role and Region, which need the hub's own issuer", () => {
    const e = env(aws(), "seed");
    expect(e).toMatchObject({
      AFK_SEED_BEDROCK_ACCOUNT_ID: "00000000-0000-4000-8000-000000000000",
      AFK_SEED_BEDROCK_ROLE_ARN: "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-bedrock",
      AFK_SEED_BEDROCK_REGION: "eu-west-2",
    });
    expect(env(azure()).AFK_SEED_BEDROCK_ACCOUNT_ID).toBeUndefined();
    expect(() => aws("issuer.own=false")).toThrow(/seed.bedrock needs issuer.own/);
    expect(() => aws("seed.bedrock.roleArn=")).toThrow(/seed.bedrock.roleArn is required/);
  });
});
