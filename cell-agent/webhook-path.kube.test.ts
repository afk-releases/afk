import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";
import { CELL_LABEL, CLIENT_LABEL } from "./templates.mts";
import { readWebhookPath, WEBHOOK_PATH_POD } from "./webhook-path.mts";

// The cell's webhook path read whole (AFK-10973), against a real
// kube-apiserver at the cells' version: the agent's own /verify served on
// loopback, named by a ValidatingWebhookConfiguration shaped as the chart's
// afk-cell-<cell>-verify, and the dry run sent through the agent's own
// client. The verify webhook answers it, refusing the unsigned image; with
// its way cut it isn't called; and without it the pod is let in. A dry run
// stores nothing.

const ZOT = "zot.sp.example.test";
const CELL = "sp";
const NS = "sp-acme";
const CLIENT = { id: "c-acme", slug: "acme" };
const WEBHOOKS = "/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations";
const RELEASE_PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();

let api: KubeApi;
let kube: Kube;
let server: Server;
let port: number;
let ca: string;
let dir: string;

const cfg = { cell: CELL, zotHost: ZOT, releaseKey: RELEASE_PEM };

/** The chart's verify webhook, at `url`. */
const verifyWebhook = (url: string) => ({
  apiVersion: "admissionregistration.k8s.io/v1",
  kind: "ValidatingWebhookConfiguration",
  metadata: { name: `afk-cell-${CELL}-verify` },
  webhooks: [
    {
      name: `verify.${CELL}.cells.afk.dev-squad.com`,
      admissionReviewVersions: ["v1"],
      sideEffects: "None",
      failurePolicy: "Fail",
      timeoutSeconds: 5,
      clientConfig: { url, caBundle: ca },
      namespaceSelector: { matchExpressions: [{ key: CELL_LABEL, operator: "In", values: [CELL] }, { key: CLIENT_LABEL, operator: "Exists" }] },
      rules: [{ apiGroups: [""], apiVersions: ["v1"], resources: ["pods"], operations: ["CREATE"], scope: "Namespaced" }],
      matchConditions: [{ name: "names-an-afk-image", expression: `object.spec.containers.exists(c, has(c.image) && c.image.lowerAscii().startsWith("${ZOT}/afk/"))` }],
    },
  ],
});

beforeAll(async () => {
  api = await startKubeApi();
  kube = api.kube;
  dir = mkdtempSync(path.join(tmpdir(), "afk-webhook-path-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", path.join(dir, "tls.key"), "-out", path.join(dir, "tls.crt")], { stdio: "ignore" });
  ca = readFileSync(path.join(dir, "tls.crt")).toString("base64");
  const agent = new Agent(
    readConfig({ CELL_NAME: CELL, CELL_NAMESPACE: `afk-cell-${CELL}`, HUB_MACHINES: "https://machines.example.test", HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: ZOT, CELL_CLIENT_ROLE: `afk-cell-${CELL}-client`, CELL_RELEASE_KEY: RELEASE_PEM }),
    kube,
  );
  // The cell's Zot holds no such image, so verify finds it unsigned.
  agent.zotRegistry = () => ({ manifest: async () => null, blob: async () => null });
  server = agent.admissionWebhook(dir, 0)!;
  await new Promise((r) => server.once("listening", r));
  port = (server.address() as { port: number }).port;
  await kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: NS, labels: { [CELL_LABEL]: CELL, [CLIENT_LABEL]: CLIENT.id } } });
}, 120_000);

afterAll(async () => {
  server?.close();
  await api?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const read = () => readWebhookPath(cfg, [CLIENT], (p, body) => kube.create(p, body));

describe("a cell's webhook path, read by a dry run (AFK-10973)", () => {
  it("reads answered where the verify webhook refuses the dry run's unsigned image, and stores nothing", async () => {
    await kube.create(WEBHOOKS, verifyWebhook(`https://127.0.0.1:${port}/verify`));
    // The API server reads a new webhook configuration within a second or so.
    let path = await read();
    for (let i = 0; i < 20 && path?.verdict !== "answered"; i++) {
      await new Promise((r) => setTimeout(r, 500));
      path = await read();
    }
    expect(path).toMatchObject({ verdict: "answered", namespace: NS });
    expect(path!.message).toMatch(/^403 admission webhook "verify\.sp\.cells\.afk\.dev-squad\.com" denied the request: .*afk\/webhook-path@sha256:0+ carries no signature/);
    expect(await kube.get(`/api/v1/namespaces/${NS}/pods/${WEBHOOK_PATH_POD}`)).toBeNull();
  }, 60_000);

  it("reads unanswered where the API server can't reach the webhook", async () => {
    // Nothing listens on the agent's port once its server is closed: the way is cut, as a moved peer cuts it.
    await new Promise((r) => server.close(r));
    const path = await read();
    expect(path).toMatchObject({ verdict: "unanswered", namespace: NS });
    expect(path!.message).toMatch(/failed calling webhook "verify\.sp\.cells\.afk\.dev-squad\.com"/);
  }, 60_000);

  it("reads admitted where no verify webhook is called, and still stores nothing", async () => {
    await kube.remove(`${WEBHOOKS}/afk-cell-${CELL}-verify`);
    let path = await read();
    for (let i = 0; i < 20 && path?.verdict !== "admitted"; i++) {
      await new Promise((r) => setTimeout(r, 500));
      path = await read();
    }
    expect(path).toMatchObject({ verdict: "admitted", message: null });
    expect(await kube.get(`/api/v1/namespaces/${NS}/pods/${WEBHOOK_PATH_POD}`)).toBeNull();
  }, 60_000);
});
