import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A research pod's queue and lifetime (AFK-1007), off-cluster: its inbox
 * hands each request over once, its answer settles the parent's wait, and
 * its Sandbox runs only while its parent's pod does.
 */

const links = new Map<string, { pull: boolean }>();
vi.mock("../runner-link", () => ({ liveLink: (id: string) => links.get(id) }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => {}, evalEndsWithSession: async () => {} }));

const research = await import("./research");
const { hashToken } = await import("../sign-in");

type Pods = { byParent: Map<string, unknown>; byId: Map<string, unknown> };
const { noteResearchPod } = await import("../research/tokens");
const { noteBooting } = await import("./sessions");
const pods = () => (globalThis as unknown as { __afkResearchPods: Pods }).__afkResearchPods;

function seedPod(id: string, parentId: string, token: string) {
  let markUp!: () => void;
  const up = new Promise<void>((r) => (markUp = r));
  const pod = { id, parentId, cellId: "cell1", clientId: "c1", tokenHash: hashToken(token), memoryBytes: 1, up, markUp, heard: false, queue: [] as unknown[], wake: null, ended: false };
  pods().byId.set(id, pod);
  pods().byParent.set(parentId, pod);
  noteResearchPod(id, pod.tokenHash, parentId);
  return pod;
}

afterEach(() => {
  research.forgetResearchPods();
  links.clear();
});

describe("a research pod (AFK-1007)", () => {
  it("is known by its token only while it lives, and names its parent", () => {
    seedPod("r1", "s1", "afkresearch.t1");
    expect(research.researchWithToken(hashToken("afkresearch.t1"))).toBe("r1");
    expect(research.researchWithToken(hashToken("afkresearch.other"))).toBeNull();
    expect(research.researchParent("r1")).toBe("s1");
    expect(research.isResearchPod("r1")).toBe(true);
  });

  it("hands its inbox each request once, and answers the parent's wait", async () => {
    const pod = seedPod("r1", "s1", "afkresearch.t1") as { queue: unknown[] };
    const answer = new Promise((resolve, reject) => pod.queue.push({ request: { id: "q1", question: "?", resume: null }, sent: false, resolve, reject }));
    expect(await research.nextResearchRequest("r1", 10)).toEqual({ id: "q1", question: "?", resume: null });
    expect(await research.nextResearchRequest("r1", 10)).toBeNull();
    const outcome = { answer: "a", sources: [], fetches: [], transcript: [], costUsd: 0, modelUsage: null, cliSessionId: null };
    expect(research.answerResearchRequest("r1", "q1", outcome)).toBe(true);
    expect(await answer).toEqual(outcome);
    expect(research.answerResearchRequest("r1", "q1", outcome)).toBe(false);
  });

  it("runs while its parent's pod runs, and is deleted with it, its waits refused", async () => {
    const pod = seedPod("r1", "s1", "afkresearch.t1") as { queue: unknown[]; heard: boolean };
    pod.heard = true;
    links.set("s1", { pull: true });
    expect(research.researchVerdict("r1")).toBe("Running");
    const waiting = new Promise((resolve, reject) => pod.queue.push({ request: { id: "q1", question: "?", resume: null }, sent: false, resolve, reject }));
    links.delete("s1");
    expect(research.researchVerdict("r1")).toBe("Delete");
    await expect(waiting).rejects.toThrow(/research pod ended/);
    expect(research.researchWithToken(hashToken("afkresearch.t1"))).toBeNull();
    expect(await research.nextResearchRequest("r1", 10)).toBe("over");
    expect(research.researchVerdict("nobody")).toBeNull();
  });

  it("is deleted once its parent's pod stops, though its 20-minute boot window has not run out (AFK-1384)", async () => {
    seedPod("r1", "s1", "afkresearch.t1");
    // As startPod sets it: a boot window far longer than the pod took to start.
    noteBooting("r1", Date.now() + 20 * 60_000);
    links.set("s1", { pull: true });
    expect(research.researchVerdict("r1")).toBe("Running");
    // Its first poll: it is up, so the boot window no longer holds it.
    expect(await research.nextResearchRequest("r1", 10)).toBeNull();
    expect(research.researchVerdict("r1")).toBe("Running");
    links.delete("s1");
    expect(research.researchVerdict("r1")).toBe("Delete");
  });
});

