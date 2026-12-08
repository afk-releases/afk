import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `read_copy_log`'s reach and record (AFK-13434): only a copy the session
 * holds or its todo's own environment, each call a `tool_calls` row as
 * run_in_copy's are, refused and failed ones included, holding no line of
 * the log.
 */
process.env.AFK_HOME ??= require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "afk-copy-log-"));

const db = {
  ...(await import("../store/bound/environments")),
  ...(await import("../store/bound/products")),
  ...(await import("../store/bound/sessions")),
  ...(await import("../store/bound/todo-writes")),
  ...(await import("../store/bound/tools")),
};
const { copyLog } = await import("./copy-log");
const { COPY_LOG_TOOL } = await import("../copy-log");
const { notYours } = await import("../environments/copy-holder");
const { copyName } = await import("../environments/copies");
const { makeRules } = await import("../redaction");

const SHA = "081d33c6a1b2c3d4e5f60718293a4b5c6d7e8f90";
const SECRET = "fixture-copy-secret-7c41d9e2b8";
const rules = makeRules([[SECRET, "fixture copy secret"]]);

async function world() {
  const p = await db.createProduct(`copy log ${Math.random().toString(36).slice(2)}`);
  const todo = await db.createTodo(p.id, "A Do with a copy", { creator: "human" });
  const other = await db.createTodo(p.id, "Another Do", { creator: "human" });
  const mine = await db.createSession("todo", todo.id, "Do", "do");
  const theirs = await db.createSession("todo", other.id, "Do", "do");
  const copy = async (nonce: string, holder: string) => {
    const row = await db.startEnvironmentDeploy(p.id, copyName(SHA, nonce), { namespace: "ns", sha: SHA, requestedBy: `copy for ${holder}`, holder });
    await db.updateEnvironment(row.id, { state: "deployed" });
    return row.name;
  };
  return { product: (await db.getProduct(p.id))!, ref: todo.ref, mine: mine.id, theirs: theirs.id, copy };
}

/** A stand-in for the copy's cell, which answers `answer` and keeps what it was asked. */
function cell(answer: () => Promise<Record<string, unknown>>) {
  const asked: string[] = [];
  return {
    asked,
    deps: {
      holds: notYours,
      logs: async (_p: unknown, env: string) => (asked.push(env), answer()),
      rules: async () => rules,
      people: async () => [],
    },
  };
}

const LINES = { logs: true, lines: [`2026-12-08T20:00:01Z afk-hub-1/afk starter wave told acme, key ${SECRET}`, "2026-12-08T20:00:02Z afk-hub-1/afk ready sweep idle"], cut: 0, scanFull: [], errors: [] };

describe("read_copy_log's reach and record (AFK-13434)", () => {
  it("reads a copy the session holds, and records how many lines came back, never a line", async () => {
    const w = await world();
    const env = await w.copy("0001", `session:${w.mine}`);
    const c = cell(async () => LINES);
    const got = await copyLog(w.product, { environment: env, pod: "afk-hub", grep: "starter wave" }, { sessionId: w.mine, ref: w.ref }, c.deps);
    expect(c.asked).toEqual([env]);
    expect(got.lines).toEqual(["2026-12-08T20:00:01Z afk-hub-1/afk starter wave told acme, key [redacted: fixture copy secret …e2b8]"]);
    const row = (await db.getToolCall(got.call))!;
    expect(row).toMatchObject({ tool: COPY_LOG_TOOL, step: env, state: "ok", args: { pod: "afk-hub", grep: "starter wave" }, output: "1 lines returned, 0 more matched, 0 withheld" });
    expect(JSON.stringify(row)).not.toContain("told acme");
  });

  it("refuses another session's copy, and integration, asks the cell nothing and records the refusal", async () => {
    const w = await world();
    const theirs = await w.copy("0002", `session:${w.theirs}`);
    const c = cell(async () => LINES);
    for (const env of [theirs, "integration"]) {
      await expect(copyLog(w.product, { environment: env }, { sessionId: w.mine, ref: w.ref }, c.deps)).rejects.toThrow(/not yours|no environment .* of yours/);
    }
    expect(c.asked).toEqual([]);
    const rows = (await db.listToolCalls(w.product.id)).filter((r) => r.tool === COPY_LOG_TOOL);
    expect(rows.map((r) => [r.step, r.state])).toEqual(expect.arrayContaining([[theirs, "refused"], ["integration", "refused"]]));
  });

  it("records a cell that couldn't be asked as failed, with its words redacted", async () => {
    const w = await world();
    const env = await w.copy("0003", `session:${w.mine}`);
    const c = cell(async () => Promise.reject(new Error(`the cell didn't answer within 60 s; it held ${SECRET}`)));
    const e = await copyLog(w.product, { environment: env }, { sessionId: w.mine, ref: w.ref }, c.deps).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/^read_copy_log: the cell didn't answer within 60 s; it held \[redacted: fixture copy secret …e2b8\] \(call /);
    const row = (await db.listToolCalls(w.product.id)).find((r) => r.tool === COPY_LOG_TOOL)!;
    expect(row).toMatchObject({ state: "failed", output: null });
    expect(row.reason).toBe("it could not be read: the cell didn't answer within 60 s; it held [redacted: fixture copy secret …e2b8]");
  });
});
