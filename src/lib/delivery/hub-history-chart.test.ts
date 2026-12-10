import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart's query_history (AFK-3925), where helm is on the machine (not in the lander's container).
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
  const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), ...set.flatMap((s) => ["--set", s])]);
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const server = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.template.spec;
const afk = (docs: any[]) => server(docs).containers.find((c: any) => c.name === "afk");
const env = (docs: any[]) => Object.fromEntries(afk(docs).env.map((e: any) => [e.name, e.value]));

describe.skipIf(!helm)("the hub chart's query_history (AFK-3925)", () => {
  it("is off unless an installation turns it on", () => {
    const docs = render();
    expect(Object.keys(env(docs)).filter((k) => k.startsWith("AFK_HISTORY"))).toEqual([]);
    expect(docs.filter((d) => /history/.test(d.metadata.name))).toEqual([]);
    expect(find(docs, "Cluster", "afk-pg").spec.managed).toBeUndefined();
  });

  it("reads afk-pg's replica where there is one, and its primary only while it runs alone", () => {
    expect(env(render("postgres.history.enabled=true", "postgres.instances=2"))).toMatchObject({
      AFK_HISTORY_DB: "postgres://afk_history@afk-pg-ro.afk.svc:5432/afk_fixture?search_path=fixture",
      AFK_HISTORY_CLIENT_DB: "postgres://afk_history_client@afk-pg-ro.afk.svc:5432/afk_fixture?search_path=fixture",
    });
    expect(env(render("postgres.history.enabled=true")).AFK_HISTORY_DB).toMatch(/@afk-pg-rw\./);
  });

  it("hands the server each password as a file, never an environment value", () => {
    const docs = render("postgres.history.enabled=true");
    const c = afk(docs);
    expect(env(docs)).toMatchObject({
      AFK_HISTORY_PASSWORD_FILE: "/etc/afk-pg-history/password",
      AFK_HISTORY_CLIENT_PASSWORD_FILE: "/etc/afk-pg-history-client/password",
    });
    expect(c.env.filter((e: any) => e.valueFrom?.secretKeyRef)).toEqual([]);
    expect(c.volumeMounts).toEqual(
      expect.arrayContaining([
        { name: "pg-history", mountPath: "/etc/afk-pg-history", readOnly: true },
        { name: "pg-history-client", mountPath: "/etc/afk-pg-history-client", readOnly: true },
      ]),
    );
    for (const name of ["afk-pg-history", "afk-pg-history-client"]) {
      expect(server(docs).volumes).toContainEqual({
        name: name.replace(/^afk-/, ""),
        secret: { secretName: name, optional: true, items: [{ key: "password", path: "password" }] },
      });
    }
  });

  it("has afk-pg log both roles in with a password External Secrets mints once", () => {
    const docs = render("postgres.history.enabled=true");
    expect(find(docs, "Cluster", "afk-pg").spec.managed.roles).toEqual([
      { name: "afk_history", ensure: "present", login: true, connectionLimit: 4, passwordSecret: { name: "afk-pg-history" } },
      { name: "afk_history_client", ensure: "present", login: true, connectionLimit: 4, passwordSecret: { name: "afk-pg-history-client" } },
    ]);
    expect(find(docs, "Password", "afk-pg-history").apiVersion).toBe("generators.external-secrets.io/v1alpha1");
    for (const [name, user] of [["afk-pg-history", "afk_history"], ["afk-pg-history-client", "afk_history_client"]]) {
      const spec = find(docs, "ExternalSecret", name).spec;
      expect(spec.refreshInterval).toBe("0");
      expect(spec.target).toMatchObject({ name, template: { type: "kubernetes.io/basic-auth", data: { username: user, password: "{{ .password }}" } } });
      expect(spec.dataFrom).toEqual([{ sourceRef: { generatorRef: { apiVersion: "generators.external-secrets.io/v1alpha1", kind: "Password", name: "afk-pg-history" } } }]);
    }
  });

  it("gives a cluster initdb makes history-roles.sql's settings and set_config revoke, and a recovered one none", () => {
    const initdb = find(render("postgres.history.enabled=true"), "Cluster", "afk-pg").spec.bootstrap.initdb;
    expect(initdb.postInitSQL).toEqual(expect.arrayContaining(["CREATE ROLE afk_history_client NOLOGIN", "ALTER ROLE afk_history_client SET track_activities = off"]));
    expect(initdb.postInitApplicationSQL).toEqual([
      "REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC",
      "GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO afk",
    ]);
    const recovered = find(
      render("postgres.history.enabled=true", "postgres.recovery.enabled=true", "postgres.recovery.destinationPath=https://x/y", "postgres.recovery.serverName=old", "backup.serverName=new"),
      "Cluster",
      "afk-pg",
    ).spec;
    expect(recovered.bootstrap.initdb).toBeUndefined();
    expect(recovered.managed.roles).toHaveLength(2);
  });
});
