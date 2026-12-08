import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetWebhookPaths, readWebhookPath, webhookPathGroupKey, webhookPathHeard, webhookPathReadings, webhookPathReported } from "./webhook-path";
import type { Cell, CellWebhookPath } from "./types";

const upserts = vi.hoisted(() => [] as { kind: string; label: string }[]);
vi.mock("../store/bound/products", () => ({ listProducts: async () => [{ id: "p-afk", slug: "afk" }] }));
vi.mock("../store/bound/alert-poll", () => ({ listAlertSources: async () => [], upsertAlertSource: async (s: { kind: string; label: string }) => void upserts.push(s) }));

const T0 = Date.parse("2026-11-27T08:00:00.000Z");
const MIN = 60_000;
const at = (ms: number) => new Date(ms).toISOString();

const cell = (id: string): Cell => ({
  id,
  name: `Cell ${id}`,
  provider: null,
  cluster: null,
  poolType: null,
  sessionBudget: 1,
  chartVersion: null,
  agentVersion: null,
  architectures: [],
  environments: null,
  registryDisk: null,
  kind: "hosted",
  pause: null,
  joinedAt: at(T0 - 600 * MIN),
  lastSeenAt: at(T0),
  forgottenAt: null,
});

const path = (verdict: CellWebhookPath["verdict"], message: string | null = "403 admission webhook denied"): CellWebhookPath => ({ verdict, namespace: "sp-acme", at: at(T0 - MIN), message });

afterEach(() => forgetWebhookPaths());

describe("a cell's webhook path, read for the alert poll (AFK-10973)", () => {
  it("reads unanswered and admitted bad with the runbook, and answered ok", () => {
    webhookPathReported("c1", path("unanswered", 'failed calling webhook "verify.sp.cells.afk.dev-squad.com"'), T0);
    webhookPathReported("c2", path("admitted", null), T0);
    webhookPathReported("c3", path("answered"), T0);
    const [broken, admitted, answered] = webhookPathReadings([cell("c1"), cell("c2"), cell("c3")], T0);
    expect(broken).toMatchObject({
      groupKey: webhookPathGroupKey("c1"),
      label: "Cell c1's webhooks don't answer the API server, so every pod start in its clients' namespaces is refused",
      bad: true,
      details: { verdict: "unanswered", namespace: "sp-acme", message: 'failed calling webhook "verify.sp.cells.afk.dev-squad.com"', runbook: expect.stringContaining("network.webhookSources") },
    });
    // A provider's Konnectivity episode reads unanswered with nothing changed, and the runbook says how to tell it.
    expect(broken.details?.runbook).toMatch(/Konnectivity servers[^]*`serverID`[^]*ends by itself/);
    expect(admitted).toMatchObject({ groupKey: "webhook-path:c2", bad: true, label: "Cell c2's verify webhook let in a pod naming an unsigned afk image" });
    expect(answered).toMatchObject({ groupKey: "webhook-path:c3", bad: false, label: "Cell c3's webhooks answer the API server" });
    expect(answered.details).not.toHaveProperty("runbook");
  });

  it("reads nothing for an unread dry run, a cell that reads no path, one never heard, or a hello past 30 minutes", () => {
    webhookPathReported("c1", path("unread", "403 violates PodSecurity"), T0);
    webhookPathReported("c2", null, T0);
    webhookPathReported("c3", path("unanswered"), T0 - 31 * MIN);
    expect(webhookPathReadings([cell("c1"), cell("c2"), cell("c3"), cell("c4")], T0)).toEqual([]);
    // Heard again, the stale cell reads once more.
    webhookPathReported("c3", path("unanswered"), T0);
    expect(webhookPathReadings([cell("c3")], T0)).toMatchObject([{ bad: true }]);
  });

  it("keeps what an older agent's hello said nothing of, and forgets a path an agent no longer reads", async () => {
    webhookPathHeard("c1", path("unanswered"));
    webhookPathHeard("c1", undefined);
    expect(webhookPathReadings([cell("c1")])).toMatchObject([{ bad: true }]);
    webhookPathHeard("c1", null);
    expect(webhookPathReadings([cell("c1")])).toEqual([]);
    // The first path heard made the source, once.
    await vi.waitFor(() => expect(upserts).toEqual([{ productId: "p-afk", kind: "webhook_path", label: "Cells' webhook paths" }]));
  });

  it("reads a hello's webhookPath: null where the agent reads none, nothing where it isn't one", () => {
    expect(readWebhookPath(null)).toBeNull();
    expect(readWebhookPath(undefined)).toBeUndefined();
    expect(readWebhookPath({ verdict: "answered", namespace: "sp-acme", at: at(T0), message: "x".repeat(400) })).toEqual({ verdict: "answered", namespace: "sp-acme", at: at(T0), message: "x".repeat(300) });
    expect(readWebhookPath({ verdict: "fine", namespace: "sp-acme", at: at(T0), message: null })).toBeUndefined();
    expect(readWebhookPath({ verdict: "answered", namespace: "Not A Namespace", at: at(T0), message: null })).toBeUndefined();
    expect(readWebhookPath({ verdict: "answered", namespace: "sp-acme", at: "yesterday", message: null })).toBeUndefined();
    expect(readWebhookPath({ verdict: "admitted", namespace: "sp-acme", at: at(T0) })).toEqual({ verdict: "admitted", namespace: "sp-acme", at: at(T0), message: null });
  });
});
