import { siemQueue } from "./siem";
import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { refuseUnmanagedById } from "./unmanaged";
import type { DeclaredTool, DeclaredToolSpec, ToolCall, ToolCallState } from "../domain/declared-tools";
import type { Actor } from "../domain/jobs";

/**
 * Who a declaration's write rests on (AFK-13479), as `tool_writes` records
 * it: the calling session, and, where it was written on an amendment's
 * Accept, the amendment and the person whose Accept it was. Each is null
 * where none applies, as on a write afk makes itself.
 */
export interface ToolWriter {
  sessionId?: string | null;
  amendmentId?: string | null;
  person?: Actor | null;
}

export interface DeclaredToolRow {
  id: string;
  product_id: string;
  name: string;
  spec: string;
  created_at: string;
  updated_at: string;
}

export interface ToolCallRow {
  id: string;
  product_id: string;
  tool: string;
  step: string;
  args: string;
  command: string;
  session_id: string | null;
  job: string | null;
  state: ToolCallState;
  reason: string | null;
  exit_code: number | null;
  output: string | null;
  started_at: string;
  ended_at: string | null;
}

export const toDeclaredTool = (r: DeclaredToolRow): DeclaredTool => ({
  id: r.id,
  productId: r.product_id,
  name: r.name,
  spec: JSON.parse(r.spec) as DeclaredToolSpec,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const toToolCall = (r: ToolCallRow): ToolCall => ({
  id: r.id,
  productId: r.product_id,
  tool: r.tool,
  step: r.step,
  args: JSON.parse(r.args) as ToolCall["args"],
  command: JSON.parse(r.command) as string[],
  sessionId: r.session_id,
  job: r.job,
  state: r.state,
  reason: r.reason,
  exitCode: r.exit_code,
  output: r.output,
  startedAt: r.started_at,
  endedAt: r.ended_at,
});

/** What a call writes as it is made: who, what, and where it stands. A call that ends here (refused, stored) carries its `endedAt`. */
export interface NewToolCall {
  productId: string;
  tool: string;
  step: string;
  args: ToolCall["args"];
  command: string[];
  sessionId: string | null;
  job: string | null;
  state: ToolCallState;
  reason?: string | null;
  output?: string | null;
}

/** How a call ends: its state, exit code and the output as keptOutput keeps it. */
export interface ToolCallEnd {
  state: Exclude<ToolCallState, "running">;
  exitCode: number | null;
  output: string | null;
  reason?: string | null;
}

const now = () => new Date().toISOString();

const SETTLED: ToolCallState[] = ["refused", "stored", "declined", "ok", "failed"];

/**
 * Declared tools and their calls (AFK-991). A tool is one row per product
 * and name, written only once the user has accepted it on a card. A call is
 * one row per attempt, whatever came of it.
 */
export function makeTools(db: PgDb) {
  const siem = siemQueue(db);
  const toolRow = async (productId: string, name: string) =>
    (await db.prepare("SELECT * FROM declared_tools WHERE product_id = ? AND name = ?").get(productId, name)) as DeclaredToolRow | undefined;
  const callRow = async (id: string) => (await db.prepare("SELECT * FROM tool_calls WHERE id = ?").get(id)) as ToolCallRow | undefined;
  // Every set, change and removal of a declaration (AFK-13479), with what it rests on, timed on the store's clock, as an amendment's Accept is.
  const recordWrite = async (productId: string, name: string, action: "set" | "remove", by: ToolWriter) =>
    await db
      .prepare(
        `INSERT INTO tool_writes (id, product_id, name, action, at, session_id, amendment_id, person_id, person_name)
         VALUES (?, ?, ?, ?, statement_timestamp(), ?, ?, ?, ?)`,
      )
      .run(randomUUID(), productId, name, action, by.sessionId ?? null, by.amendmentId ?? null, by.person?.id ?? null, by.person?.name ?? null);
  // The write itself, in a transaction its caller holds, recorded as it is made.
  const writeDeclared = async (productId: string, name: string, spec: DeclaredToolSpec, by: ToolWriter): Promise<DeclaredTool> => {
    const at = now();
    await recordWrite(productId, name, "set", by);
    const prior = await toolRow(productId, name);
    if (prior) await db.prepare("UPDATE declared_tools SET spec = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(spec), at, prior.id);
    else {
      await db.prepare("INSERT INTO declared_tools (id, product_id, name, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        randomUUID(), productId, name, JSON.stringify(spec), at, at,
      );
    }
    return toDeclaredTool((await toolRow(productId, name))!);
  };
  /** Whether a declaration of this name was set, changed or removed on the product at or after `since` (AFK-13479): a write in the Accept's own millisecond counts. */
  const writtenSince = async (productId: string, name: string, since: string): Promise<boolean> =>
    (await db.prepare("SELECT 1 FROM tool_writes WHERE product_id = ? AND name = ? AND at >= ?::timestamptz LIMIT 1").get(productId, name, since)) !== undefined;
  return {
    async getDeclaredTool(productId: string, name: string): Promise<DeclaredTool | null> {
      const r = await toolRow(productId, name);
      return r ? toDeclaredTool(r) : null;
    },

    async listDeclaredTools(productId: string): Promise<DeclaredTool[]> {
      return ((await db.prepare("SELECT * FROM declared_tools WHERE product_id = ? ORDER BY name").all(productId)) as DeclaredToolRow[]).map(toDeclaredTool);
    },

    /** Every product's declared tools, by product then name, in one statement: what asks who names a delivery secret (AFK-8310). */
    async listAllDeclaredTools(): Promise<DeclaredTool[]> {
      return ((await db.prepare("SELECT * FROM declared_tools ORDER BY product_id, name").all()) as DeclaredToolRow[]).map(toDeclaredTool);
    },

    async putDeclaredTool(productId: string, name: string, spec: DeclaredToolSpec, by: ToolWriter = {}): Promise<DeclaredTool> {
      await refuseUnmanagedById(db, productId, "runs a tool in a workload of it");
      return await db.transaction(() => writeDeclared(productId, name, spec, by))();
    },

    /**
     * Write a declaration on an amendment's Accept (AFK-13479) only where no
     * declaration of the name was written at or after `since`, the Accept,
     * read again in the write's own transaction, which no other write of a
     * declaration can interleave: null, writing nothing, where one was.
     */
    async putDeclaredToolUnwrittenSince(productId: string, name: string, spec: DeclaredToolSpec, by: ToolWriter & { since: string }): Promise<DeclaredTool | null> {
      await refuseUnmanagedById(db, productId, "runs a tool in a workload of it");
      return await db.transaction(async () => ((await writtenSince(productId, name, by.since)) ? null : await writeDeclared(productId, name, spec, by)))();
    },

    async removeDeclaredTool(productId: string, name: string, by: ToolWriter = {}): Promise<boolean> {
      return await db.transaction(async () => {
        if ((await db.prepare("DELETE FROM declared_tools WHERE product_id = ? AND name = ?").run(productId, name)).changes === 0) return false;
        await recordWrite(productId, name, "remove", by);
        return true;
      })();
    },

    toolWrittenSince: writtenSince,

    async recordToolCall(input: NewToolCall): Promise<ToolCall> {
      const id = randomUUID();
      const at = now();
      await db.prepare(
        `INSERT INTO tool_calls (id, product_id, tool, step, args, command, session_id, job, state, reason, output, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, input.productId, input.tool, input.step, JSON.stringify(input.args), JSON.stringify(input.command),
        input.sessionId, input.job, input.state, input.reason ?? null, input.output ?? null, at,
        SETTLED.includes(input.state) ? at : null,
      );
      const call = toToolCall((await callRow(id))!);
      if (SETTLED.includes(input.state)) await siem({ stream: "declared_tool", sessionId: call.sessionId, productId: call.productId, record: { ...call } });
      return call;
    },

    async finishToolCall(id: string, end: ToolCallEnd): Promise<ToolCall | null> {
      const r = await callRow(id);
      if (!r) return null;
      await db.prepare("UPDATE tool_calls SET state = ?, exit_code = ?, output = ?, reason = ?, ended_at = ? WHERE id = ?").run(
        end.state, end.exitCode, end.output, end.reason !== undefined ? end.reason : r.reason, now(), id,
      );
      const call = toToolCall((await callRow(id))!);
      // A declared tool's call, once it has ended (AFK-1061).
      await siem({ stream: "declared_tool", sessionId: call.sessionId, productId: call.productId, record: { ...call } });
      return call;
    },

    async getToolCall(id: string): Promise<ToolCall | null> {
      const r = await callRow(id);
      return r ? toToolCall(r) : null;
    },

    /**
     * Newest first. `step`, `state` and `endedSince` (ended at or after)
     * narrow the read to the calls a gate or a hold judges (AFK-8983), so
     * the call it wants is never past `limit` behind calls it doesn't, and
     * a read whose query names only the calls it judges takes `limit: null`.
     */
    async listToolCalls(productId: string, opts: { tool?: string; step?: string; state?: ToolCallState; endedSince?: string; limit?: number | null; beforeId?: string } = {}): Promise<ToolCall[]> {
      const where = ["product_id = ?"];
      const args: unknown[] = [productId];
      // A page past an earlier answer's last call, in the list's own order (AFK-8984).
      if (opts.beforeId) where.push("(started_at, seq) < (SELECT started_at, seq FROM tool_calls WHERE id = ?)"), args.push(opts.beforeId);
      if (opts.tool) where.push("tool = ?"), args.push(opts.tool);
      if (opts.step) where.push("step = ?"), args.push(opts.step);
      if (opts.state) where.push("state = ?"), args.push(opts.state);
      if (opts.endedSince) where.push("ended_at >= ?"), args.push(opts.endedSince);
      const rows = (await db.prepare(`SELECT * FROM tool_calls WHERE ${where.join(" AND ")} ORDER BY started_at DESC, seq DESC LIMIT ?`).all(...args, opts.limit === undefined ? 20 : opts.limit)) as ToolCallRow[];
      return rows.map(toToolCall);
    },

    async interruptToolCalls(): Promise<number> {
      return (
        await db
          .prepare("UPDATE tool_calls SET state = 'interrupted', reason = 'afk restarted while it ran; how it ended is not known', ended_at = ? WHERE state = 'running'")
          .run(now())
      ).changes;
    },
  };
}