/*
 * AFK-7049: a research pod on a Kiro account runs kiro-cli (the scripted ACP
 * agent where Kiro is the stand-in, as in the suite), on the model as the
 * account names it, holding only the key's placeholder: the gateway puts the
 * key in on the account's two hosts.
 */
describe("a research pod's boot on a Kiro account (AFK-7049)", () => {
  const kiro = {
    id: "k",
    name: "K",
    provider: "kiro",
    tokenPath: "/nope",
    providerSettings: { region: "eu-central-1", creditPrice: 0.05 },
    modelMap: { "claude-sonnet-5-5": "claude-sonnet-5.5", "claude-haiku-5-5": "claude-haiku-5.5" },
  } as never;

  it("names kiro-cli as its engine, maps the model, and holds the key's placeholder alone", async () => {
    const { placeholderFor } = await import("../gateway/launch");
    const boot = await research.researchBoot({
      id: "r1",
      parentId: "s1",
      account: kiro,
      model: "sonnet",
      token: "afkresearch.t1",
      gateway: { token: "afkgw2.r1", route: { kind: "kiro", region: "eu-central-1", value: "Bearer ksk_real_key" } },
      toolchainPath: "/opt/toolchain/bin",
    });
    expect(boot.engine).toEqual({ kind: "kiro", command: "/opt/afk/bin/kiro-scripted", region: "eu-central-1", creditPrice: 0.05 });
    expect(boot.research).toMatchObject({ model: "claude-sonnet-5.5" });
    expect(boot.env.KIRO_API_KEY).toBe(placeholderFor("KIRO_API_KEY"));
    expect(JSON.stringify(boot)).not.toContain("ksk_real_key");
    // Its proxy and its engine's telemetry (AFK-7065) are its runner's forwarder's, with no userinfo and no OTLP
    // headers: its research token is in the boot's own field alone, for the forwarder (AFK-9773).
    expect(boot.env.HTTPS_PROXY).toBe("http://afk-pod-forwarder.invalid:3128");
    expect(boot.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://afk-pod-forwarder.invalid:4318");
    expect(boot.env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
    expect(boot.gateway).toEqual({ token: "afkgw2.r1" });
    expect(JSON.stringify({ ...boot, gateway: undefined })).not.toContain("afkgw2.r1");
    expect(boot.repos).toEqual([]);
  });

  it("leaves a Claude account's research pod on Claude Code, with afk's alias as it is", async () => {
    const api = { id: "a", name: "A", provider: "anthropic", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const boot = await research.researchBoot({
      id: "r2",
      parentId: "s2",
      account: api,
      model: "sonnet",
      token: "afkresearch.t2",
      gateway: { token: "afkgw2.r2", route: { kind: "model", value: "x" } as never },
      toolchainPath: "/opt/toolchain/bin",
    });
    expect(boot.engine).toBeUndefined();
    expect(boot.research).toMatchObject({ model: "sonnet" });
    // Its proxy, its model and its browser's proxy are its runner's forwarder's, with a placeholder for its key (AFK-9773).
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) expect(boot.env[k], k).toBe("http://afk-pod-forwarder.invalid:3128");
    expect(boot.env.ANTHROPIC_BASE_URL).toBe("http://afk-pod-forwarder.invalid:8080");
    expect(boot.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("afk-gateway-placeholder-CLAUDE_CODE_OAUTH_TOKEN");
    const playwright = (boot.files ?? []).find((f) => f.path === "/afk-secrets/playwright-mcp.json");
    expect(JSON.parse(playwright!.content).browser.launchOptions.proxy).toEqual({ server: "http://afk-pod-forwarder.invalid:3128" });
    expect(boot.gateway).toEqual({ token: "afkgw2.r2" });
    expect(JSON.stringify({ ...boot, gateway: undefined })).not.toContain("afkgw2.r2");
    // Its default toolchain's image env beneath afk's, and no devcontainer.json layers (AFK-5869).
    expect(boot.toolchainEnv).toEqual({ container: {}, remote: {} });
  });
});
