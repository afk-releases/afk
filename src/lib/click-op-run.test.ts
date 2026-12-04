import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { StoredClickOp } from "@/lib/domain/click-ops";
import { START_STOP_MS, startDriver, startStopMs, stopDriver } from "@/lib/click-op-driver";
import { CODE_SEND_MS, codeSendMs, realWorld, runRoomMs, runRoute, runSettled, sendRunCode, type RunWorld } from "@/lib/click-op-run";
import { onRoute, type RouteNeed } from "@/lib/cells/gateway-applied";
import { OLD_RUN_UNSTOPPED, refusalRetries, runWaitEndWhy, runWaitWhy } from "@/lib/click-op-words";
import { endUnwatched, RESTARTED_WAITING_WHY, RESTARTED_WHY, takeOverDeviceRuns } from "@/lib/click-op-run-ends";
import type { ClickOpRunArgs, ClickOpRunResult } from "@/lib/cells/types";
import { setClickOps } from "@/lib/click-ops-switch";
import { requestNote, withRequestNote } from "@/lib/request-note";
import { approvalPlatform } from "@/lib/click-op-approval.fixture";
import { approveClickOp, createProduct, getTodo } from "@/lib/store/bound/products";
import { fileHold, createTodo } from "@/lib/store/bound/todo-writes";
import { getClickOpRun, listLiveClickOpRuns, startClickOpRun, updateClickOpRun } from "@/lib/store/bound/click-op-runs";

/*
 * AFK-10223: a click op's run that signs itself in by device code, from
 * Approve's start to its end, against a stand-in cell that prints what a
 * platform's command line and afk's entrypoint would. Criteria 2, 3, 5, 6 and 9.
 */
const ORIGIN = "https://do-copy-fixture.example.test";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const AZURE: StoredClickOp = {
  effect: "afk-bootstrap can no longer assign Cost Management Reader.",
  reach: "The tenant root management group",
  undo: "Apply the tenant root again with the assignment put back",
  platform: "Azure",
  account: "ops@fixture.example.test",
  hosts: [],
  signIn: { kind: "device_code", provider: "Azure" },
  keeps: [],
  uses: [],
  run: { repo: "infra", commit: COMMIT, path: "scripts/drop-reader.sh" },
  approvers: "production",
  approved: null,
};

const CODE = "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code F4TQ8MWZK to authenticate.";
/** A secret a run's script prints: nothing of afk's keeps it. */
const SECRET = "the run token a script printed";

/** The cell, scripted: what the run prints as it goes, and how it ends. */
function world(said: { progress?: string[]; end: ClickOpRunResult }, opts: { checkPasses?: boolean; script?: { text: string } | { refused: string }; terraform?: { text: string; pinned: string[] } | { refused: string } } = {}) {
  const asked = { args: [] as ClickOpRunArgs[], stopped: [] as string[], closed: [] as string[], routes: [] as { route: RouteNeed; beforeAsk: boolean }[], codes: [] as { runId: string; code: string }[] };
  const w: RunWorld = {
    cellOf: async () => ({ id: "cell-1", name: "fixture-cell", readsCodeBack: true }),
    routed: async (_cell, _name, _since, route) => void asked.routes.push({ route, beforeAsk: asked.args.length === 0 }),
    token: (o) => `afkgw1.${o.runId}.c.p.click_op.1.2.sig`,
    ask: async (_cell, args, _ms, onOutput) => {
      asked.args.push(args);
      for (const p of said.progress ?? []) {
        onOutput(p);
        await new Promise((r) => setTimeout(r, 20));
      }
      return said.end;
    },
    stop: async (_cell, _client, runId) => void asked.stopped.push(runId),
    code: async (_cell, { runId, code }) => (asked.codes.push({ runId, code }), true),
    script: async () => opts.script ?? { text: "#!/bin/sh\necho done\n" },
    terraform: async () => opts.terraform ?? { refused: "no root" },
    image: (provider) => (provider.image === "node" ? null : "afk/shell:abc123"),
    redact: async (text) => text.replaceAll(SECRET, "<redacted:test>"),
    closeDone: async (todo) => {
      asked.closed.push(todo.ref);
      return opts.checkPasses === false ? { closed: false, message: "not there yet" } : { closed: true };
    },
    now: () => new Date("2026-11-26T09:02:00.000Z"),
  };
  return { w, asked };
}

beforeAll(async () => {
  vi.stubEnv("AFK_TIER", "1");
  vi.stubEnv("AFK_URL", ORIGIN);
  await setClickOps(true);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await setClickOps(false);
});

