// AFK-10219: file_ask takes a click op, held in a column on the ask, and
// show_ask_working rewrites it whole; an ask without one reads as before.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClient } from "@/lib/store/bound/clients";
import { approvalPlatform } from "@/lib/click-op-approval.fixture";
import { approveClickOp, createProduct, getTodo, sendBackAsk, setProductRole } from "@/lib/store/bound/products";
import { isSentBack } from "@/lib/holds";
import { createSession } from "@/lib/store/bound/sessions";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createCredential } from "@/lib/store/bound/credentials";
import { productTools } from "@/lib/harness-mcp";
import type { HarnessTool, TextTool } from "../harness-tool";
import { CLICK_OPS_OFF_REFUSAL, clickOpsFacts, setClickOps } from "@/lib/click-ops-switch";
import { askQuestionsTool } from "./questions";
import type { AskQuestions } from "../question-types";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("../requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("../requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

const noAsk = (async () => { throw new Error("no card in this test"); }) as unknown as AskQuestions;
const CLICK_OPS_ON = { on: true, platforms: ["GitHub", "Vercel"], deviceCode: ["Azure", "GitHub", "AWS", "Google"] };

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}
const run = (tools: HarnessTool[], name: string, args: object) => tool(tools, name).run(args as never);
const json = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(String(await run(tools, name, args)));

