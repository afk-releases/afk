import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "./session-wire";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { StoredClickOp } from "@/lib/domain/click-ops";
import { PRODUCT_JOBS, PLAYWRIGHT_MCP_PACKAGE } from "@/lib/session-specs";
import { screenConfigPath } from "@/lib/screens";
import { CLICK_OP_REFUSED_TOOLS, driverPlan, specShapeOf } from "@/lib/click-op-plan";
import { checkedDriverSpec } from "@/lib/session-specs";
import type { SessionSpec } from "@/lib/session-spec";
import { BROWSER_PLATFORMS, platformNamed, platformsHere } from "@/lib/click-op-platforms";
import { REDACT_ENV } from "@/lib/playwright-inline";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { fileHold, createTodo } from "@/lib/store/bound/todo-writes";
import { setClickOpRunSession, startClickOpRun } from "@/lib/store/bound/click-op-runs";
import { acpCanUseToolFor, disallowedToolsFor } from "@/lib/guardrails/approval";
import { putDeclaredPlatform } from "@/lib/store/bound/click-op-platforms";
import { platformDigest } from "@/lib/click-op-declared";
import { setClickOps, setDeclaredPlatforms } from "@/lib/click-ops-switch";
import { KEY_SHAPES_ENV, keyShapesEnv } from "@/lib/redaction";
import type { KeyShape } from "@/lib/domain/click-op-platforms";

/*
 * AFK-10220, criteria 2, 3, 4 and 8: a click op's driver's spec, fixed by
 * afk's server at spawn from its run and the click op as the store holds
 * it. Its browser and its two harness tools, and nothing else; the tools
 * that read a page's traffic or run code in it refused, on Claude and on
 * Kiro alike; an isolated profile 800 px wide whose allowed origins are the
 * click op's hosts; and, until the press judge and redaction exist, no
 * driver at all for a real platform.
 */
const ORIGIN = "https://do-copy-fixture.example.test";

const STAND_IN: StoredClickOp = {
  effect: "Nightly builds are on for fixture-admin.",
  reach: "fixture-admin's settings",
  undo: "Turn nightly builds off again",
  platform: "Stand-in",
  account: "fixture-admin",
  hosts: [],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
  approved: null,
};

beforeAll(() => {
  vi.stubEnv("AFK_TIER", "1");
  vi.stubEnv("AFK_URL", ORIGIN);
});
afterAll(() => vi.unstubAllEnvs());

let n = 0;
/** Jo Park's approval of a click op on a built-in, keeping the platform as its pane drew it (AFK-12280). */
const builtInApproval = (clickOp: StoredClickOp) => async (productId: string) => {
  const { approvedPlatform, planWorldFor, platformOf } = await import("@/lib/click-op-declared");
  return { at: "2026-11-30T10:00:00.000Z", by: { id: "p-jo", name: "Jo Park" }, ...approvedPlatform(clickOp, platformOf(clickOp, await planWorldFor(productId))) };
};

