import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";
import { stampStandIn } from "./chart-image.fixture";

// The fence's afk-sessions-kube policy on a session's claims (AFK-8937), as
// the cell chart renders it, applied to a real kube-apiserver at the cells'
// version and written to as a session's identity: a token the server mints
// for the rendered afk-session-do, bound by the rendered ClusterRole. The
// `kube` check runs it with the helm scripts/kube-api.sh fetches on its
// PATH; where helm or the server is missing, beforeAll throws and every case
// fails. No controller runs, so the server's admin stands in for the binder.

const SESSIONS = "afk-sessions-kube";
const MADE = "claims";
const RULE = "a claim a session's identity writes names no volume";
const values = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
sessionsKube:
  enabled: true
  identities: [do]
`;

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };

function render(): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-sessions-claims-"));
  try {
    cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
    stampStandIn(path.join(dir, "c"));
    writeFileSync(path.join(dir, "v.yaml"), values);
    const out = execFileSync(
      "helm",
      ["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=fence", "--show-only", "templates/sessions-kube.yaml"],
      { encoding: "utf8" },
    );
    return parseAllDocuments(out)
      .map((d) => d.toJS() as Doc)
      .filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  ClusterRole: () => "/apis/rbac.authorization.k8s.io/v1/clusterroles",
  ClusterRoleBinding: () => "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
  ValidatingAdmissionPolicy: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
};
/** The rendered objects the claim rule needs: the identity, its write role and binding, and the policy that holds it. */
const NEEDED = new Set(["Namespace", "ServiceAccount", "ClusterRole/afk-sessions-kube", "ClusterRoleBinding", "ValidatingAdmissionPolicy/afk-sessions-kube", "ValidatingAdmissionPolicyBinding/afk-sessions-kube"]);

const claims = `/api/v1/namespaces/${MADE}/persistentvolumeclaims`;
const claim = (name: string, volumeName?: string) => ({
  apiVersion: "v1",
  kind: "PersistentVolumeClaim",
  metadata: { name },
  spec: { accessModes: ["ReadWriteOnce"], storageClassName: "grows", resources: { requests: { storage: "1Gi" } }, ...(volumeName ? { volumeName } : {}) },
});

let api: KubeApi;
let session: Kube;
let made = 0;

/** A claim the session made, bound by the admin as the binder would: spec.volumeName, then Bound on its status. */
async function bound(name: string) {
  await session.create(claims, claim(name));
  await api.kube.create("/api/v1/persistentvolumes", {
    apiVersion: "v1",
    kind: "PersistentVolume",
    metadata: { name: `pv-${name}` },
    spec: { capacity: { storage: "1Gi" }, accessModes: ["ReadWriteOnce"], storageClassName: "grows", hostPath: { path: `/tmp/${name}` }, claimRef: { namespace: MADE, name } },
  });
  await api.kube.patch(`${claims}/${name}`, { spec: { volumeName: `pv-${name}` } });
  await api.kube.patch(`${claims}/${name}/status`, { status: { phase: "Bound", capacity: { storage: "1Gi" } } });
}

beforeAll(async () => {
  api = await startKubeApi();
  const docs = render().filter((d) => NEEDED.has(d.kind) || NEEDED.has(`${d.kind}/${d.metadata.name}`));
  expect(docs.map((d) => d.kind).sort()).toEqual(["ClusterRole", "ClusterRoleBinding", "Namespace", "ServiceAccount", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"]);
  for (const d of docs) await api.kube.create(AT[d.kind](d), d);
  const minted = await api.kube.create(`/api/v1/namespaces/${SESSIONS}/serviceaccounts/afk-session-do/token`, {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { expirationSeconds: 3600 },
  });
  session = api.as(minted.status.token);
  // A class that lets a claim grow, since the server's resize plugin reads it.
  await api.kube.create("/apis/storage.k8s.io/v1/storageclasses", {
    apiVersion: "storage.k8s.io/v1",
    kind: "StorageClass",
    metadata: { name: "grows" },
    provisioner: "example.test/none",
    allowVolumeExpansion: true,
  });
  // A namespace the session makes, marked as the policy reads one it made.
  await session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: MADE, labels: { "afk.dev-squad.com/made-by": "afk-sessions-kube" } } });
  // The server enforces a new policy only once its informer holds it, so a
  // write the rule refuses is tried until the refusal shows.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const name = `probe-${made++}`;
    const refused = await session.create(claims, claim(name, "pv-elsewhere")).then(
      () => false,
      (e: Error) => (e.message.includes(RULE) ? true : Promise.reject(e)),
    );
    if (refused) break;
    await api.kube.remove(`${claims}/${name}`);
    if (Date.now() > until) throw new Error(`the policy refused no claim naming a volume within 60 s\n${api.log()}`);
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
});

describe("a session's claims under the fence's policy (AFK-8937)", () => {
  it("lets a session grow a claim it made once the binder bound it", async () => {
    await bound("grown");
    await session.patch(`${claims}/grown`, { spec: { resources: { requests: { storage: "2Gi" } } } });
    expect((await api.kube.get(`${claims}/grown`))?.spec.resources.requests.storage).toBe("2Gi");
  });

  it("refuses a claim made naming a volume", async () => {
    await expect(session.create(claims, claim("named", "pv-elsewhere"))).rejects.toThrow(RULE);
    expect(await api.kube.get(`${claims}/named`)).toBeNull();
  });

  it("refuses an update naming a volume on a claim the binder hasn't bound", async () => {
    await session.create(claims, claim("unbound"));
    await expect(session.patch(`${claims}/unbound`, { spec: { volumeName: "pv-elsewhere" } })).rejects.toThrow(RULE);
    expect((await api.kube.get(`${claims}/unbound`))?.spec.volumeName).toBeUndefined();
  });
});