let n = 0;
async function opsManager() {
  n += 1;
  const client = await createClient(`Click ops ${n}`);
  const product = await createProduct(`Clicked ${n} ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  await setProductRole(product.id, "ops_manager", true);
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
  await setDocAccepted(policy.id, true);
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  const tools = await productTools(product.id, ops.id);
  const work = await json(tools, "add_todo", { title: "Staging's journeys write their fixture repos as an App", body: "The journeys need it." });
  return { product, tools, work };
}

const WORKING = { wall: "not_invited", platform: "GitHub", why: "GitHub makes Apps only from its dashboard", tried: "https://docs.github.com/en/rest/apps/apps" };
const STEPS = [{ text: "Open **New GitHub App** on github.com, signed in as fixture-bot." }, { text: "Press **Create GitHub App**." }];
const CLICK_OP = {
  effect: "afk's fixture writer App exists on GitHub and is installed on the fixture organisation.",
  reach: "the fixture organisation's repositories",
  undo: "Uninstall and delete the App on GitHub",
  platform: "GitHub",
  account: "fixture-bot",
  hosts: ["github.com", "GitHub.githubassets.com", "github.com"],
  sign_in: "screen",
};

// file_ask takes a click op only while click ops are on (AFK-10228), so these file with the switch on.
beforeAll(async () => await setClickOps(true));
afterAll(async () => await setClickOps(false));

describe("file_ask with a click op (AFK-10219)", () => {
  it("holds the click op on the ask, its hosts lower-cased once each, for Production approvers unless it says otherwise", async () => {
    const { tools, work } = await opsManager();
    const filed = await json(tools, "file_ask", { title: "Make afk's fixture writer App", steps: STEPS, ...WORKING, for: [work.ref], click_op: CLICK_OP });
    const ask = (await getTodo(filed.ref))!;
    expect(ask).toMatchObject({ hold: "ask", askSteps: STEPS });
    expect(ask.clickOp).toEqual({
      effect: CLICK_OP.effect,
      reach: CLICK_OP.reach,
      undo: CLICK_OP.undo,
      platform: "GitHub",
      account: "fixture-bot",
      hosts: ["github.com", "github.githubassets.com"],
      signIn: { kind: "screen" },
      keeps: [],
      uses: [],
      approvers: "production",
      settings: null,
      approved: null,
      hash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    // The agent reads it back as it filed it, with no hash.
    expect(filed.clickOp).toMatchObject({ effect: CLICK_OP.effect, approved: null });
    expect(filed.clickOp).not.toHaveProperty("hash");
  });

  it("files an ask without one as before, with no click op", async () => {
    const { tools, work } = await opsManager();
    const filed = await json(tools, "file_ask", { title: "A Stripe key", steps: STEPS, ...WORKING, for: [work.ref] });
    expect((await getTodo(filed.ref))!.clickOp).toBeNull();
    expect(filed).not.toHaveProperty("clickOp");
  });

  it("takes a held setting's click op for Guardrail approvers", async () => {
    const { tools, work } = await opsManager();
    const filed = await json(tools, "file_ask", { title: "Apply the tenant root", steps: STEPS, ...WORKING, for: [work.ref], click_op: { ...CLICK_OP, approvers: "guardrail" } });
    expect((await getTodo(filed.ref))!.clickOp).toMatchObject({ signIn: { kind: "screen" }, approvers: "guardrail" });
  });

  it("refuses a device code with no provider, and a host with a scheme or a path", async () => {
    const { tools, work } = await opsManager();
    await expect(run(tools, "file_ask", { title: "A", steps: STEPS, ...WORKING, for: [work.ref], click_op: { ...CLICK_OP, sign_in: "device_code" } })).rejects.toThrow(/device_code_provider/);
    await expect(run(tools, "file_ask", { title: "B", steps: STEPS, ...WORKING, for: [work.ref], click_op: { ...CLICK_OP, hosts: ["https://github.com/login"] } })).rejects.toThrow();
  });

  it("refuses a click op signed in by none, which Approve doesn't take yet, and offers only the sign-ins it takes (AFK-11239)", async () => {
    const { tools, work } = await opsManager();
    await expect(run(tools, "file_ask", { title: "A", steps: STEPS, ...WORKING, for: [work.ref], click_op: { ...CLICK_OP, sign_in: "none" } })).rejects.toThrow("afk's Approve takes no click op signed in by none yet: sign_in is device_code or screen");
    const words = JSON.stringify(z.toJSONSchema(z.object(tool(tools, "file_ask").schema as z.ZodRawShape), { unrepresentable: "any" }));
    expect(words).toContain("device_code: a run signs itself in by device code; screen: the person signs in on afk's browser. Approve takes no other sign-in yet");
    expect(words).not.toMatch(/none: afk already holds a key/);
  });

  it("refuses a click op in afk's browser on a platform whose signed-in account afk doesn't read, and takes a device-code run there (AFK-11783)", async () => {
    const { tools, work } = await opsManager();
    for (const platform of ["AWS", "Azure", "Atlassian"]) {
      await expect(run(tools, "file_ask", { title: platform, steps: STEPS, ...WORKING, platform, for: [work.ref], click_op: { ...CLICK_OP, platform, hosts: ["portal.azure.com"] } })).rejects.toThrow(
        `afk's browser does click ops only on a platform whose signed-in account it reads (GitHub, Vercel), not on ${platform}: file this act as steps, or by device code where its command line does it`,
      );
    }
    const filed = await json(tools, "file_ask", { title: "Vercel", steps: STEPS, ...WORKING, platform: "Vercel", for: [work.ref], click_op: { ...CLICK_OP, platform: "vercel", hosts: ["vercel.com"] } });
    expect((await getTodo(filed.ref))!.clickOp).toMatchObject({ platform: "vercel", signIn: { kind: "screen" } });
  });

  it("refuses a device-code click op naming a host its provider doesn't have (AFK-10223, criterion 7)", async () => {
    const { tools, work } = await opsManager();
    const script = { repo: "fixture", commit: "0123456789abcdef0123456789abcdef01234567", path: "x.sh" };
    const device = { ...CLICK_OP, platform: "GitHub", sign_in: "device_code", device_code_provider: "GitHub", run: script };
    await expect(run(tools, "file_ask", { title: "A", steps: STEPS, ...WORKING, for: [work.ref], click_op: { ...device, hosts: ["github.com", "registry.example.test"] } })).rejects.toThrow("a device-code click op names only hosts its provider has: a run signed in to GitHub reaches GitHub's hosts alone (github.com, api.github.com), not registry.example.test");
  });

  it("takes an AWS run's Identity Center sign-in and service hosts, and refuses any other shape (AFK-10227, criteria 3 and 4)", async () => {
    const { tools, work } = await opsManager();
    const script = { repo: "fixture", commit: "0123456789abcdef0123456789abcdef01234567", path: "x.sh" };
    const aws = { start_url: "https://fixture-sso.awsapps.com/start/#/", region: "eu-west-2", account_id: "123456789012", role: "FixtureOperator" };
    const device = { ...CLICK_OP, platform: "AWS", account: "fixture-admin", sign_in: "device_code", device_code_provider: "AWS", run: script, hosts: ["iam.amazonaws.com", "s3.eu-west-2.amazonaws.com"], aws };
    const file = (title: string, click_op: object) => run(tools, "file_ask", { title, steps: STEPS, ...WORKING, for: [work.ref], click_op });
    // Every AWS field passes: only the script, on no repo of this product's, is refused.
    await expect(file("A", device)).rejects.toThrow("the click op's run: fixture is not one of this product's repos");
    await expect(file("B", { ...device, aws: undefined })).rejects.toThrow(/names its IAM Identity Center sign-in/);
    await expect(file("C", { ...device, aws: { ...aws, start_url: "https://fixture.evil.example/start" } })).rejects.toThrow(/is not an IAM Identity Center start URL/);
    await expect(file("D", { ...device, aws: { ...aws, start_url: "https://a.b.awsapps.com/start" } })).rejects.toThrow(/is not an IAM Identity Center start URL/);
    await expect(file("E", { ...device, aws: { ...aws, account_id: "1234" } })).rejects.toThrow(/is not an AWS account id/);
    await expect(file("F", { ...device, aws: { ...aws, region: "mars-1" } })).rejects.toThrow(/is not an AWS region/);
    // A bucket, an API Gateway id or an instance's name under amazonaws.com is a customer's host, never a run's.
    for (const host of ["fixture-bucket.s3.amazonaws.com", "abc123.execute-api.eu-west-2.amazonaws.com", "ec2-1-2-3-4.compute-1.amazonaws.com", "amazonaws.com.evil.example"]) {
      await expect(file(`G ${host}`, { ...device, hosts: [host] })).rejects.toThrow(`not ${host}`);
    }
    await expect(file("H", { ...CLICK_OP, platform: "Azure", sign_in: "device_code", device_code_provider: "Azure", run: script, aws })).rejects.toThrow("aws goes only with an AWS run, not Azure's");
    await expect(file("I", { ...CLICK_OP, aws })).rejects.toThrow("aws goes only with sign_in device_code");
  });

  it("refuses a click op using a credential no row reaching its todos holds, and takes one a row does (AFK-11002, criterion 3)", async () => {
    const { product, tools, work } = await opsManager();
    const other = await json(tools, "add_todo", { title: "Other work", body: "Something else." });
    const uses = { ...CLICK_OP, uses: ["FIXTURE_DEPLOY_TOKEN"] };
    const noRow = "The Credentials card holds no FIXTURE_DEPLOY_TOKEN that reaches this click op";
    await expect(run(tools, "file_ask", { title: "A", steps: STEPS, ...WORKING, for: [work.ref], click_op: uses })).rejects.toThrow(noRow);
    // A row naming only other todos is refused too; one naming the work the ask holds is taken.
    await createCredential({ productId: product.id }, "FIXTURE_DEPLOY_TOKEN", ["do"], "/c/fixture-deploy", [other.id]);
    await expect(run(tools, "file_ask", { title: "B", steps: STEPS, ...WORKING, for: [work.ref], click_op: uses })).rejects.toThrow(noRow);
    const filed = await json(tools, "file_ask", { title: "C", steps: STEPS, ...WORKING, for: [other.ref], click_op: uses });
    expect((await getTodo(filed.ref))!.clickOp!.uses).toEqual(["FIXTURE_DEPLOY_TOKEN"]);
    // show_ask_working reads the same rule, the ask and the open work it holds counting.
    // A second ask on GitHub is handed back once, as samePlatform, and files on the same call again.
    const second = { title: "D", steps: STEPS, ...WORKING, for: [work.ref], click_op: CLICK_OP };
    expect(await json(tools, "file_ask", second)).toHaveProperty("notFiledYet", "D");
    const plain = await json(tools, "file_ask", second);
    await expect(run(tools, "show_ask_working", { ask: plain.ref, ...WORKING, click_op: uses })).rejects.toThrow(noRow);
    expect((await getTodo(plain.ref))!.clickOp!.uses).toEqual([]);
    await createCredential({ productId: product.id }, "FIXTURE_APP_KEY", ["do"], "/c/fixture-app", [work.id]);
    await json(tools, "show_ask_working", { ask: plain.ref, ...WORKING, click_op: { ...CLICK_OP, uses: ["FIXTURE_APP_KEY"] } });
    expect((await getTodo(plain.ref))!.clickOp!.uses).toEqual(["FIXTURE_APP_KEY"]);
  });

  it("show_ask_working rewrites it whole, so an approval given to what it was goes with it, and its hash moves", async () => {
    const { tools, work } = await opsManager();
    const filed = await json(tools, "file_ask", { title: "Make afk's fixture writer App", steps: STEPS, ...WORKING, for: [work.ref], click_op: CLICK_OP });
    const before = (await getTodo(filed.ref))!;
    await approveClickOp(before.id, before.clickOp!.hash, { at: new Date().toISOString(), by: { id: "p-1", name: "Lee Hart" }, ...(await approvalPlatform(before)) });
    expect((await getTodo(filed.ref))!.clickOp!.approved).toMatchObject({ by: { name: "Lee Hart" } });
    await json(tools, "show_ask_working", { ask: filed.ref, ...WORKING, click_op: { ...CLICK_OP, reach: "every repository of the fixture organisation" } });
    const after = (await getTodo(filed.ref))!;
    expect(after.clickOp).toMatchObject({ reach: "every repository of the fixture organisation", approved: null });
    expect(after.clickOp!.hash).not.toBe(before.clickOp!.hash);
  });

  it("refuses raising a sent-back click op with the same click op, and takes a changed one", async () => {
    const { tools, work } = await opsManager();
    const filed = await json(tools, "file_ask", { title: "Make afk's fixture writer App", steps: STEPS, ...WORKING, for: [work.ref], click_op: CLICK_OP });
    const ask = (await getTodo(filed.ref))!;
    await sendBackAsk(null, ask.id, "fixture-bot is no longer an owner of the fixture organisation", "**Sent back** by the user");
    expect(isSentBack((await getTodo(ask.id))!)).toBe(true);
    // The same click op, its hosts in another case and order of repeats, states nothing new.
    await expect(run(tools, "show_ask_working", { ask: filed.ref, ...WORKING, click_op: { ...CLICK_OP } })).rejects.toThrow(/never unchanged/);
    expect(isSentBack((await getTodo(ask.id))!)).toBe(true);
    await json(tools, "show_ask_working", { ask: filed.ref, ...WORKING, click_op: { ...CLICK_OP, account: "fixture-owner" } });
    const raised = (await getTodo(ask.id))!;
    expect(isSentBack(raised)).toBe(false);
    expect(raised.clickOp).toMatchObject({ account: "fixture-owner" });
  });
});

