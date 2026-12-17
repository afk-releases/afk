// Install now on a hub (AFK-638, AFK-1041), as the version panel and
// Releases' afk gate (AFK-1659) both press it: the same request, held by All
// clients' Production approvers. A person who isn't one is refused with 403
// and nothing installs; an approver's press installs exactly the prepared
// delivery.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/domain/jobs";

const state = vi.hoisted(() => ({
  actor: null as Actor | null,
  /** The hub's prepared delivery's unmet lines, as Releases keeps them for the press (AFK-4353, AFK-4610). */
  waits: [] as string[],
  /** Where the prepared release has got to on staging (AFK-6850). */
  staging: null as import("@/lib/domain/releases").PreparedStaging | null,
}));
const installed: string[] = [];

vi.mock("@/lib/release-train", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/release-train")>();
  return {
    ...real,
    releaseTarget: () => ({ product: "afk", target: "hub" }),
    preparedRelease: async () => ({ sha: "0123456789ab", deployCommit: "d1", deliveryId: "del-1", state: "evaluated" }),
    pressUnderWay: () => false,
    installRelease: async (id: string) => {
      installed.push(id);
    },
  };
});
vi.mock("@/lib/releases-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/releases-read")>();
  return { ...real, keptStepWaits: async () =>
      state.waits.map((label) =>
        label.startsWith("journeys")
          ? { key: "journeys-replayed", label, met: false, overridable: true }
          : label.startsWith("hasn't passed")
            ? { key: "step", label, met: false, overridable: false }
            : { key: "range", label, met: false },
      ),
  };
});
vi.mock("@/lib/proposed-deliveries-prepare", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/proposed-deliveries-prepare")>();
  return { ...real, preparedStaging: async () => state.staging };
});
vi.mock("@/lib/actor", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/actor")>();
  return { ...real, actorFrom: async () => state.actor };
});

const { createProduct, listProducts } = await import("@/lib/store/bound/products");
const { addGroupMapping } = await import("@/lib/store/bound/roles");
// The release target's product, whose chain step Releases keeps.
if (!(await listProducts("active")).some((p) => p.slug === "afk")) await createProduct("afk");
const { signInOnHub } = await import("@/lib/hub-sign-in");
const { POST } = await import("./route");

const press = () => POST(new Request("http://hub.test/api/release", { method: "POST", body: JSON.stringify({ install: "del-1" }) }));

afterEach(() => {
  vi.unstubAllEnvs();
  installed.length = 0;
  state.waits = [];
  state.staging = null;
});

describe("Install now on a hub", () => {
  it("refuses a person who isn't a Production approver at All clients, and installs on an approver's press", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
    const tag = Math.random().toString(36).slice(2);
    await addGroupMapping({ value: `prd-${tag}`, scope: { kind: "all" }, role: "production", by: null });
    await addGroupMapping({ value: `members-${tag}`, scope: { kind: "all" }, role: "member", by: null });
    const sign = (subject: string, name: string, groups: string[]) =>
      signInOnHub({ issuer: iss, subject, name, email: null, groups, signedInAt: new Date().toISOString() });
    const sam = await sign("sam", "Sam Okafor", [`prd-${tag}`, `members-${tag}`]);
    const tom = await sign("tom", "Tom Reed", [`members-${tag}`]);

    state.actor = tom;
    const refused = await press();
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/Only Production approvers/);
    expect(installed).toEqual([]);

    state.actor = sam;
    expect((await press()).status).toBe(202);
    expect(installed).toEqual(["del-1"]);
  });
});

