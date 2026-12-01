import http from "node:http";
import { mkdirSync } from "node:fs";
import { makeRules, redactValue } from "../redaction.ts";
import { gatewayRedactions } from "../pod-forwarder.ts";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL, type ResearchRequest, type RunnerBoot } from "../runner-protocol.ts";
import type { ResearchOutcome } from "./types.ts";
import { researchTurn, type ResearchTurnInput } from "./worker.ts";

/**
 * A research pod's runner (AFK-1007): booted as a session's runner is, from
 * its ticket, and then it serves its parent's research requests and nothing
 * else. It polls its inbox for the next, runs one research turn in an empty
 * directory of its own, and posts the outcome to its events, each through
 * the cell agent's forwarder. Its CLI runs in full bypass: its boundary is
 * the pod, which holds no data, and the gateway, which refuses it the hub.
 * On a Kiro account its boot names kiro-cli as its engine (AFK-7049), which
 * runs the turn in Claude Code's place, holding only the key's placeholder.
 *
 * Erasable TypeScript only, with `.ts` imports: the runner runs it with
 * node's own type stripping.
 */

const WORKSPACE = "/afk-disk/research";

function log(line: string): void {
  process.stderr.write(`[afk research ${new Date().toISOString()}] ${line}\n`);
}

function post(boot: RunnerBoot, route: string, body: unknown): Promise<{ status: number; body: string } | null> {
  const url = new URL(/*turbopackIgnore: true*/ `/api/runner/${boot.sessionId}/${route}`, boot.server);
  const data = JSON.stringify(body);
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        timeout: 60_000,
        headers: { authorization: `Bearer ${boot.token}`, [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL), "content-type": "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", () => resolve(null));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end(data);
  });
}

/** Serve research requests until the hub says this pod is over. */
export async function serveResearch(boot: RunnerBoot, runner: { afkTool?: ResearchTurnInput["afkTool"] } = {}): Promise<void> {
  const research = boot.research;
  if (!research) throw new Error("not a research pod's boot");
  mkdirSync(WORKSPACE, { recursive: true });
  // Its own tokens never leave in an answer: its gateway token is its runner's forwarder's (AFK-9773).
  const rules = makeRules([[boot.token, "afk research token"], ...gatewayRedactions(boot)]);
  const options = boot.options as { settings?: Record<string, unknown>; pathToClaudeCodeExecutable?: string };
  const engine = boot.engine?.kind === "kiro" ? boot.engine : null;
  log(`up: model ${research.model}${engine ? `, on kiro-cli in ${engine.region}` : ""}`);
  for (let wait = 500; ; ) {
    const reply = await post(boot, "inbox", { after: 0, replies: [] });
    if (reply?.status === 401) {
      log("the hub says this research pod is over");
      return;
    }
    if (!reply || reply.status >= 300) {
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 10_000);
      continue;
    }
    wait = 500;
    const request = (JSON.parse(reply.body) as { request: ResearchRequest | null }).request;
    if (!request) continue;
    log(`request ${request.id}`);
    let outcome: ResearchOutcome;
    try {
      outcome = await researchTurn({
        question: request.question,
        model: research.model,
        cwd: WORKSPACE,
        env: boot.env,
        permissionMode: "bypassPermissions",
        resume: request.resume,
        browser: research.browser ? { type: "stdio", command: research.browser.command, args: research.browser.args } : null,
        settings: options.settings as never,
        pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable,
        engine,
        afkTool: runner.afkTool,
      });
    } catch (e) {
      outcome = { answer: "", sources: [], fetches: [], transcript: [], costUsd: 0, modelUsage: null, cliSessionId: request.resume, error: (e as Error).message };
    }
    const { value } = redactValue(outcome, rules);
    for (let tries = 0; tries < 20; tries++) {
      const sent = await post(boot, "events", { requestId: request.id, outcome: value });
      if (sent?.status === 401) return;
      if (sent && sent.status < 300) break;
      await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** tries, 10_000)));
    }
  }
}