describe("file_ask with a write on afk's own Settings (AFK-10224)", () => {
  async function withKey() {
    const made = await opsManager();
    const { createCredential } = await import("@/lib/store/bound/credentials");
    const envVar = `FIXTURE_KEY_${n}`;
    await createCredential({ productId: made.product.id }, envVar, ["ops_manager"], `/nonexistent/${n}`);
    return { ...made, envVar };
  }
  const AFK_WORKING = { wall: "not_invited", platform: "afk", why: "Only a person widens a key's reach", tried: "https://app.localhost/api" };

  it("holds the write, with afk's own words for the effect, Changes, Undo and the one step, and no steps of the filer's", async () => {
    const { tools, work, envVar, product } = await withKey();
    const filed = await json(tools, "file_ask", { title: `Let ${envVar} reach ${work.ref}`, ...AFK_WORKING, for: [work.ref], settings: { write: "key_reach", key: envVar, todos: [work.ref] } });
    const ask = (await getTodo(filed.ref))!;
    expect(ask.askSteps).toEqual([{ text: "Press Approve on this click op: your browser makes the change on afk's Settings." }]);
    expect(ask.clickOp).toMatchObject({
      platform: "afk Settings",
      hosts: [],
      signIn: { kind: "none" },
      effect: `The Do on ${work.ref} can use ${envVar} from afk's Credentials. The ops manager can no longer use it.`,
      reach: `afk's Settings › Credentials › ${envVar}`,
      undo: `Set the key's reach back to the ops manager`,
      settings: { write: "key_reach", productId: product.id, envVar, todos: [work.ref] },
      approved: null,
    });
  });

  it("refuses it beside steps, a click_op or a check, and a write off the list", async () => {
    const { tools, work, envVar } = await withKey();
    const settings = { write: "key_removal", key: envVar };
    await expect(run(tools, "file_ask", { title: "Remove it", steps: STEPS, ...AFK_WORKING, for: [work.ref], settings })).rejects.toThrow("takes no steps");
    await expect(run(tools, "file_ask", { title: "Remove it", ...AFK_WORKING, for: [work.ref], settings, click_op: CLICK_OP })).rejects.toThrow("never both");
    await expect(run(tools, "file_ask", { title: "Remove it", ...AFK_WORKING, for: [work.ref], settings, at_assembly: "read it" })).rejects.toThrow("takes no check");
    await expect(run(tools, "file_ask", { title: "Throw it", ...AFK_WORKING, for: [work.ref], settings: { write: "kill_switch" } })).rejects.toThrow();
    await expect(run(tools, "file_ask", { title: "No steps", ...WORKING, for: [work.ref] })).rejects.toThrow("needs steps");
  });
});