describe("Install now on a hub waits on the hub's gates before it votes (AFK-4353)", () => {
  it("records no approval against an unmet gate, naming it, and installs on a press once it passes", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
    const tag = Math.random().toString(36).slice(2);
    await addGroupMapping({ value: `prd-${tag}`, scope: { kind: "all" }, role: "production", by: null });
    const lee = await signInOnHub({ issuer: iss, subject: "lee", name: "Lee Hart", email: null, groups: [`prd-${tag}`], signedInAt: new Date().toISOString() });
    const { gateState } = await import("@/lib/approvals");
    // The file's first test approved the same release, so only Lee's approval is read.
    const approvals = async () => (await gateState("release:0123456789ab", "production", { kind: "all" })).approvals.map((a) => a.name).filter((n) => n === "Lee Hart");

    state.actor = lee;
    state.waits = ["range review: a release Verify is reading 6 commits since 531569f, since 07:16 UTC", "journeys replayed: 1 journey replaying against 0123456"];
    const refused = await press();
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { error: string; unmet: string[]; waitGates: { key: string; overridable?: boolean }[]; overrideOn: unknown };
    expect(body.unmet).toEqual(state.waits);
    expect(body.error).toBe(`Install now waits on the hub's gates for afk 0123456: ${state.waits.join("; ")}. A Production approver may override a gate on its line, with a reason.`);
    // Each line as a gate, overridden on the prepared delivery where it may be (AFK-6183).
    expect(body.waitGates.map((g) => [g.key, !!g.overridable])).toEqual([
      ["range", false],
      ["journeys-replayed", true],
    ]);
    expect(body.overrideOn).toEqual({ productId: expect.any(String), deliveryId: "del-1" });
    expect(await approvals()).toEqual([]);
    expect(installed).toEqual([]);

    state.waits = [];
    expect((await press()).status).toBe(202);
    expect(installed).toEqual(["del-1"]);
    expect(await approvals()).toEqual(["Lee Hart"]);

    // A press by an approver already counted confirms again, so an approval never strands the release.
    expect((await press()).status).toBe(202);
    expect(installed).toEqual(["del-1", "del-1"]);
    state.actor = null;
  });

  it("says what meets the step where it is unmet, which no override lifts, and keeps the override sentence for the lines it can lift (AFK-6850)", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
    const tag = Math.random().toString(36).slice(2);
    await addGroupMapping({ value: `prd-${tag}`, scope: { kind: "all" }, role: "production", by: null });
    state.actor = await signInOnHub({ issuer: iss, subject: "kai", name: "Kai Moss", email: null, groups: [`prd-${tag}`], signedInAt: new Date().toISOString() });
    const step = "hasn't passed stg-hub: hub delivers hub only what reached stg-hub first";
    state.waits = [step];
    state.staging = { target: "stg-hub", commit: "d24c01f00000", at: "woken" };
    type Refusal = { error: string; unmet: string[]; waitGates: { key: string; overridable?: boolean }[]; overrideOn: unknown; staging: unknown };
    let body = (await (await press()).json()) as Refusal;
    expect(body.error).toBe(
      "Install now waits on staging for afk 0123456: Staging takes this release first: the ops manager delivers stg-hub at d24c01f, and Install now comes back once stg-hub has it. The ops manager has been woken to deliver it. No override lifts that step.",
    );
    expect(body.error).not.toMatch(/may override/);
    // The 409's fields stay as they were, with where staging has got to beside them.
    expect(body.unmet).toEqual([step]);
    expect(body.waitGates.map((g) => [g.key, !!g.overridable])).toEqual([["step", false]]);
    expect(body.overrideOn).toEqual({ productId: expect.any(String), deliveryId: "del-1" });
    expect(body.staging).toEqual(state.staging);

    // An overridable line beside it: the override sentence covers that line alone.
    const replay = "journeys replayed: 1 journey replaying against 0123456";
    state.waits = [step, replay];
    body = (await (await press()).json()) as Refusal;
    expect(body.error).toMatch(/No override lifts that step\. It also waits on journeys replayed: 1 journey replaying against 0123456\. A Production approver may override that gate on its line, with a reason\.$/);
    expect(installed).toEqual([]);
    state.actor = null;
  });
});

describe("/api/release off a hub (AFK-2282)", () => {
  it("answers no release, and refuses Install now in plain words, installing nothing", async () => {
    const { GET } = await import("./route");
    expect(await (await GET()).json()).toEqual({ release: null, gate: null, evidence: null });
    state.actor = { id: "p1", name: "Laurence" };
    const refused = await POST(new Request("http://dev.test/api/release", { method: "POST", body: JSON.stringify({ install: "del-1" }) }));
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("only a hub installs afk: this server installs nothing");
    expect(installed).toEqual([]);
    state.actor = null;
  });
});