let n = 0;
async function clickOp(over: Partial<StoredClickOp> = {}) {
  const product = await createProduct(`Click op run ${++n}`);
  const work = await createTodo(product.id, "Narrow afk-bootstrap", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "Apply Azure's tenant root",
    body: "",
    action: null,
    check: null,
    working: { wall: "not_invited", platform: "Azure", why: "only the person's sign-in reaches the tenant root", tried: "https://learn.microsoft.com/en-us/rest/api/" },
    steps: [{ text: "Run the tenant root's apply." }],
    clickOp: { ...AZURE, ...over },
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  await approveClickOp(hold.id, hold.clickOp!.hash, { at: "2026-11-26T09:00:00.000Z", by: { id: "p-jo", name: "Jo Park" }, ...(await approvalPlatform(hold)) });
  return (await getTodo(hold.id))!;
}

const jo = { id: "p-jo", name: "Jo Park" };

/** A run started and read to its end. */
async function ran(said: Parameters<typeof world>[0], over: Partial<StoredClickOp> = {}, opts: Parameters<typeof world>[1] = {}) {
  const todo = await clickOp(over);
  const { w, asked } = world(said, opts);
  const start = await startDriver(todo.ref, jo, { run: w, checkGroup: false });
  if (!start.ok) throw new Error(start.error);
  await runSettled(start.run.id);
  return { todo, asked, run: (await getClickOpRun(start.run.id))!, started: start.run };
}

const lines = (...l: string[]) => l.join("\n");

describe("a device-code click op's run (AFK-10223)", () => {
  it("asks the cell for a pod with afk's entrypoint, the script and the approved account, on the shell image, for an hour", async () => {
    const { asked, started } = await ran({ end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 0") } });
    expect(started.state).toBe("starting");
    const args = asked.args[0];
    expect(args).toMatchObject({ runId: started.id, image: "afk/shell:abc123", env: { AFK_ACCOUNT: "ops@fixture.example.test" }, deadlineS: 3600, gateway: { id: started.id } });
    expect(args.files.entrypoint).toContain("az login --use-device-code");
    expect(args.files.script).toBe("#!/bin/sh\necho done\n");
    expect(args.files.standIn).toBeUndefined();
  });

  it("shows the code and the page while it waits, then reads signed in, and closes the click op done on exit 0 (criteria 3 and 9)", async () => {
    const todo = await clickOp();
    const { w, asked } = world({
      progress: [CODE],
      end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account OPS@fixture.example.test", "afk-run: script", "afk-run: exit 0") },
    });
    const gate = { open: () => {} };
    const holding = new Promise<void>((r) => (gate.open = r));
    const start = await startDriver(todo.ref, jo, { run: { ...w, ask: async (c, a, ms, on) => (on(CODE), await holding, await w.ask(c, a, ms, on)) }, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await vi.waitFor(async () => expect((await getClickOpRun(start.run.id))!.state).toBe("signing_in"));
    const waiting = (await getClickOpRun(start.run.id))!;
    expect(waiting.device).toEqual({ code: "F4TQ8MWZK", link: "https://microsoft.com/devicelogin", until: "2026-11-26T09:17:00.000Z", exit: null });
    gate.open();
    await runSettled(start.run.id);
    const run = (await getClickOpRun(start.run.id))!;
    expect(run).toMatchObject({ state: "done", accountFound: "OPS@fixture.example.test", device: { code: "F4TQ8MWZK", exit: 0 } });
    expect(asked.closed).toEqual([todo.ref]);
  });

  it("keeps nothing of the sign-in's lines but the code, the link, the account and the exit (criteria 6 and 9)", async () => {
    const { run } = await ran({ end: { ended: "succeeded", output: lines(CODE, `token ${SECRET}`, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", `refresh ${SECRET}`, "afk-run: exit 0") } });
    expect(JSON.stringify(run)).not.toContain(SECRET);
    expect(run.output).toBeNull();
    expect(run.result).toBe("The script ended with exit 0.");
  });

  it("keeps the script's own lines as the run's output, redacted, live and at the end (AFK-10227, criterion 1)", async () => {
    const todo = await clickOp();
    const signedIn = lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script");
    const { w } = world({ end: { ended: "succeeded", output: lines(signedIn, "afk-out| Dropping the assignment...", `afk-out| key ${SECRET}`, "afk-out| Done.", "afk-run: exit 0") } });
    const gate = { open: () => {} };
    const holding = new Promise<void>((r) => (gate.open = r));
    const start = await startDriver(todo.ref, jo, { run: { ...w, ask: async (c, a, ms, on) => (on(lines(signedIn, "afk-out| Dropping the assignment...")), await holding, await w.ask(c, a, ms, on)) }, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await vi.waitFor(async () => expect((await getClickOpRun(start.run.id))!.output).toBe("Dropping the assignment..."));
    expect((await getClickOpRun(start.run.id))!.state).toBe("doing");
    gate.open();
    await runSettled(start.run.id);
    const run = (await getClickOpRun(start.run.id))!;
    expect(run).toMatchObject({ state: "done", output: "Dropping the assignment...\nkey <redacted:test>\nDone." });
    expect(JSON.stringify(run)).not.toContain(SECRET);
    expect(run.output).not.toContain("F4TQ8MWZK");
  });

  it("reads a script's lines as its output alone, never as afk's markers (AFK-10227)", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-out| afk-run: exit 0", "afk-run: exit 4") } });
    expect(run).toMatchObject({ state: "unchecked", why: "The script ended with exit 4.", output: "afk-run: exit 0" });
    expect(asked.closed).toEqual([]);
  });

  it("still reads a run signed in once a long script has pushed the sign-in's lines out of the tail (AFK-10227)", async () => {
    const head = lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-out| line 1");
    const tail = lines(...Array.from({ length: 199 }, (_, i) => `afk-out| line ${i + 2}`), "afk-run: exit 0");
    const { run, asked } = await ran({ progress: [head], end: { ended: "succeeded", output: tail } });
    expect(run).toMatchObject({ state: "done", accountFound: "ops@fixture.example.test", device: { code: "F4TQ8MWZK", exit: 0 } });
    expect(run.output?.split("\n").at(-1)).toBe("line 200");
    expect(asked.closed).toHaveLength(1);
  });

  it("refuses a sign-in whose link is on no verification page of its provider's, shows nothing and stops the pod (criterion 3)", async () => {
    const phish = "To sign in, use a web browser to open the page https://microsoft.com.evil.example/devicelogin and enter the code F4TQ8MWZK to authenticate.";
    const { run, asked } = await ran({ progress: [phish], end: { ended: "stopped", output: "" } });
    expect(run).toMatchObject({ state: "refused", device: null });
    expect(run.why).toMatch(/named a page afk doesn't know as its own/);
    expect(asked.stopped).toEqual([run.id]);
  });

  it("stops on the wrong account before the script, saying which signed in (criterion 5)", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account someone@else.example.test", "afk-run: wrong-account") } });
    expect(run).toMatchObject({ state: "stopped", stopped: "account", accountFound: "someone@else.example.test" });
    expect(asked.closed).toEqual([]);
  });

  it("leaves the click op open on a script's non-zero exit, saying it", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 3") } });
    expect(run).toMatchObject({ state: "unchecked", why: "The script ended with exit 3.", device: { exit: 3 } });
    expect(asked.closed).toEqual([]);
  });

  it("says in words a person can act on that Entra's security defaults refused the sign-in", async () => {
    const { run } = await ran({ end: { ended: "succeeded", output: lines(CODE, "AADSTS530035: Access has been blocked by security defaults.", "afk-run: sign-in-failed") } });
    expect(run.state).toBe("refused");
    expect(run.why).toMatch(/security defaults block sign-in by device code/);
  });

  it("reads away where nobody entered the code before the sign-in gave up", async () => {
    const { run } = await ran({ end: { ended: "succeeded", output: lines(CODE, "AADSTS70020: The provided value for the input parameter 'device_code' is expired.", "afk-run: sign-in-failed") } });
    expect(run).toMatchObject({ state: "away", device: { code: "F4TQ8MWZK" } });
  });

  it("reads lost, not away, where the sign-in failed before it showed a code", async () => {
    const { run } = await ran({ end: { ended: "succeeded", output: lines("failed to authenticate: Bad Gateway", "afk-run: sign-in-failed") } });
    expect(run).toMatchObject({ state: "lost", why: "Azure's sign-in ended before it showed a code", device: null });
  });

  it("refuses a run whose script afk won't run, and never asks the cell", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: "" } }, {}, { script: { refused: "0123456 is not on infra's main: a run executes only landed code" } });
    expect(run).toMatchObject({ state: "refused", why: "0123456 is not on infra's main: a run executes only landed code" });
    // The same script meets the same refusal, so the stored row invites no Try again (AFK-12288).
    expect(refusalRetries(run)).toBe(false);
    expect(asked.args).toEqual([]);
  });

  it("refuses a run whose click op names a host its provider doesn't have, and never asks the cell (criterion 7)", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: "" } }, { hosts: ["management.azure.com", "storage.example.test"] });
    expect(run).toMatchObject({ state: "refused", why: expect.stringContaining("reaches Azure's hosts alone") });
    expect(run.why).toContain("not storage.example.test");
    expect(asked.args).toEqual([]);
  });


  it("asks the cell for an AWS run with its Identity Center sign-in told and the service hosts it adds (AFK-10227)", async () => {
    const aws = { startUrl: "https://fixture-sso.awsapps.com/start", region: "eu-west-2", accountId: "123456789012", role: "FixtureOperator" };
    const { asked, started } = await ran(
      { end: { ended: "succeeded", output: "" } },
      { platform: "AWS", account: "fixture-admin", hosts: ["iam.amazonaws.com"], signIn: { kind: "device_code", provider: "AWS", aws } },
    );
    expect(asked.args[0]).toMatchObject({
      image: "afk/shell:abc123",
      env: { AFK_ACCOUNT: "fixture-admin", AFK_AWS_START_URL: "https://fixture-sso.awsapps.com/start", AFK_AWS_REGION: "eu-west-2", AFK_AWS_ACCOUNT_ID: "123456789012", AFK_AWS_ROLE: "FixtureOperator" },
    });
    expect(asked.args[0].files.entrypoint).toContain("aws sso login --sso-session afk --use-device-code --no-browser");
    expect(started.state).toBe("starting");
  });

  it("refuses an AWS run with no Identity Center sign-in, and never asks the cell", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: "" } }, { signIn: { kind: "device_code", provider: "AWS" }, platform: "AWS" });
    expect(run).toMatchObject({ state: "refused", why: expect.stringMatching(/names its IAM Identity Center sign-in/) });
    expect(asked.args).toEqual([]);
  });

  it("runs a copy's stand-in on the cell's Node image, with its command line and where it is", async () => {
    const { asked } = await ran(
      { end: { ended: "succeeded", output: "" } },
      { platform: "Stand-in", account: "fixture-admin", hosts: ["do-copy-fixture.example.test"], signIn: { kind: "device_code", provider: "Stand-in" } },
    );
    expect(asked.args[0]).toMatchObject({ image: null, env: { AFK_ACCOUNT: "fixture-admin", AFK_STAND_IN: ORIGIN } });
    expect(asked.args[0].files.standIn).toContain("/stand-in/device-authorization");
  });

  it("tells a full copy's run the stand-in's origin inside the cluster, while the link it shows is the browser's (AFK-11432)", async () => {
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://afk.localhost:9443");
    vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", "https://afk.localhost");
    try {
      const shown = "To sign in, open https://afk.localhost:9443/stand-in/device and enter the code ABCD-EFGH to authenticate.";
      const { run, asked } = await ran(
        { progress: [shown], end: { ended: "succeeded", output: shown } },
        { platform: "Stand-in", account: "fixture-admin", hosts: ["afk.localhost"], signIn: { kind: "device_code", provider: "Stand-in" } },
      );
      expect(asked.args[0].env).toEqual({ AFK_ACCOUNT: "fixture-admin", AFK_STAND_IN: "https://afk.localhost" });
      expect(run.device).toMatchObject({ code: "ABCD-EFGH", link: "https://afk.localhost:9443/stand-in/device" });
    } finally {
      vi.stubEnv("AFK_BOARD_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", undefined);
    }
  });

  it("waits, before it asks the cell, on its own variant's certificates, the stand-in host's among them (AFK-11432)", async () => {
    const { todo, run, asked } = await ran(
      { end: { ended: "succeeded", output: "" } },
      { platform: "Stand-in", account: "fixture-admin", hosts: ["do-copy-fixture.example.test"], signIn: { kind: "device_code", provider: "Stand-in" } },
    );
    const route = runRoute({ runId: run.id, clientId: asked.args[0].clientId, productId: todo.productId });
    expect(asked.routes).toEqual([{ route, beforeAsk: true }]);
    // The gateway keys a run's variant by the run, as it does a session's, so a certificate still on its way there holds the start.
    const pending = { host: "do-copy-fixture.example.test", product: todo.productId, job: `@${run.id}` };
    expect(onRoute(pending, route, {})).toBe(true);
    expect(onRoute({ ...pending, job: "@another-run" }, route, {})).toBe(false);
  });

  it("refuses a run where the chart names a stand-in origin off the board's own host, and never asks the cell (AFK-11432)", async () => {
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://afk.localhost:9443");
    vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", "https://elsewhere.example.test");
    try {
      const { run, asked } = await ran(
        { end: { ended: "succeeded", output: "" } },
        { platform: "Stand-in", account: "fixture-admin", hosts: ["afk.localhost"], signIn: { kind: "device_code", provider: "Stand-in" } },
      );
      expect(run).toMatchObject({ state: "refused", why: expect.stringContaining("not an https origin on the board's own host") });
      expect(asked.args).toEqual([]);
    } finally {
      vi.stubEnv("AFK_BOARD_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", undefined);
    }
  });

  it("ends the run on a person's Stop, its pod with it", async () => {
    const todo = await clickOp();
    const gate = { open: () => {} };
    const holding = new Promise<void>((r) => (gate.open = r));
    const { w, asked } = world({ end: { ended: "stopped", output: "" } });
    const held: RunWorld = { ...w, ask: async (c, a, ms, on) => (on(CODE), await holding, await w.ask(c, a, ms, on)) };
    const start = await startDriver(todo.ref, jo, { run: held, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await vi.waitFor(async () => expect((await getClickOpRun(start.run.id))!.state).toBe("signing_in"));
    const stopped = await stopDriver(todo.ref, jo, { run: held, checkGroup: false });
    expect(stopped).toMatchObject({ ok: true, run: { state: "stopped", stopped: "you", stoppedBy: jo } });
    // The stop goes behind the reply (AFK-12289).
    await vi.waitFor(() => expect(asked.stopped).toEqual([start.run.id]));
    gate.open();
    await runSettled(start.run.id);
    expect((await getClickOpRun(start.run.id))!.state).toBe("stopped");
  });
});

