import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

// The local sample's Dex with colleagues beside the Admin (AFK-13408): a
// static user each, by email, whose password is a Secret of its own and whose
// hash alone is in Dex's config, and the Admin as it was. Where helm is on the
// machine: the `charts` project.
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const CHART = path.join(ROOT, "deploy/local/dex");
const ADA = "ada@acme.example";
const GRACE = "grace@globex.example";

const render = (people?: string[]) =>
  parseAllDocuments(
    execFileSync("helm", ["template", "dex", CHART, "-n", "dex", ...(people ? ["--set-json", `people=${JSON.stringify(people)}`] : [])], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  )
    .map((d) => d.toJS())
    .filter(Boolean) as any[];
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const config = (docs: any[]) => parse(find(docs, "Secret", "dex-config").stringData["config.yaml"]);
const secretOf = (email: string) => `dex-person-${createHash("sha256").update(email).digest("hex").slice(0, 10)}`;
const people = (docs: any[]) => docs.filter((d) => d.kind === "Secret" && d.metadata.name.startsWith("dex-person-"));
// The pod's checksum as the chart makes it, from the client secret this render made.
const checksum = (docs: any[], listed: string[]) =>
  createHash("sha256")
    .update(`https://dex.afk.localhost:5556/dex${find(docs, "Secret", "afk-hub-oidc").stringData["client-secret"]}admin@afk.localhost${listed.join(",")}`)
    .digest("hex")
    .slice(0, 16);
const annotation = (docs: any[]) => find(docs, "Deployment", "dex").spec.template.metadata.annotations["checksum/config"];

describe.skipIf(!helm)("the local sample's Dex with colleagues (AFK-13408)", () => {
  it("renders the Admin alone, as before, where no colleague is named", () => {
    const docs = render();
    expect(config(docs).staticPasswords.map((u: any) => ({ email: u.email, username: u.username, userID: u.userID }))).toEqual([
      { email: "admin@afk.localhost", username: "admin", userID: "admin" },
    ]);
    expect(people(docs)).toEqual([]);
    // The checksum as it was before colleagues, so an upgrade with none restarts nothing.
    expect(annotation(docs)).toBe(checksum(docs, []));
  });

  it("adds a user for each colleague by email, its password in a Secret of its own and its hash alone in the config", () => {
    const docs = render([ADA, GRACE]);
    const users = config(docs).staticPasswords;
    expect(users.map((u: any) => u.userID)).toEqual(["admin", ADA, GRACE]);
    for (const email of [ADA, GRACE]) {
      const secret = find(docs, "Secret", secretOf(email));
      expect(secret.stringData.email).toBe(email);
      expect(secret.stringData.password).toMatch(/^[A-Za-z0-9]{24}$/);
      const user = users.find((u: any) => u.userID === email);
      expect(user).toMatchObject({ email, username: email });
      expect(user.hash).toMatch(/^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/);
      expect(find(docs, "Secret", "dex-config").stringData["config.yaml"]).not.toContain(secret.stringData.password);
    }
    expect(people(docs)).toHaveLength(2);
    // Each its own password: never the Admin's, nor each other's.
    const passwords = [...people(docs), find(docs, "Secret", "dex-admin")].map((s) => s.stringData.password);
    expect(new Set(passwords).size).toBe(3);
  });

  it("keeps the Admin's entry and the issuer as they were beside colleagues", () => {
    const docs = render([ADA]);
    const c = config(docs);
    expect(c.issuer).toBe("https://dex.afk.localhost:5556/dex");
    expect(c.staticPasswords[0]).toMatchObject({ email: "admin@afk.localhost", username: "admin", userID: "admin" });
    expect(find(docs, "Secret", "dex-admin").stringData.email).toBe("admin@afk.localhost");
  });

  it("drops a colleague taken off the list, their user and their Secret both", () => {
    const docs = render([GRACE]);
    expect(config(docs).staticPasswords.map((u: any) => u.userID)).toEqual(["admin", GRACE]);
    expect(find(docs, "Secret", secretOf(ADA))).toBeUndefined();
    expect(people(docs).map((s) => s.metadata.name)).toEqual([secretOf(GRACE)]);
  });

  it("restarts Dex when the list changes, from the emails and never a hash, which is salted afresh at every render", () => {
    for (const listed of [[], [ADA], [ADA, GRACE]]) {
      const docs = render(listed);
      expect(annotation(docs)).toBe(checksum(docs, listed));
    }
    const docs = render([ADA]);
    expect(annotation(docs)).not.toBe(checksum(docs, []));
  });

  it("stays on Dex v2.45.1 by digest, with no connector (AFK-9088)", () => {
    const docs = render([ADA]);
    expect(find(docs, "Deployment", "dex").spec.template.spec.containers[0].image).toMatch(/^ghcr\.io\/dexidp\/dex:v2\.45\.1-distroless@sha256:[0-9a-f]{64}$/);
    expect(config(docs).connectors).toBeUndefined();
  });
});
