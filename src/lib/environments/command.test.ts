import path from "node:path";
import { describe, expect, it } from "vitest";
import type { EnvExecResult } from "../cells/types";

/**
 * A command in a session's own environment (AFK-4977): run only in a copy
 * the session holds or its todo's own environment, every call recorded, the
 * command's exit code kept apart from how the call came out.
 */
process.env.AFK_HOME ??= require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "afk-command-"));

const db = {
  ...(await import("../store/bound/environments")),
  ...(await import("../store/bound/products")),
  ...(await import("../store/bound/sessions")),
  ...(await import("../store/bound/todo-writes")),
  ...(await import("../store/bound/tools")),
};
const { RUN_COMMAND_TOOL, runCommand } = await import("./command");
const { copyName } = await import("./copies");
const { calledByCommand, viaCommand } = await import("../call-via");

const SHA = "081d33c6a1b2c3d4e5f60718293a4b5c6d7e8f90";

async function world() {
  const p = await db.createProduct(`command ${Math.random().toString(36).slice(2)}`);
  const todo = await db.createTodo(p.id, "A Do with a copy", { creator: "human" });
  const other = await db.createTodo(p.id, "Another Do", { creator: "human" });
  const mine = await db.createSession("todo", todo.id, "Do", "do");
  const theirs = await db.createSession("todo", other.id, "Do", "do");
  const copy = async (nonce: string, holder: string, opts: { follows?: string; state?: "deployed" | "deploying" } = {}) => {
    const row = await db.startEnvironmentDeploy(p.id, copyName(SHA, nonce), { namespace: "ns", sha: SHA, requestedBy: `copy for ${holder}`, holder, ...(opts.follows ? { follows: opts.follows } : {}) });
    if ((opts.state ?? "deployed") === "deployed") await db.updateEnvironment(row.id, { state: "deployed" });
    return row.name;
  };
  return { product: (await db.getProduct(p.id))!, ref: todo.ref, otherRef: other.ref, mine: mine.id, theirs: theirs.id, copy };
}

/** A stand-in for the cell, which answers `answer` and keeps what it was asked. */
function cell(answer: EnvExecResult | (() => Promise<EnvExecResult>)) {
  const asked: { env: string; workload: string; container: string | null; command: string[] }[] = [];
  const exec = async (_p: unknown, env: string, run: { workload: string; container: string | null; command: string[] }) => {
    asked.push({ env, workload: run.workload, container: run.container, command: run.command });
    return typeof answer === "function" ? answer() : answer;
  };
  return { asked, exec };
}

describe("run_in_copy's reach (AFK-4977)", () => {
  it("runs in a copy the session holds, and in its todo's own environment whoever of its sessions started it", async () => {
    const w = await world();
    const pinned = await w.copy("0001", `session:${w.mine}`);
    const own = await w.copy("0002", "session:an-earlier-session", { follows: `s/${w.ref}/branch` });
    const c = cell({ exitCode: 0, output: "1 row", cut: false });
    for (const env of [pinned, own]) {
      const r = await runCommand(w.product, { env, workload: "pod/app-pg-1", container: "postgres", command: ["psql", "-c", "select 1"] }, { sessionId: w.mine, ref: w.ref }, c.exec);
      expect(r.state).toBe("ok");
    }
    expect(c.asked.map((a) => a.env)).toEqual([pinned, own]);
    expect(c.asked[0]).toMatchObject({ workload: "pod/app-pg-1", container: "postgres", command: ["psql", "-c", "select 1"] });
  });

  it("refuses another session's copy, another todo's environment, integration and one still deploying, and asks the cell nothing", async () => {
    const w = await world();
    const theirs = await w.copy("0003", `session:${w.theirs}`);
    const theirOwn = await w.copy("0004", `session:${w.theirs}`, { follows: `s/${w.otherRef}/branch` });
    const deploying = await w.copy("0005", `session:${w.mine}`, { state: "deploying" });
    const c = cell({ exitCode: 0, output: "", cut: false });
    for (const env of [theirs, theirOwn, "integration", `do-${w.otherRef.toLowerCase()}`, deploying]) {
      const r = await runCommand(w.product, { env, workload: "deployment/api", command: ["true"] }, { sessionId: w.mine, ref: w.ref }, c.exec);
      expect(r.state, env).toBe("refused");
      expect(r.call.reason, env).toMatch(env === deploying ? /not deployed/ : /not yours|no environment .* of yours/);
    }
    expect(c.asked).toEqual([]);
  });

  it("a Verify, on no todo, reaches only the copy it holds", async () => {
    const w = await world();
    const own = await w.copy("0006", `session:${w.theirs}`, { follows: `s/${w.ref}/branch` });
    const c = cell({ exitCode: 0, output: "", cut: false });
    expect((await runCommand(w.product, { env: own, workload: "deployment/api", command: ["true"] }, { sessionId: w.mine, ref: null }, c.exec)).state).toBe("refused");
  });
});