describe("a click op while Click ops are off (AFK-10228)", () => {
  it("is refused by file_ask and show_ask_working, saying to file steps, while an ask as steps still files", async () => {
    const { tools, work } = await opsManager();
    const filed = await json(tools, "file_ask", { title: "Make afk's fixture writer App", steps: STEPS, ...WORKING, for: [work.ref], click_op: CLICK_OP });
    await setClickOps(false);
    try {
      // The tools were served while the switch was on, as a session spawned before it went off keeps them.
      await expect(run(tools, "file_ask", { title: "Another App", steps: STEPS, ...WORKING, for: [work.ref], click_op: CLICK_OP })).rejects.toThrow(CLICK_OPS_OFF_REFUSAL);
      await expect(run(tools, "file_ask", { title: "Remove it", ...WORKING, for: [work.ref], settings: { write: "key_reach", key: "X", todos: [work.ref] } })).rejects.toThrow(CLICK_OPS_OFF_REFUSAL);
      await expect(run(tools, "show_ask_working", { ask: filed.ref, ...WORKING, click_op: { ...CLICK_OP, account: "fixture-owner" } })).rejects.toThrow(CLICK_OPS_OFF_REFUSAL);
      expect(CLICK_OPS_OFF_REFUSAL).toMatch(/file the ask as steps the person follows, without click_op or settings/);
      // The work already needs the click op filed above, so the first call hands that back rather than filing: no refusal.
      await expect(run(tools, "file_ask", { title: "A Stripe key", steps: STEPS, ...WORKING, for: [work.ref] })).resolves.toMatch(/\S/);
    } finally {
      await setClickOps(true);
    }
  });

  it("is offered by file_ask's words only to a seat whose spawn read the switch on", async () => {
    const on = (await opsManager()).tools;
    expect(await clickOpsFacts()).toEqual(CLICK_OPS_ON);
    await setClickOps(false);
    try {
      const off = (await opsManager()).tools;
      expect(tool(on, "file_ask").description).toMatch(/\(4\) A click op in afk's browser, on a platform afk's list holds \(GitHub and Vercel\)/);
      expect(tool(off, "file_ask").description).not.toMatch(/click op in afk's browser/);
      expect(tool(off, "file_ask").description).toMatch(/\(4\) An ask, and only where one of the four walls stands\./);
      expect(askQuestionsTool(noAsk, CLICK_OPS_ON).description).toMatch(/their approval and sign-in on a click op/);
      expect(askQuestionsTool(noAsk).description).toMatch(/never a sign-in for you: no session acts in a person's signed-in browser/);
      expect(askQuestionsTool(noAsk, { on: true, platforms: [] }).description).toBe(askQuestionsTool(noAsk).description);
    } finally {
      await setClickOps(true);
    }
  });
});