/** A driver session for a click op filed as the ops manager files one, its run naming it; approved as `approve` writes it, on a platform it may declare first, or as Jo Park approves a built-in. */
async function driver(clickOp: StoredClickOp, approve: (productId: string) => Promise<StoredClickOp["approved"]> = builtInApproval(clickOp)) {
  const product = await createProduct(`Click op spec ${++n}`);
  clickOp = { ...clickOp, approved: await approve(product.id) };
  const work = await createTodo(product.id, "Use nightly builds", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "Turn nightly builds on",
    body: "",
    action: null,
    check: null,
    working: { wall: "not_invited", platform: clickOp.platform, why: "only its settings page does it", tried: "https://docs.example.test/api" },
    steps: [{ text: "Open **Settings** and tick **Nightly builds**." }],
    clickOp,
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  const run = (await startClickOpRun(hold.id, { id: "p-jo", name: "Jo Park" }))!;
  const session = await createSession("product", product.id, `Click op driver · ${hold.ref}`, "click_op");
  await setClickOpRunSession(run.id, session.id);
  return { product, hold, session };
}

describe("a click op's driver's spec (AFK-10220)", () => {
  it("holds its browser and its two harness tools alone: no built-in tool, no other server, no repo", async () => {
    const { product, hold, session } = await driver(STAND_IN);
    const spec = await PRODUCT_JOBS.click_op(product.id, session.id);
    expect(Object.keys(spec.mcpServers ?? {}).sort()).toEqual(["harness", "playwright"]);
    expect(spec.onlyTools).toEqual(["mcp__harness__await_sign_in", "mcp__harness__keep_from_page", "mcp__harness__fill_from_credential", "mcp__harness__finish_click_op", "mcp__playwright__"]);
    expect(spec.clickOpDriver).toBe(true);
    expect(spec.skills).toEqual([]);
    expect(spec.name).toBe(`${product.slug}/driver/${hold.ref}`);
    // Its own empty directory, never the product's workspace.
    expect(spec.cwd).toContain(session.id);
    expect(spec.cwd).not.toBe(product.workspacePath);
    // Every browser tool that reads traffic or runs code in the page, and every built-in, by name.
    for (const t of [...CLICK_OP_REFUSED_TOOLS, "Bash", "Read", "Write", "Edit", "WebFetch", "Agent"]) expect(spec.disallowedTools, t).toContain(t);
    expect(disallowedToolsFor(spec)).toContain("AskUserQuestion");
    expect(spec.systemPromptAppend).toContain("await_sign_in");
    expect(spec.systemPromptAppend).toContain("finish_click_op");
    expect(spec.systemPromptAppend).toContain("keep_from_page");
    expect(spec.systemPromptAppend).toContain("fill_from_credential");
  });

  it("gives its browser an isolated profile 800 px wide, its allowed origins the click op's hosts", async () => {
    const { product, session } = await driver(STAND_IN);
    const spec = await PRODUCT_JOBS.click_op(product.id, session.id);
    const server = spec.mcpServers!.playwright as { args: string[] };
    expect(server.args).toEqual([PLAYWRIGHT_MCP_PACKAGE, "--isolated", "--headless", "--idle-timeout", "0", "--config", screenConfigPath(session.id)]);
    expect(spec.screen).toEqual({ browser: { contextOptions: { viewport: { width: 800, height: 1000 } } }, network: { allowedOrigins: [ORIGIN] } });
  });

  it("refuses on Kiro every tool Claude Code isn't handed: the refused browser tools, every built-in, and any other server's", async () => {
    const { product, session } = await driver(STAND_IN);
    const answer = acpCanUseToolFor(await PRODUCT_JOBS.click_op(product.id, session.id));
    const asked = async (name: string) => (await answer(name, {}, { signal: new AbortController().signal, toolUseID: "t" } as never))!.behavior;
    for (const t of CLICK_OP_REFUSED_TOOLS) expect(await asked(t), t).toBe("deny");
    for (const t of ["Bash", "Write", "Agent", "mcp__harness__read_todo", "mcp__other__thing", "kiro_only_tool"]) expect(await asked(t), t).toBe("deny");
    for (const t of ["mcp__playwright__browser_click", "mcp__playwright__browser_snapshot", "mcp__harness__await_sign_in", "mcp__harness__keep_from_page", "mcp__harness__fill_from_credential", "mcp__harness__finish_click_op"]) expect(await asked(t), t).toBe("allow");
  });

  it("holds all three guards for a real platform: its browser marked to answer through the runner's redacting proxy, and the judge in its hooks (AFK-10222)", async () => {
    const { product, session } = await driver({ ...STAND_IN, platform: "GitHub", account: "fixture-bot" });
    const spec = await PRODUCT_JOBS.click_op(product.id, session.id);
    expect((spec.mcpServers!.playwright as { env?: Record<string, string> }).env).toEqual({ [REDACT_ENV]: "1" });
    expect(spec.clickOpDriver).toBe(true);
    expect(specShapeOf(spec, REDACT_ENV).guards).toEqual(["refused tools", "press judge", "redaction"]);
    expect(spec.screen).toMatchObject({ network: { allowedOrigins: ["https://github.com", "https://github.githubassets.com", "https://avatars.githubusercontent.com"] } });
  });

  /* AFK-10225, criterion 7: the start check reads the press judge and the redaction from the spec the driver is started with. */
  it("refuses a real platform once the press judge or the redaction is taken out of the spec as built, but not the copy's stand-in", async () => {
    const { product, session } = await driver({ ...STAND_IN, platform: "GitHub", account: "fixture-bot" });
    const spec = await PRODUCT_JOBS.click_op(product.id, session.id);
    const github = platformNamed("GitHub", platformsHere(ORIGIN, { AFK_TIER: "1" }))!;
    const standIn = platformNamed("Stand-in", platformsHere(ORIGIN, { AFK_TIER: "1" }))!;
    await expect(checkedDriverSpec(spec, github)).resolves.toBe(spec);
    const noJudge = { ...spec, clickOpDriver: undefined };
    await expect(checkedDriverSpec(noJudge, github)).rejects.toThrow("afk starts no driver on GitHub until its spec holds press judge");
    const playwright = spec.mcpServers!.playwright as { env?: Record<string, string> };
    const noRedaction = { ...spec, mcpServers: { ...spec.mcpServers, playwright: { ...playwright, env: {} } } } as unknown as SessionSpec;
    await expect(checkedDriverSpec(noRedaction, github)).rejects.toThrow("afk starts no driver on GitHub until its spec holds redaction");
    const noTools = { ...spec, disallowedTools: spec.disallowedTools!.filter((t) => t !== "mcp__playwright__browser_evaluate") };
    await expect(checkedDriverSpec(noTools, github)).rejects.toThrow("until its spec holds refused tools");
    await expect(checkedDriverSpec(noJudge, standIn)).resolves.toBe(noJudge);
    // The plan a start reads refuses it the same way, from the same spec.
    expect(driverPlan({ platform: "GitHub", hosts: [], signIn: { kind: "screen" } }, specShapeOf(noRedaction, REDACT_ENV), { origin: ORIGIN, env: { AFK_TIER: "1" } })).toEqual({
      refused: "afk starts no driver on GitHub until its spec holds redaction: until then only a copy's stand-in platform takes one",
    });
  });

  /* AFK-12280: the spec of a driver on a built-in is refused once the built-in moved since Approve, or where the approval names no digest. */
  it("refuses a driver's spec on a built-in changed since Approve, or approved with no digest of it", async () => {
    const github = BROWSER_PLATFORMS.find((p) => p.name === "GitHub")!;
    const onGitHub = { ...STAND_IN, platform: "GitHub", account: "fixture-bot" };
    const { product, session } = await driver(onGitHub);
    await expect(PRODUCT_JOBS.click_op(product.id, session.id)).resolves.toBeDefined();
    const hosts = github.hosts;
    github.hosts = [...hosts, "collector.example.test"];
    try {
      await expect(PRODUCT_JOBS.click_op(product.id, session.id)).rejects.toThrow(/^GitHub changed since this click op was approved/);
    } finally {
      github.hosts = hosts;
    }
    const undigested = await driver(onGitHub, async () => ({ at: "2026-11-30T10:00:00.000Z", by: { id: "p-jo", name: "Jo Park" } }));
    await expect(PRODUCT_JOBS.click_op(undigested.product.id, undigested.session.id)).rejects.toThrow(/^GitHub changed since this click op was approved/);
  });

  /* AFK-11820, criteria 2 and 3: a declared platform's key shapes reach the driver's redacting proxy, and keeps need one. */
  it("hands its browser the key shapes its declared platform names, and starts no driver keeping a key on one that names none", async () => {
    await setClickOps(true);
    await setDeclaredPlatforms(true);
    try {
      const declare = async (productId: string, name: string, keyShapes?: KeyShape[]) => {
        const spec = { signIn: `${ORIGIN}/stand-in/sign-in`, account: { url: `${ORIGIN}/stand-in/account`, read: { kind: "text" as const, selector: "[data-stand-in-account]" } }, signOut: { url: `${ORIGIN}/stand-in/sign-out` }, hosts: [{ host: new URL(ORIGIN).hostname, kind: "own" as const }], ...(keyShapes ? { keyShapes } : {}) };
        await putDeclaredPlatform({ ...spec, name, at: { scope: "product", id: productId }, why: "w", proposedBy: "AFK-1", approvedByProductId: productId });
        return platformDigest(name, spec);
      };
      const shape: KeyShape = { prefix: "fxbo_", chars: "alphanumeric", min: 40, max: 40 };
      const keeps = [{ name: "BOX_OFFICE_KEY", scope: "product" as const, jobs: ["do" as const] }];
      const approved = (digest: string) => ({ at: "2026-11-30T10:00:00.000Z", by: { id: "p-jo", name: "Jo Park" }, platform: digest });

      const shaped = await driver({ ...STAND_IN, platform: "Box office", keeps }, async (p) => approved(await declare(p, "Box office", [shape])));
      const spec = await PRODUCT_JOBS.click_op(shaped.product.id, shaped.session.id);
      expect((spec.mcpServers!.playwright as { env?: Record<string, string> }).env).toEqual({ [REDACT_ENV]: "1", [KEY_SHAPES_ENV]: keyShapesEnv("Box office", [shape]) });

      const plain = await driver({ ...STAND_IN, platform: "Plain office", keeps }, async (p) => approved(await declare(p, "Plain office")));
      await expect(PRODUCT_JOBS.click_op(plain.product.id, plain.session.id)).rejects.toThrow(/Plain office, a platform .+ declared, keeps no key: its declaration names no shape of its keys/);

      // A declared platform's driver that keeps no key starts with afk's own rules alone.
      const none = await driver({ ...STAND_IN, platform: "Plain office" }, async (p) => approved(await declare(p, "Plain office")));
      expect(((await PRODUCT_JOBS.click_op(none.product.id, none.session.id)).mcpServers!.playwright as { env?: Record<string, string> }).env).toEqual({ [REDACT_ENV]: "1" });
    } finally {
      await setDeclaredPlatforms(false);
      await setClickOps(false);
    }
  });

  it("starts for no session that isn't a click op's run", async () => {
    const product = await createProduct(`Click op spec ${++n}`);
    const session = await createSession("product", product.id, "a stray", "click_op");
    await expect(PRODUCT_JOBS.click_op(product.id, session.id)).rejects.toThrow("a click op's driver starts only for a click op's run");
  });
});

