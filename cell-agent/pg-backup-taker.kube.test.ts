import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "../src/lib/delivery/install-output";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// afk-pg's backup taker (AFK-12382) under its Role and its own admission
// policy, as deploy/cluster-base/install.sh renders them for hub-bundle,
// applied to a real kube-apiserver at the cells' version and written to as
// the taker: a token the server mints for the rendered afk-pg-backup-taker,
// as afk's server mints one through the rendered minter Role. The Backup CRD
// stands in for CloudNativePG's with the same spec fields, so the server
// prunes what the real one prunes; no operator runs, so a Backup is only
// stored.

const ROOT = path.join(__dirname, "..");
const RULE = "afk-pg's backup taker may only create afk-pg-taken-";
const BACKUPS = "/apis/postgresql.cnpg.io/v1/namespaces/afk/backups";
const TAKER = "afk-pg-backup-taker";

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string }; rules?: unknown[]; subjects?: unknown[] };

/** What install.sh renders for `env`, run against stand-ins for kubectl, helm and curl. */
function rendered(env: string): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-pg-backup-taker-"));
  try {
    const stand = (name: string, body: string) => {
      writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
      chmodSync(path.join(dir, name), 0o755);
    };
    stand("kubectl", "exit 0\n");
    stand("helm", "exit 0\n");
    stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
    const inst = path.join(dir, "hub");
    mkdirSync(inst);
    writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
    writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n${env}`);
    const r = spawnSync("bash", [path.join(ROOT, "deploy/cluster-base/install.sh"), inst], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "hub-bundle@test" },
    });
    if (r.status !== 0) throw new Error(`install.sh exited ${r.status}: ${r.stderr}`);
    return parseInstallOutput(r.stdout).blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS() as Doc)).filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const HUB_ENV = "AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\nAFK_PG_BACKUP_TAKER=true\n";
const takers = (docs: Doc[]) => docs.filter((d) => d.metadata?.name?.startsWith(TAKER) || d.metadata?.namespace === TAKER);

/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  Role: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/roles`,
  RoleBinding: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/rolebindings`,
  ValidatingAdmissionPolicy: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
};

/** CloudNativePG's Backup CRD as v1.30.1 has its spec: the same fields, so the same pruning. */
const CRD = {
  apiVersion: "apiextensions.k8s.io/v1",
  kind: "CustomResourceDefinition",
  metadata: { name: "backups.postgresql.cnpg.io" },
  spec: {
    group: "postgresql.cnpg.io",
    names: { kind: "Backup", listKind: "BackupList", plural: "backups", singular: "backup" },
    scope: "Namespaced",
    versions: [
      {
        name: "v1",
        served: true,
        storage: true,
        subresources: { status: {} },
        schema: {
          openAPIV3Schema: {
            type: "object",
            required: ["metadata", "spec"],
            properties: {
              apiVersion: { type: "string" },
              kind: { type: "string" },
              metadata: { type: "object" },
              spec: {
                type: "object",
                required: ["cluster"],
                properties: {
                  cluster: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
                  method: { type: "string", default: "barmanObjectStore", enum: ["barmanObjectStore", "volumeSnapshot", "plugin"] },
                  online: { type: "boolean" },
                  onlineConfiguration: { type: "object", properties: { immediateCheckpoint: { type: "boolean" }, waitForArchive: { type: "boolean", default: true } } },
                  pluginConfiguration: {
                    type: "object",
                    required: ["name"],
                    properties: { name: { type: "string" }, parameters: { type: "object", additionalProperties: { type: "string" } } },
                  },
                  target: { type: "string", enum: ["primary", "prefer-standby"] },
                },
              },
              status: { type: "object", properties: { phase: { type: "string" } } },
            },
          },
        },
      },
    ],
  },
};

/** The Backup take-base-backup makes (src/lib/afk-tools/base-backup.ts's takenBackup), at an hour of `hour`. */
const taken = (hour = "2026113010") => ({
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Backup",
  metadata: { name: `afk-pg-taken-${hour}`, namespace: "afk", labels: { "cnpg.io/scheduled-backup": "afk-pg-nightly" } },
  spec: { cluster: { name: "afk-pg" }, method: "plugin", pluginConfiguration: { name: "barman-cloud.cloudnative-pg.io" }, target: "primary" },
});

let api: KubeApi;
let taker: Kube;
let hour = 0;
/** A Backup the taker would make, at an hour no other case took. */
const fresh = () => taken(`20261201${String(hour++).padStart(2, "0")}`);

describe("afk-pg's backup taker as the bundle renders it (AFK-12382)", () => {
  it("renders on the hub its namespace, account, Role, binding, minter and policy, and no token Secret", () => {
    const docs = takers(rendered(HUB_ENV));
    expect(docs.map((d) => `${d.kind}/${d.metadata.name}`).sort()).toEqual([
      "Namespace/afk-pg-backup-taker",
      "Role/afk-pg-backup-taker",
      "Role/afk-pg-backup-taker-minter",
      "RoleBinding/afk-pg-backup-taker",
      "RoleBinding/afk-pg-backup-taker-minter",
      "ServiceAccount/afk-pg-backup-taker",
      "ValidatingAdmissionPolicy/afk-pg-backup-taker",
      "ValidatingAdmissionPolicyBinding/afk-pg-backup-taker",
    ]);
    const role = (name: string) => docs.find((d) => d.kind === "Role" && d.metadata.name === name)!;
    expect(role(TAKER)).toMatchObject({ metadata: { namespace: "afk" }, rules: [{ apiGroups: ["postgresql.cnpg.io"], resources: ["backups"], verbs: ["create", "get", "list"] }] });
    expect(role(`${TAKER}-minter`)).toMatchObject({ metadata: { namespace: TAKER }, rules: [{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: [TAKER], verbs: ["create"] }] });
    expect(docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === `${TAKER}-minter`)!.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
    expect(docs.find((d) => d.kind === "ValidatingAdmissionPolicyBinding")).toMatchObject({ spec: { policyName: TAKER, validationActions: ["Deny"] } });
    expect(docs.find((d) => d.kind === "ValidatingAdmissionPolicy")).toMatchObject({ spec: { failurePolicy: "Fail" } });
  });

  it("renders none of it on staging's bundle, or wherever hub.env doesn't ask", () => {
    expect(takers(rendered("AFK_STAGING_READER=true\nAFK_CELL_DELIVERER=true\n"))).toEqual([]);
    expect(takers(rendered("AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\n"))).toEqual([]);
  });

  it("refuses the switch without minted tokens, since the taker has no other", () => {
    expect(() => rendered("AFK_PG_BACKUP_TAKER=true\n")).toThrow(/AFK_PG_BACKUP_TAKER=true needs AFK_DELIVERERS_MINTED=true/);
  });
});

describe("afk-pg's backup taker on a real API server (AFK-12382)", () => {
  beforeAll(async () => {
    api = await startKubeApi();
    const docs = takers(rendered(HUB_ENV));
    await api.kube.create("/apis/apiextensions.k8s.io/v1/customresourcedefinitions", CRD);
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "afk" } });
    await api.kube.create("/api/v1/namespaces/afk/serviceaccounts", { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "afk-hub", namespace: "afk" } });
    for (const d of docs.filter((d) => d.kind === "Namespace")) await api.kube.create(AT[d.kind](d), d);
    for (const d of docs.filter((d) => d.kind !== "Namespace")) await api.kube.create(AT[d.kind](d), d);
    // The hub's server mints the taker's token through the minter Role, as src/lib/delivery/minted.ts does.
    const hubToken = await api.kube.create("/api/v1/namespaces/afk/serviceaccounts/afk-hub/token", { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: { expirationSeconds: 3600 } });
    const minted = await api.as(hubToken.status.token).create(`/api/v1/namespaces/${TAKER}/serviceaccounts/${TAKER}/token`, {
      apiVersion: "authentication.k8s.io/v1",
      kind: "TokenRequest",
      spec: { expirationSeconds: 3600 },
    });
    taker = api.as(minted.status.token);
    // The CRD serves once it is established, and the server enforces a new
    // policy only once its informer holds it, so a Backup the rule refuses is
    // tried until the refusal shows.
    for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
      const refused = await taker.create(BACKUPS, { ...taken("2026010100"), metadata: { ...taken("2026010100").metadata, name: "afk-pg-nightly-20260101000000" } }).then(
        () => false,
        (e: Error) => (e.message.includes(RULE) ? true : e.message.includes("404") || /not found|NotFound/.test(e.message) ? false : Promise.reject(e)),
      );
      if (refused) break;
      await api.kube.remove(`${BACKUPS}/afk-pg-nightly-20260101000000`).catch(() => undefined);
      if (Date.now() > until) throw new Error(`the policy refused no Backup by the taker within 60 s\n${api.log()}`);
    }
  }, 180_000);
  afterAll(async () => {
    await api?.stop();
  });

  it("makes the tool's Backup, lists and reads it, and meets AlreadyExists at a second take in the hour", async () => {
    const b = fresh();
    await taker.create(BACKUPS, b);
    expect((await taker.get(`${BACKUPS}/${b.metadata.name}`))?.spec).toEqual(b.spec);
    expect((await taker.list(BACKUPS)).map((x) => x.metadata.name)).toContain(b.metadata.name);
    await expect(taker.create(BACKUPS, b)).rejects.toThrow(/AlreadyExists|already exists|409/);
  });

  it("refuses a Backup named otherwise: as the schedule's own slot, by another hour's shape, or by generateName", async () => {
    const b = fresh();
    for (const metadata of [
      { ...b.metadata, name: "afk-pg-nightly-20261201090000" },
      { ...b.metadata, name: "afk-pg-taken-20261201" },
      { ...b.metadata, name: "afk-pg-taken-2026120109x" },
      { namespace: "afk", labels: b.metadata.labels, generateName: "afk-pg-taken-" },
    ]) {
      await expect(taker.create(BACKUPS, { ...b, metadata }), JSON.stringify(metadata)).rejects.toThrow(RULE);
    }
  });

  it("refuses any other label, annotation, owner or finalizer", async () => {
    const b = fresh();
    const owner = { apiVersion: "postgresql.cnpg.io/v1", kind: "ScheduledBackup", name: "afk-pg-nightly", uid: "00000000-0000-0000-0000-000000000001" };
    for (const meta of [
      { labels: {} },
      { labels: { "cnpg.io/scheduled-backup": "other" } },
      { labels: { "cnpg.io/scheduled-backup": "afk-pg-nightly", "cnpg.io/immediateBackup": "true" } },
      { labels: { "cnpg.io/scheduled-backup": "afk-pg-nightly", "cnpg.io/cluster": "afk-pg" } },
      { annotations: { "cnpg.io/note": "x" } },
      { ownerReferences: [owner] },
      { finalizers: ["afk.dev/hold"] },
    ]) {
      await expect(taker.create(BACKUPS, { ...b, metadata: { ...b.metadata, ...meta } }), JSON.stringify(meta)).rejects.toThrow(RULE);
    }
  });

  it("refuses any other spec: another cluster, method, plugin, parameters, target or online setting", async () => {
    const b = fresh();
    for (const spec of [
      { ...b.spec, cluster: { name: "other" } },
      { ...b.spec, method: "barmanObjectStore" },
      { ...b.spec, method: "volumeSnapshot" },
      { cluster: b.spec.cluster, pluginConfiguration: b.spec.pluginConfiguration, target: "primary" },
      { ...b.spec, pluginConfiguration: { name: "other.example.test" } },
      { ...b.spec, pluginConfiguration: { name: "barman-cloud.cloudnative-pg.io", parameters: { barmanObjectName: "elsewhere" } } },
      { ...b.spec, target: "prefer-standby" },
      { cluster: b.spec.cluster, method: "plugin", pluginConfiguration: b.spec.pluginConfiguration },
      { ...b.spec, online: false },
      { ...b.spec, onlineConfiguration: { immediateCheckpoint: true } },
    ]) {
      await expect(taker.create(BACKUPS, { ...b, spec }), JSON.stringify(spec)).rejects.toThrow(RULE);
    }
  });

  it("may not change, delete or read beyond Backups in afk, nor make one elsewhere", async () => {
    const b = fresh();
    await taker.create(BACKUPS, b);
    const at = `${BACKUPS}/${b.metadata.name}`;
    await expect(taker.patch(at, { metadata: { labels: { x: "1" } } })).rejects.toThrow(/403|forbidden/i);
    await expect(taker.patch(`${at}/status`, { status: { phase: "completed" } })).rejects.toThrow(/403|forbidden/i);
    await expect(taker.remove(at)).rejects.toThrow(/403|forbidden/i);
    await expect(taker.list("/api/v1/namespaces/afk/secrets")).rejects.toThrow(/403|forbidden/i);
    await expect(taker.list("/api/v1/namespaces/afk/pods")).rejects.toThrow(/403|forbidden/i);
    await expect(taker.create(`/api/v1/namespaces/${TAKER}/serviceaccounts/${TAKER}/token`, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: {} })).rejects.toThrow(/403|forbidden/i);
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "elsewhere" } });
    await expect(taker.create("/apis/postgresql.cnpg.io/v1/namespaces/elsewhere/backups", { ...b, metadata: { ...b.metadata, namespace: "elsewhere" } })).rejects.toThrow(/403|forbidden/i);
  });

  it("holds no other writer: the cluster's own admin still makes a Backup of any shape", async () => {
    await api.kube.create(BACKUPS, { ...taken(), metadata: { name: "afk-pg-nightly-20261201090000", namespace: "afk", labels: { "cnpg.io/scheduled-backup": "afk-pg-nightly", "cnpg.io/immediateBackup": "false" } } });
    expect(await api.kube.get(`${BACKUPS}/afk-pg-nightly-20261201090000`)).not.toBeNull();
  });
});