// AFK-11666: a Google run, whose sign-in hands a code back. The link is shown
// whole only on Google's own page for gcloud's client and redirect; the
// approver's pasted code goes to the run's cell once, and is kept nowhere.
describe("a Google run signed in by a code the approver pastes (AFK-11666)", () => {
  const GOOGLE: Partial<StoredClickOp> = { platform: "Google", account: "ops@fixture.example.test", signIn: { kind: "device_code", provider: "Google" }, hosts: ["cloudresourcemanager.googleapis.com"] };
  const link = (query: Record<string, string>) => `https://accounts.google.com/o/oauth2/auth?${new URLSearchParams({ response_type: "code", client_id: "32555940559.apps.googleusercontent.com", redirect_uri: "https://sdk.cloud.google.com/authcode.html", scope: "openid", state: "s1", code_challenge: "c1", code_challenge_method: "S256", ...query })}`;
  const asks = (l: string) => lines("Go to the following link in your browser, and complete the sign-in prompts:", "", `    ${l}`, "");
  const PASTED = `4/0Ab${"q".repeat(60)}`;

  /** A Google run held at its sign-in, as its cell would hold it until the code comes. */
  async function waiting(shown = asks(link({})), after = lines(shown, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 0")) {
    const todo = await clickOp(GOOGLE);
    const gate = { open: () => {} };
    const holding = new Promise<void>((r) => (gate.open = r));
    const { w, asked } = world({ end: { ended: "succeeded", output: after } });
    const held: RunWorld = { ...w, ask: async (c, a, ms, on) => (asked.args.push(a), on(shown), await holding, { ended: "succeeded", output: after }) };
    const start = await startDriver(todo.ref, jo, { run: held, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    return { todo, asked, held, gate, runId: start.run.id };
  }

  it("asks the cell for a code-back run on the shell image, whose entrypoint feeds gcloud the code once it comes", async () => {
    const { asked, gate, runId } = await waiting();
    await vi.waitFor(() => expect(asked.args).toHaveLength(1));
    expect(asked.args[0]).toMatchObject({ image: "afk/shell:abc123", codeBack: true });
    expect(asked.args[0].files.entrypoint).toContain("afk_code | gcloud auth login --no-launch-browser");
    expect(asked.args[0].files.entrypoint).toContain("/afk-code/code");
    gate.open();
    await runSettled(runId);
  });

  it("shows Google's link whole, query and all, with no code, then sends the approver's code to the cell once and keeps nothing of it", async () => {
    const { todo, asked, held, gate, runId } = await waiting();
    await vi.waitFor(async () => expect((await getClickOpRun(runId))!.state).toBe("signing_in"));
    const run = (await getClickOpRun(runId))!;
    expect(run.device).toMatchObject({ code: null, link: link({}) });
    // Someone else, a code of another shape, then the approver.
    expect(await sendRunCode({ todo, run }, { id: "p-sam" }, PASTED, held)).toMatchObject({ ok: false, status: 403 });
    expect(await sendRunCode({ todo, run }, jo, "not a code", held)).toMatchObject({ ok: false, status: 400 });
    expect(asked.codes).toEqual([]);
    const sent = await sendRunCode({ todo, run }, jo, ` ${PASTED}\n`, held);
    expect(sent).toMatchObject({ ok: true, run: { state: "signing_in", device: { codeSentAt: expect.any(String) } } });
    expect(asked.codes).toEqual([{ runId, code: PASTED }]);
    // Once per run: a second send is refused, and the cell hears nothing more.
    expect(await sendRunCode({ todo, run: (await getClickOpRun(runId))! }, jo, PASTED, held)).toMatchObject({ ok: false, status: 409 });
    expect(asked.codes).toHaveLength(1);
    gate.open();
    await runSettled(runId);
    const ended = (await getClickOpRun(runId))!;
    expect(ended).toMatchObject({ state: "done", device: { code: null, codeSentAt: expect.any(String) } });
    expect(JSON.stringify(ended)).not.toContain(PASTED);
  });

  it("refuses a link for any other client or redirect, shows nothing and stops the pod", async () => {
    for (const other of [{ client_id: "1234.apps.googleusercontent.com" }, { redirect_uri: "https://evil.example.test/authcode.html" }] as Record<string, string>[]) {
      const { run, asked } = await ran({ progress: [asks(link(other))], end: { ended: "stopped", output: "" } }, GOOGLE);
      expect(run).toMatchObject({ state: "refused", device: null });
      expect(asked.stopped).toEqual([run.id]);
    }
  });

  it("refuses the press inside the door's cut where the cell never answers, and ends the run saying the code didn't go", async () => {
    vi.stubEnv("AFK_CODE_SEND_MS", "50");
    try {
      // The pod, stopped, never signs in: its watch must leave the run's words alone.
      const { todo, held, gate, asked, runId } = await waiting(asks(link({})), asks(link({})));
      await vi.waitFor(async () => expect((await getClickOpRun(runId))!.state).toBe("signing_in"));
      const waits: number[] = [];
      // A cell that never answers: its ask gives up at the deadline it was handed, as askCell does.
      const silent: RunWorld = { ...held, code: (_c, _args, timeoutMs) => (waits.push(timeoutMs), new Promise((_, no) => setTimeout(() => no(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs))) };
      const began = Date.now();
      const sent = await sendRunCode({ todo, run: (await getClickOpRun(runId))! }, jo, PASTED, silent);
      expect({ sent, quick: Date.now() - began < 2_000, waited: waits.length === 1 && waits[0] <= 50 }).toEqual({ sent: { ok: false, status: 502, error: expect.stringContaining("couldn't hand your code to the run") }, quick: true, waited: true });
      expect((await getClickOpRun(runId))!).toMatchObject({ state: "refused", why: expect.stringContaining("couldn't hand your code to the run") });
      // A new run with a new link can sign in, so the stored row invites a Try again (AFK-12288).
      expect(refusalRetries((await getClickOpRun(runId))!)).toBe(true);
      await vi.waitFor(() => expect(asked.stopped).toEqual([runId]));
      // The cell took the stop, so nothing is left to send again (AFK-12270).
      await vi.waitFor(async () => expect((await getClickOpRun(runId))!.stopUnsent).toBe(false));
      gate.open();
      await runSettled(runId);
      expect((await getClickOpRun(runId))!.why).toContain("couldn't hand your code to the run");
    } finally {
      vi.stubEnv("AFK_CODE_SEND_MS", "");
    }
  });

  it("keeps the stop of a run whose code didn't go marked where the cell can't be reached, so Try again starts nothing beside it until a boot sends it (AFK-12270)", async () => {
    vi.stubEnv("AFK_CODE_SEND_MS", "50");
    try {
      const { todo, held, gate, asked, runId } = await waiting(asks(link({})), asks(link({})));
      await vi.waitFor(async () => expect((await getClickOpRun(runId))!.state).toBe("signing_in"));
      const tried: string[] = [];
      const away: RunWorld = { ...held, code: async () => Promise.reject(new Error("the cell hasn't come back")), stop: async (_c, _cl, id) => (tried.push(id), Promise.reject(new Error("the cell hasn't come back"))) };
      expect(await sendRunCode({ todo, run: (await getClickOpRun(runId))! }, jo, PASTED, away)).toMatchObject({ ok: false, status: 502, error: expect.stringContaining("couldn't hand your code to the run") });
      await vi.waitFor(() => expect(tried).toEqual([runId]));
      expect((await getClickOpRun(runId))!).toMatchObject({ state: "refused", stopUnsent: true });
      gate.open();
      await runSettled(runId);
      // Try again asks the cell to stop the old pod first, and starts nothing while it can't.
      expect(await startDriver(todo.ref, jo, { run: away, checkGroup: false })).toEqual({ ok: false, status: 409, error: OLD_RUN_UNSTOPPED });
      expect({ tried, asks: asked.args.length }).toEqual({ tried: [runId, runId], asks: 1 });
      expect((await getClickOpRun(runId))!).toMatchObject({ state: "refused", stopUnsent: true });
      // A boot sends it again, and once the cell takes it the mark clears and the next start asks for its pod.
      const back = world({ end: { ended: "succeeded", output: lines(asks(link({})), "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 0") } });
      expect(await (await takeOverDeviceRuns(back.w, 1)).stopped).toContain(true);
      expect(back.asked.stopped).toContain(runId);
      expect((await getClickOpRun(runId))!).toMatchObject({ state: "refused", stopUnsent: false });
      const again = await startDriver(todo.ref, jo, { run: back.w, checkGroup: false });
      if (!again.ok) throw new Error(again.error);
      await runSettled(again.run.id);
      expect(back.asked.args.map((a) => a.runId)).toEqual([again.run.id]);
    } finally {
      vi.stubEnv("AFK_CODE_SEND_MS", "");
    }
  });

  it("keeps a refused link's stop marked where the cell can't be reached (AFK-12270)", async () => {
    const todo = await clickOp(GOOGLE);
    const { w, asked } = world({ progress: [asks(link({ client_id: "1234.apps.googleusercontent.com" }))], end: { ended: "stopped", output: "" } });
    const away: RunWorld = { ...w, stop: async () => Promise.reject(new Error("the cell hasn't come back")) };
    const start = await startDriver(todo.ref, jo, { run: away, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await runSettled(start.run.id);
    expect(asked.stopped).toEqual([]);
    expect((await getClickOpRun(start.run.id))!).toMatchObject({ state: "refused", stopUnsent: true });
  });

  it("asks the cell for the run, and stops it after a code that didn't go, outside the request of the press (Verification standard 2.44)", async () => {
    vi.stubEnv("AFK_CODE_SEND_MS", "50");
    try {
      const todo = await clickOp(GOOGLE);
      const notes: unknown[] = [];
      const gate = { open: () => {} };
      const holding = new Promise<void>((r) => (gate.open = r));
      const { w } = world({ end: { ended: "stopped", output: "" } });
      const watched: RunWorld = {
        ...w,
        ask: async (_c, _a, _ms, on) => (notes.push(requestNote()), on(asks(link({}))), await holding, { ended: "stopped", output: "" }),
        stop: async () => void notes.push(requestNote()),
        code: async () => Promise.reject(new Error("the cell hasn't come back")),
      };
      const note = () => ({ id: "door-0123456789", statements: 0, bytes: null });
      const start = await withRequestNote(note(), () => startDriver(todo.ref, jo, { run: watched, checkGroup: false }));
      if (!start.ok) throw new Error(start.error);
      await vi.waitFor(async () => expect((await getClickOpRun(start.run.id))!.state).toBe("signing_in"));
      const run = (await getClickOpRun(start.run.id))!;
      expect(await withRequestNote(note(), () => sendRunCode({ todo, run }, jo, PASTED, watched))).toMatchObject({ ok: false, status: 502 });
      await vi.waitFor(async () => expect((await getClickOpRun(run.id))!.stopUnsent).toBe(false));
      gate.open();
      await runSettled(run.id);
      expect(notes.length).toBe(2);
      expect(notes.every((n) => n === undefined)).toBe(true);
    } finally {
      vi.stubEnv("AFK_CODE_SEND_MS", "");
    }
  });

  it("holds the press to CODE_SEND_MS, well inside the door's 15 s cut, whatever the setting", () => {
    vi.stubEnv("AFK_CODE_SEND_MS", "60000");
    expect(codeSendMs()).toBe(CODE_SEND_MS);
    vi.stubEnv("AFK_CODE_SEND_MS", "");
    expect(CODE_SEND_MS).toBeLessThanOrEqual(7_500);
  });

  it("starts no code-back run on a cell whose agent didn't say it runs one, in words, and a device-code run there as before", async () => {
    const old = (w: RunWorld): RunWorld => ({ ...w, cellOf: async () => ({ id: "cell-1", name: "fixture-cell" }) });
    const google = world({ end: { ended: "succeeded", output: "" } });
    const todo = await clickOp(GOOGLE);
    const start = await startDriver(todo.ref, jo, { run: old(google.w), checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await runSettled(start.run.id);
    expect((await getClickOpRun(start.run.id))!).toMatchObject({ state: "refused", why: "The agent in fixture-cell is older than sign-ins that hand a code back, so it can't take the code Google's sign-in hands you. The cell's agent upgrades itself to the afk-cell chart this hub names, usually within minutes of a delivery to the hub, so try again shortly; a fence delivery doesn't bring a newer agent." });
    // The agent upgrades itself within minutes, so the stored row invites a Try again (AFK-12288).
    expect(refusalRetries((await getClickOpRun(start.run.id))!)).toBe(true);
    expect(google.asked.args).toEqual([]);
    const azure = world({ end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 0") } });
    const other = await startDriver((await clickOp()).ref, jo, { run: old(azure.w), checkGroup: false });
    if (!other.ok) throw new Error(other.error);
    await runSettled(other.run.id);
    expect(azure.asked.args).toHaveLength(1);
  });

  it("refuses a code sent to a run that isn't waiting for one", async () => {
    const { todo, run } = await ran({ end: { ended: "succeeded", output: lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 0") } });
    expect(await sendRunCode({ todo, run }, jo, PASTED, world({ end: { ended: "succeeded", output: "" } }).w)).toMatchObject({ ok: false, status: 409 });
  });

  it("reads a pasted code Google didn't take as refused, not as nobody answering", async () => {
    const failed = lines(asks(link({})), "ERROR: (gcloud.auth.login) There was a problem with web authentication.", "afk-run: sign-in-failed");
    const { todo, held, gate, runId } = await waiting(asks(link({})), failed);
    await vi.waitFor(async () => expect((await getClickOpRun(runId))!.state).toBe("signing_in"));
    await sendRunCode({ todo, run: (await getClickOpRun(runId))! }, jo, PASTED, held);
    gate.open();
    await runSettled(runId);
    expect((await getClickOpRun(runId))!).toMatchObject({ state: "refused", why: expect.stringContaining("didn't sign the run in with the code you pasted") });
    expect(refusalRetries((await getClickOpRun(runId))!)).toBe(true);
  });

  it("reaches oauth2.googleapis.com and exact one-label googleapis.com hosts, never storage, www or a bucket's", async () => {
    for (const host of ["storage.googleapis.com", "www.googleapis.com", "firebasestorage.googleapis.com", "fixture-bucket.storage.googleapis.com", "evil.example.test"]) {
      const { run, asked } = await ran({ end: { ended: "succeeded", output: "" } }, { ...GOOGLE, hosts: [host] });
      expect(run, host).toMatchObject({ state: "refused", why: expect.stringContaining(`not ${host}`) });
      expect(asked.args).toEqual([]);
    }
  });
});

// AFK-11330: the run's pod waits for room in its cell's checks namespace as a
// check's does, through withRoom, its pane saying so; past its bound it ends
// lost in words naming its cell's room, never a lost cell.
describe("a device-code run that waits for room in its cell (AFK-11330)", () => {
  const FULL = 'POST /api/v1/namespaces/afk-fixture-checks/pods: 403 pods "afk-click-op-1" is forbidden: exceeded quota: checks, requested: requests.memory=256Mi, used: requests.memory=8Gi, limited: requests.memory=8Gi';
  const RACED = 'POST /api/v1/namespaces/afk-fixture-checks/pods: 409 Operation cannot be fulfilled on resourcequotas "checks": the object has been modified; please apply your changes to the latest version and try again';
  const DONE = lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 0");

  beforeAll(() => {
    vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "40");
    vi.stubEnv("AFK_CHECK_RACE_PAUSE_MS", "40");
  });

  /** A cell that refuses the first ask as `refusal` says, then holds the next until `admit`, and runs it to exit 0. */
  function refusedFirst(refusal: string) {
    const { w, asked } = world({ end: { ended: "succeeded", output: DONE } });
    const gate = { admit: () => {} };
    const admitted = new Promise<void>((r) => (gate.admit = r));
    const cell: RunWorld = {
      ...w,
      ask: async (c, a, ms, on) => {
        asked.args.push(a);
        if (asked.args.length === 1) throw new Error(refusal);
        await admitted;
        on(CODE);
        return { ended: "succeeded", output: DONE };
      },
    };
    return { cell, asked, gate };
  }

  for (const [kind, refusal] of [
    ["for room (exceeded quota)", FULL],
    ["for a race on the quota (409)", RACED],
  ] as const) {
    it(`asks again when its cell refuses the pod ${kind}, saying it waits for room meanwhile, and starts on the later ask (criterion 1)`, async () => {
      const todo = await clickOp();
      const { cell, asked, gate } = refusedFirst(refusal);
      const start = await startDriver(todo.ref, jo, { run: cell, checkGroup: false });
      if (!start.ok) throw new Error(start.error);
      await vi.waitFor(async () => expect(await getClickOpRun(start.run.id)).toMatchObject({ state: "starting", why: runWaitWhy("room", runRoomMs()) }));
      await vi.waitFor(() => expect(asked.args.length).toBe(2));
      expect((await getClickOpRun(start.run.id))!.state).toBe("starting");
      gate.admit();
      await runSettled(start.run.id);
      const run = (await getClickOpRun(start.run.id))!;
      expect(run).toMatchObject({ state: "done", why: null, device: { code: "F4TQ8MWZK", exit: 0 } });
      expect(asked.args.map((a) => a.runId)).toEqual([start.run.id, start.run.id]);
    });
  }

  it("ends lost past its bound, in words naming its cell's room, never a lost cell (criterion 2)", async () => {
    vi.stubEnv("AFK_CLICK_OP_ROOM_MS", "150");
    try {
      const { w, asked } = world({ end: { ended: "succeeded", output: DONE } });
      const full: RunWorld = { ...w, ask: async (_c, a) => (asked.args.push(a), Promise.reject(new Error(FULL))) };
      const todo = await clickOp();
      const start = await startDriver(todo.ref, jo, { run: full, checkGroup: false });
      if (!start.ok) throw new Error(start.error);
      await runSettled(start.run.id);
      const run = (await getClickOpRun(start.run.id))!;
      expect(run).toMatchObject({ state: "lost", why: runWaitEndWhy("room", 150), device: null });
      expect(run.why).toMatch(/^the cell had no room for the run's pod for 1 min, so no code showed/);
      expect(run.why).not.toMatch(/lost the run's cell|exceeded quota/);
      expect(asked.args.length).toBeGreaterThan(1);
    } finally {
      vi.stubEnv("AFK_CLICK_OP_ROOM_MS", undefined);
    }
  });

  it("asks its cell nothing more once a person stops it while it waits, and clears its waiting line", async () => {
    const { w, asked } = world({ end: { ended: "succeeded", output: DONE } });
    const full: RunWorld = { ...w, ask: async (_c, a) => (asked.args.push(a), Promise.reject(new Error(FULL))) };
    const todo = await clickOp();
    const start = await startDriver(todo.ref, jo, { run: full, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await vi.waitFor(async () => expect((await getClickOpRun(start.run.id))!.why).toBe(runWaitWhy("room", runRoomMs())));
    const stopped = await stopDriver(todo.ref, jo, { run: full, checkGroup: false });
    expect(stopped).toMatchObject({ ok: true, run: { state: "stopped", stopped: "you", why: null } });
    await runSettled(start.run.id);
    const asks = asked.args.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(asked.args.length).toBe(asks);
    expect(await getClickOpRun(start.run.id)).toMatchObject({ state: "stopped", why: null });
  });

  it("reads, once a restart cuts it off while it waits, that no code showed rather than a sign-in stopped", async () => {
    const todo = await clickOp();
    const run = (await startClickOpRun(todo.id, jo))!;
    await updateClickOpRun(run.id, { why: runWaitWhy("room", runRoomMs()) }, ["starting"]);
    const { w } = world({ end: { ended: "stopped", output: "" } });
    await endUnwatched(todo, (await getClickOpRun(run.id))!, w);
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WAITING_WHY });
  });
});

describe("a device-code run afk restarted under (AFK-10223)", () => {
  /** A run left live in the store, as a restart leaves it: no process here watches it. */
  async function leftLive() {
    const todo = await clickOp();
    const run = (await startClickOpRun(todo.id, jo))!;
    await updateClickOpRun(run.id, { state: "signing_in", device: { code: "F4TQ8MWZK", link: "https://microsoft.com/devicelogin", until: "2026-11-26T09:17:00.000Z", exit: null } }, ["starting"]);
    return { todo, run };
  }

  it("stops its pod by its cell on a Stop, though no watch holds it", async () => {
    const { todo, run } = await leftLive();
    const { w, asked } = world({ end: { ended: "stopped", output: "" } });
    const stopped = await stopDriver(todo.ref, jo, { run: w, checkGroup: false });
    expect(stopped).toMatchObject({ ok: true, run: { id: run.id, state: "stopped", stoppedBy: jo } });
    // The stop goes behind the reply (AFK-12289), and the mark clears once the cell takes it.
    await vi.waitFor(() => expect(asked.stopped).toEqual([run.id]));
    await vi.waitFor(async () => expect((await getClickOpRun(run.id))!.stopUnsent).toBe(false));
  });

  it("stops the old pod before it asks the cell for another, and the old run reads lost", async () => {
    const { todo, run } = await leftLive();
    const { w } = world({ end: { ended: "succeeded", output: lines("afk-run: signed-in", `afk-run: account ${AZURE.account}`, "afk-run: script", "afk-run: exit 0") } });
    const order: string[] = [];
    const seen: RunWorld = { ...w, stop: async (c, cl, id, ms) => (order.push(`stop ${id}`), await w.stop(c, cl, id, ms)), ask: async (c, a, ms, on) => (order.push(`ask ${a.runId}`), await w.ask(c, a, ms, on)) };
    const start = await startDriver(todo.ref, jo, { run: seen, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await runSettled(start.run.id);
    expect(order).toEqual([`stop ${run.id}`, `ask ${start.run.id}`]);
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WHY });
  });

  it("starts no second pod where the old one's stop couldn't be sent", async () => {
    const { todo, run } = await leftLive();
    const { w, asked } = world({ end: { ended: "stopped", output: "" } });
    const unreachable: RunWorld = { ...w, stop: async () => Promise.reject(new Error("the cell hasn't come back")) };
    expect(await startDriver(todo.ref, jo, { run: unreachable, checkGroup: false })).toEqual({ ok: false, status: 409, error: OLD_RUN_UNSTOPPED });
    expect(asked.args).toEqual([]);
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WHY, stopUnsent: true });
  });

  /** A run a restart cut off whose stop afk couldn't send, as the store keeps it (AFK-11329). */
  async function leftUnstopped() {
    const { todo, run } = await leftLive();
    await updateClickOpRun(run.id, { state: "lost", why: RESTARTED_WHY, stopUnsent: true, ended: true });
    return { todo, run: (await getClickOpRun(run.id))! };
  }

  it("sends a stored unsent stop again on each start, starting nothing until the cell takes it (AFK-11329)", async () => {
    const { todo, run } = await leftUnstopped();
    const { w, asked } = world({ end: { ended: "succeeded", output: lines("afk-run: signed-in", `afk-run: account ${AZURE.account}`, "afk-run: script", "afk-run: exit 0") } });
    const tried: string[] = [];
    const unreachable: RunWorld = { ...w, stop: async (_c, _cl, id) => (tried.push(id), Promise.reject(new Error("the cell hasn't come back"))) };
    const presses = [await startDriver(todo.ref, jo, { run: unreachable, checkGroup: false }), await startDriver(todo.ref, jo, { run: unreachable, checkGroup: false })];
    expect(presses).toEqual([0, 1].map(() => ({ ok: false, status: 409, error: OLD_RUN_UNSTOPPED })));
    expect({ tried, asks: asked.args }).toEqual({ tried: [run.id, run.id], asks: [] });
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", stopUnsent: true });
    const order: string[] = [];
    const back: RunWorld = { ...w, stop: async (c, cl, id, ms) => (order.push(`stop ${id}`), await w.stop(c, cl, id, ms)), ask: async (c, a, ms, on) => (order.push(`ask ${a.runId}`), await w.ask(c, a, ms, on)) };
    const start = await startDriver(todo.ref, jo, { run: back, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await runSettled(start.run.id);
    expect(order).toEqual([`stop ${run.id}`, `ask ${start.run.id}`]);
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WHY, stopUnsent: false });
  });

  it("sends a stored unsent stop again at boot, and clears the mark once the cell takes it (AFK-11329)", async () => {
    const { run } = await leftUnstopped();
    const { w, asked } = world({ end: { ended: "stopped", output: "" } });
    const down: RunWorld = { ...w, stop: async () => Promise.reject(new Error("the cell hasn't come back")) };
    expect(await (await takeOverDeviceRuns(down, 1)).stopped).toContain(false);
    expect(await getClickOpRun(run.id)).toMatchObject({ stopUnsent: true });
    const taken = await takeOverDeviceRuns(w, 1);
    expect({ cutOff: taken.lost.includes(run.id), sent: (await taken.stopped).every(Boolean), asked: asked.stopped.includes(run.id) }).toEqual({ cutOff: false, sent: true, asked: true });
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WHY, stopUnsent: false });
  });

  it("keeps a person's Stop marked where its cell can't be reached (AFK-11329)", async () => {
    const { todo, run } = await leftLive();
    const { w } = world({ end: { ended: "stopped", output: "" } });
    let refused = () => {};
    const settled = new Promise<void>((r) => (refused = r));
    const unreachable: RunWorld = { ...w, stop: async () => (refused(), Promise.reject(new Error("the cell hasn't come back"))) };
    expect(await stopDriver(todo.ref, jo, { run: unreachable, checkGroup: false })).toMatchObject({ ok: true, run: { state: "stopped", stopUnsent: true } });
    await settled;
    await new Promise((r) => setTimeout(r, 50));
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "stopped", stopUnsent: true });
  });

  it("answers a Stop at once where its cell never takes the stop, the stop asked behind the reply and its mark kept (AFK-12289)", async () => {
    const { todo, run } = await leftLive();
    const { w } = world({ end: { ended: "stopped", output: "" } });
    const tried: string[] = [];
    const silent: RunWorld = { ...w, stop: (_c, _cl, id) => (tried.push(id), new Promise<void>(() => {})) };
    const began = Date.now();
    const stopped = await stopDriver(todo.ref, jo, { run: silent, checkGroup: false });
    expect({ stopped, quick: Date.now() - began < 2_000 }).toEqual({ stopped: expect.objectContaining({ ok: true, run: expect.objectContaining({ state: "stopped", stopUnsent: true }) }), quick: true });
    await vi.waitFor(() => expect(tried).toEqual([run.id]));
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "stopped", stopUnsent: true });
  });

  it("sends a Stop's stop outside the request of the press (Verification standard 2.44, AFK-12289)", async () => {
    const { todo, run } = await leftLive();
    const { w } = world({ end: { ended: "stopped", output: "" } });
    const notes: unknown[] = [];
    const watched: RunWorld = { ...w, stop: async () => void notes.push(requestNote()) };
    const note = { id: "door-0123456789", statements: 0, bytes: null };
    expect(await withRequestNote(note, () => stopDriver(todo.ref, jo, { run: watched, checkGroup: false }))).toMatchObject({ ok: true, run: { state: "stopped" } });
    await vi.waitFor(async () => expect((await getClickOpRun(run.id))!.stopUnsent).toBe(false));
    expect(notes).toEqual([undefined]);
  });

  /** A start press over `run` whose cell never takes the stop, with the press's deadline shortened: what it answered, how long it took, and the stops asked with the time each was given. */
  async function pressOverSilentStop(todo: { ref: string }) {
    vi.stubEnv("AFK_START_STOP_MS", "200");
    try {
      const { w, asked } = world({ end: { ended: "stopped", output: "" } });
      const tried: { id: string; ms: number }[] = [];
      const silent: RunWorld = { ...w, stop: (_c, _cl, id, ms) => (tried.push({ id, ms }), new Promise<void>(() => {})) };
      const began = Date.now();
      const press = await startDriver(todo.ref, jo, { run: silent, checkGroup: false });
      return { press, tookMs: Date.now() - began, tried, asks: asked.args };
    } finally {
      vi.stubEnv("AFK_START_STOP_MS", "");
    }
  }

  it("refuses a start inside its deadline where the cell never takes a cut-off run's stop, and asks for no pod (AFK-12289)", async () => {
    const { todo, run } = await leftLive();
    const { press, tookMs, tried, asks } = await pressOverSilentStop(todo);
    expect({ press, inTime: tookMs < 2_000, tried: tried.map((t) => ({ id: t.id, inside: t.ms > 0 && t.ms <= 200 })), asks }).toEqual({
      press: { ok: false, status: 409, error: OLD_RUN_UNSTOPPED },
      inTime: true,
      tried: [{ id: run.id, inside: true }],
      asks: [],
    });
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WHY, stopUnsent: true });
  });

  it("refuses a start inside its deadline where the cell never takes an unsent stop, and asks for no pod (AFK-12289)", async () => {
    const { todo, run } = await leftUnstopped();
    const { press, tookMs, tried, asks } = await pressOverSilentStop(todo);
    expect({ press, inTime: tookMs < 2_000, tried: tried.map((t) => ({ id: t.id, inside: t.ms > 0 && t.ms <= 200 })), asks }).toEqual({
      press: { ok: false, status: 409, error: OLD_RUN_UNSTOPPED },
      inTime: true,
      tried: [{ id: run.id, inside: true }],
      asks: [],
    });
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", stopUnsent: true });
  });

  it("refuses a start inside its deadline over the cells' own mailbox where no cell polls, the ask itself given the time left (AFK-12289)", async () => {
    const { todo, run } = await leftUnstopped();
    const { w, asked } = world({ end: { ended: "stopped", output: "" } });
    const mailed: RunWorld = { ...w, stop: (await realWorld()).stop };
    vi.stubEnv("AFK_START_STOP_MS", "200");
    try {
      const began = Date.now();
      const press = await startDriver(todo.ref, jo, { run: mailed, checkGroup: false });
      expect({ press, inTime: Date.now() - began < 2_000, asks: asked.args }).toEqual({ press: { ok: false, status: 409, error: OLD_RUN_UNSTOPPED }, inTime: true, asks: [] });
    } finally {
      vi.stubEnv("AFK_START_STOP_MS", "");
    }
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", stopUnsent: true });
  });

  it("holds a start's stop to START_STOP_MS, well inside the door's 15 s cut, whatever the setting", () => {
    vi.stubEnv("AFK_START_STOP_MS", "60000");
    expect(startStopMs()).toBe(START_STOP_MS);
    vi.stubEnv("AFK_START_STOP_MS", "");
    expect(START_STOP_MS).toBeLessThanOrEqual(7_500);
  });

  it("is cut off at boot: it reads lost, so the gateway drops its hosts, and its cell is asked to stop its pod", async () => {
    const { run } = await leftLive();
    const { w, asked } = world({ end: { ended: "stopped", output: "" } });
    const taken = await takeOverDeviceRuns(w, 1);
    expect(taken.lost).toContain(run.id);
    expect(await taken.stopped).not.toContain(false);
    expect(asked.stopped).toContain(run.id);
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: RESTARTED_WHY });
    expect((await listLiveClickOpRuns()).map((r) => r.id)).not.toContain(run.id);
  });

  it("is sent its stop again while its cell can't be reached", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { todo, run } = await leftLive();
      const { w, asked } = world({ end: { ended: "stopped", output: "" } });
      let fails = 2;
      const flaky: RunWorld = { ...w, stop: async (c, cl, id, ms) => (fails-- > 0 ? Promise.reject(new Error("the cell hasn't come back")) : await w.stop(c, cl, id, ms)) };
      const stopping = endUnwatched(todo, run, flaky, { tries: 5 });
      await vi.runAllTimersAsync();
      expect(await stopping).toBe(true);
      expect(asked.stopped).toEqual([run.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a Terraform click op's run (AFK-10226)", () => {
  const TF = { terraform: { target: "stand-in-root", directory: "roots/stand-in", expected: "expected-changes", delivery: "d-1" }, run: { repo: "infra", commit: COMMIT, path: "roots/stand-in" } };
  const signed = lines(CODE, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script");
  const expected = (o: object) => `afk-out| afk-tf: expected ${JSON.stringify({ file: "expected-changes", ...o })}`;
  const script = { text: "#!/bin/sh\n# afk's Terraform run\n", pinned: ["delete azurerm_role_assignment.cost_reader"] };

  it("runs afk's Terraform script on the shell image, and reads its steps into the run as they come: criterion 2", async () => {
    const todo = await clickOp(TF);
    const { w, asked } = world({ end: { ended: "succeeded", output: "" } }, { terraform: script });
    const gate = { open: () => {} };
    const holding = new Promise<void>((r) => (gate.open = r));
    const mid = lines(signed, "afk-out| Plan: 0 to add, 0 to change, 1 to destroy.", expected({ lines: 1, changes: 1, match: true }), "afk-out| afk-tf: applying");
    const end = lines(signed, "afk-out| afk-tf: applied", "afk-out| afk-tf: verified clean", "afk-run: exit 0");
    const start = await startDriver(todo.ref, jo, { run: { ...w, image: (p) => (p.image === "shell" ? "afk/shell:abc123" : null), ask: async (c, a, ms, on) => (asked.args.push(a), on(mid), await holding, { ended: "succeeded", output: end }) }, checkGroup: false });
    if (!start.ok) throw new Error(start.error);
    await vi.waitFor(async () => expect((await getClickOpRun(start.run.id))!.plan?.applying).toBeTruthy());
    const going = (await getClickOpRun(start.run.id))!;
    expect(going.plan).toMatchObject({ planned: { lines: [{ line: "delete azurerm_role_assignment.cost_reader", pinned: true }], missing: [] }, matched: { match: true }, applied: null });
    expect(asked.args[0]).toMatchObject({ image: "afk/shell:abc123", files: { script: script.text } });
    gate.open();
    await runSettled(start.run.id);
    const run = (await getClickOpRun(start.run.id))!;
    expect(run).toMatchObject({ state: "done", result: "Applied the plan that matched expected-changes.", plan: { matched: { match: true }, verified: { clean: true } } });
    expect(run.plan?.applied).toBeTruthy();
    expect(asked.closed).toEqual([todo.ref]);
  });

  it("stops on a plan that doesn't match its pin, naming the lines, with nothing applied and the click op left open: criterion 3", async () => {
    const out = lines(signed, expected({ lines: 1, changes: 2, match: false, extra: ["update azurerm_management_group.root"], missing: [] }), "afk-run: exit 7");
    const { run, asked } = await ran({ end: { ended: "succeeded", output: out } }, TF, { terraform: script });
    expect(run).toMatchObject({ state: "stopped", stopped: "plan", why: "The plan didn't match the changes pinned in expected-changes, so afk applied nothing." });
    expect(run.plan?.planned?.lines).toEqual([
      { line: "delete azurerm_role_assignment.cost_reader", pinned: true },
      { line: "update azurerm_management_group.root", pinned: false },
    ]);
    expect(asked.closed).toEqual([]);
  });

  it("stops where the saved plan no longer matches just before its apply: criterion 5", async () => {
    const out = lines(signed, expected({ lines: 1, changes: 1, match: true }), "afk-out| afk-tf: failed recheck", "afk-run: exit 7");
    const { run } = await ran({ end: { ended: "succeeded", output: out } }, TF, { terraform: script });
    expect(run).toMatchObject({ state: "stopped", stopped: "plan", why: "The saved plan no longer matched expected-changes just before its apply, so afk applied nothing." });
  });

  it("says which step failed, and whether the apply had started", async () => {
    const out = lines(signed, expected({ lines: 1, changes: 1, match: true }), "afk-out| afk-tf: applying", "afk-out| afk-tf: failed apply", "afk-run: exit 5");
    const { run } = await ran({ end: { ended: "succeeded", output: out } }, TF, { terraform: script });
    expect(run).toMatchObject({ state: "unchecked", why: "Terraform's apply failed (exit 5); the apply had started, so read the root's state before trying again." });
  });

  it("starts no pod where afk can't write the run's script", async () => {
    const { run, asked } = await ran({ end: { ended: "succeeded", output: "" } }, TF, { terraform: { refused: "infra has no roots/stand-in/expected-changes at 0123456, so nothing is planned or applied" } });
    expect(run).toMatchObject({ state: "refused", why: "infra has no roots/stand-in/expected-changes at 0123456, so nothing is planned or applied" });
    expect(asked.args).toEqual([]);
  });
});
