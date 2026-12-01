/**
 * A turn on afk's scripted ACP agent (AFK-6742), as a Kiro session's runner
 * drives kiro-cli (`kiro-engine.ts`): the `result` it ends on, whose
 * `total_cost_usd` is the turn's credits at the account's price. The e2e
 * board's seed books it to the ledger, so Spend shows a Kiro seat's month
 * from what its agent reported.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { kiroQuery, type EngineProcess } from "../src/lib/kiro-engine";

const AGENT = path.resolve(import.meta.dirname, "../runner/kiro-scripted.mjs");

/** One scripted turn reporting `credits`, at `price` a credit: its `init` and its `result`. */
export async function scriptedKiroTurn(credits: number, price: number): Promise<{ init: Record<string, unknown>; result: Record<string, unknown> }> {
  const root = mkdtempSync(path.join(tmpdir(), "e2e-kiro-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  let sent = false;
  const prompt = {
    [Symbol.asyncIterator]: (): AsyncIterator<unknown> => ({
      next: () => {
        if (sent) return new Promise(() => {});
        sent = true;
        return Promise.resolve({ value: { type: "user", message: { role: "user", content: "Read the README." } }, done: false });
      },
    }),
  };
  const q = kiroQuery({
    prompt,
    options: {
      cwd,
      env: { HOME: home, PATH: process.env.PATH ?? "" },
      model: "claude-opus-5.5",
      effort: "high",
      systemPrompt: { append: `\`\`\`afk-script\n${JSON.stringify({ turns: [[{ say: "Read it." }, { credits }]] })}\n\`\`\`\n` },
      canUseTool: async () => ({ behavior: "allow" }),
    },
    engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: price },
    spawn: (_c: string, args: string[], o: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess,
  });
  let init: Record<string, unknown> | null = null;
  try {
    for await (const m of q) {
      const msg = m as Record<string, unknown>;
      if (msg.type === "system" && msg.subtype === "init") init = msg;
      if (msg.type === "result") return { init: init ?? {}, result: msg };
    }
    throw new Error("the scripted ACP agent ended its turn with no result");
  } finally {
    q.close();
    rmSync(root, { recursive: true, force: true });
  }
}