describe("run_in_copy's record (AFK-4977)", () => {
  it("records every call, refusals included, with the command's exit code apart from the call's own failure", async () => {
    const w = await world();
    const env = await w.copy("0007", `session:${w.mine}`);
    const run = (answer: Parameters<typeof cell>[0]) =>
      runCommand(w.product, { env, workload: "deployment/back-office", command: ["npx", "tsx", "demo-setup.ts"] }, { sessionId: w.mine, ref: w.ref }, cell(answer).exec);
    const nonZero = await run({ exitCode: 3, output: "no such venue", cut: false });
    expect(nonZero).toMatchObject({ state: "failed", call: { exitCode: 3, output: "no such venue", reason: null } });
    const lost = await run({ exitCode: null, output: "half", cut: false, error: "kubectl ended with 1, giving no exit code of the command's: error: pods \"x\" not found" });
    expect(lost.state).toBe("failed");
    expect(lost.call.exitCode).toBeNull();
    expect(lost.call.reason).toMatch(/^it gave no exit code: kubectl ended with 1.*not found/);
    const thrown = await run(async () => {
      throw new Error("the cell's agent didn't answer");
    });
    expect(thrown.call).toMatchObject({ state: "failed", exitCode: null, reason: "it could not run: the cell's agent didn't answer" });
    await runCommand(w.product, { env: "integration", workload: "deployment/api", command: ["true"] }, { sessionId: w.mine, ref: w.ref }, cell({ exitCode: 0, output: "", cut: false }).exec);
    const calls = await db.listToolCalls(w.product.id, { tool: RUN_COMMAND_TOOL });
    expect(calls.map((c) => [c.step, c.state, c.sessionId, c.job])).toEqual([
      ["integration", "refused", w.mine, "do"],
      [env, "failed", w.mine, "do"],
      [env, "failed", w.mine, "do"],
      [env, "failed", w.mine, "do"],
    ]);
    expect(calls[3]).toMatchObject({ args: { workload: "deployment/back-office" }, command: ["npx", "tsx", "demo-setup.ts"] });
  });

  it("keeps the output's last 200 lines and says it cut them, as it says the cell's cut", async () => {
    const w = await world();
    const env = await w.copy("0008", `session:${w.mine}`);
    const long = Array.from({ length: 250 }, (_, i) => `row ${i}`).join("\n");
    const r = await runCommand(w.product, { env, workload: "deployment/api", command: ["seq"] }, { sessionId: w.mine, ref: w.ref }, cell({ exitCode: 0, output: long, cut: false }).exec);
    expect(r.call.output!.split("\n")).toHaveLength(200);
    expect(r.call.output!.split("\n")[0]).toBe("row 50");
    expect(r.call.reason).toBe("its output was cut to its tail");
    const cellCut = await runCommand(w.product, { env, workload: "deployment/api", command: ["seq"] }, { sessionId: w.mine, ref: w.ref }, cell({ exitCode: 0, output: "tail", cut: true }).exec);
    expect(cellCut.call).toMatchObject({ state: "ok", reason: "its output was cut to its tail" });
  });

  it("answers running past its wait, and the row finishes when the command does", async () => {
    const w = await world();
    const env = await w.copy("0009", `session:${w.mine}`);
    let finish!: (r: EnvExecResult) => void;
    const slow = new Promise<EnvExecResult>((r) => (finish = r));
    const r = await runCommand(w.product, { env, workload: "deployment/api", command: ["archive", "--years", "2"] }, { sessionId: w.mine, ref: w.ref }, cell(() => slow).exec, 10);
    expect(r).toMatchObject({ state: "running", call: { state: "running", exitCode: null } });
    finish({ exitCode: 0, output: "archived", cut: false });
    await expect.poll(async () => (await db.getToolCall(r.call.id))?.state).toBe("ok");
    expect(await db.getToolCall(r.call.id)).toMatchObject({ exitCode: 0, output: "archived" });
  });

  /* AFK-7504: a call through afk-tool runs in a shell call, which can't hold its full wait. */
  it("answers running at the command's hold for a call through afk-tool, running the command outside that call", async () => {
    const w = await world();
    const env = await w.copy("0010", `session:${w.mine}`);
    let finish!: (r: EnvExecResult) => void;
    const slow = new Promise<EnvExecResult>((r) => (finish = r));
    const marks: boolean[] = [];
    const exec = cell(() => (marks.push(calledByCommand()), slow)).exec;
    let id = "";
    process.env.AFK_COMMAND_HOLD_MS = "50";
    try {
      // The default wait is ten minutes: only the hold hands it back in time.
      const r = await viaCommand(() => runCommand(w.product, { env, workload: "deployment/api", command: ["archive"] }, { sessionId: w.mine, ref: w.ref }, exec));
      expect(r).toMatchObject({ state: "running", call: { state: "running" } });
      expect(marks).toEqual([false]);
      id = r.call.id;
    } finally {
      delete process.env.AFK_COMMAND_HOLD_MS;
    }
    finish({ exitCode: 0, output: "archived", cut: false });
    await expect.poll(async () => (await db.getToolCall(id))?.state).toBe("ok");
  });
});
