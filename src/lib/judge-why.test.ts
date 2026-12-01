import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";
import type { EngineProcess } from "./kiro-engine";

/*
 * AFK-9497: a judge whose one-turn call fails before it answers says it
 * could not be asked and names why, on Kiro and on Claude Code, while "gave
 * no verdict" stays for an answer with no verdict line; every other one-turn
 * caller still gets null. The Agent SDK is played; Kiro's calls are real.
 */

const sdk = vi.hoisted(() => ({ messages: [] as unknown[], throws: null as Error | null }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    close: () => {},
    async *[Symbol.asyncIterator]() {
      if (sdk.throws) throw sdk.throws;
      for (const m of sdk.messages) yield m;
    },
  }),
}));
vi.mock("./shell-env", async (real) => ({
  ...(await real<typeof import("./shell-env")>()),
  minimalLaunchReady: async () => ({ env: { PATH: process.env.PATH ?? "", DISABLE_TELEMETRY: "1" }, settings: {} }),
}));

const { judgeOn } = await import("./guardrails/research-check");
const { checkResearchRequest } = await import("./guardrails/research-check");
const { judgeUpstream, upstreamJudgeOn } = await import("./upstream/judge");
const { judgeNarrowing, narrowingJudgeOn } = await import("./narrowing");
const { oneTurn, oneTurnOrWhy } = await import("./one-turn");
const { makeRules } = await import("./redaction");

const rules = makeRules([]);

afterEach(() => {
  sdk.messages = [];
  sdk.throws = null;
});

/** An account holding `secret` in a file of its own, as Add stores one. */
function anAccount(provider: Account["provider"], secret: Record<string, string>, providerSettings: Account["providerSettings"] = {}): Account {
  const tokenPath = path.join(mkdtempSync(path.join(tmpdir(), "afk-judge-why-")), "secret.json");
  writeFileSync(tokenPath, JSON.stringify(secret), { mode: 0o600 });
  return {
    id: `judge-why-${path.basename(path.dirname(tokenPath))}`,
    name: "Northwind seat",
    provider,
    tokenPath,
    providerSettings,
    modelMap: { sonnet: "claude-sonnet-5.5" },
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: "2026-11-23T00:00:00.000Z",
  } as Account;
}

/** A Kiro account holding a sign-in that waits for a holder, so its call can't get an access token (AFK-8031). */
const signIn = () =>
  anAccount("kiro", { signIn: "true", clientId: "c", clientSecret: "s", refreshToken: "aorStandinXfixture", idcRegion: "eu-west-2", startUrl: "https://northwind.awsapps.com/start", profileArn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/NORTHWIND" }, { region: "eu-central-1", signIn: { startUrl: "https://northwind.awsapps.com/start", idcRegion: "eu-west-2", profileName: "dev", by: "person-1", at: "2026-11-23T00:00:00.000Z" } } as Account["providerSettings"]);
/** A Kiro account holding a key. */
const kiroKey = () => anAccount("kiro", { apiKey: `ksk_fixture_${Math.random().toString(36).slice(2)}` }, { region: "eu-central-1" });
/** An Anthropic API-key account. */
const claudeKey = (key: string) => anAccount("anthropic", { apiKey: key });

/** A kiro-cli that starts and says nothing, initialize included. */
const silent = (_command: string, _args: string[], o: { cwd: string; env: Record<string, string> }) =>
  spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1e9)"], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;

const reasonOf = (r: unknown) => (r as { reason: string }).reason;

describe("a research refusal whose judge's call failed (AFK-9497)", () => {
  it("names a Kiro sign-in that waits for its holder", async () => {
    const r = await checkResearchRequest("What is the latest Python version?", rules, judgeOn(signIn()), () => {});
    expect(r).toMatchObject({ ok: false, stage: "judge" });
    expect(reasonOf(r)).toBe("afk's judge could not be asked (Northwind seat waits for a holder to sign in), so the request was not sent");
  });

  it("names a Kiro call that ended without a result, closed at its bound", async () => {
    const ask = judgeOn(kiroKey(), undefined, undefined, undefined, undefined, { spawn: silent, boundMs: 1_500 });
    const r = await checkResearchRequest("What is the latest Python version?", rules, ask, () => {});
    expect(reasonOf(r)).toBe("afk's judge could not be asked (kiro-cli gave no result within the call's bound of 1500 ms), so the request was not sent");
  }, 30_000);

  it("names a Claude Code call that ended in an error result", async () => {
    sdk.messages = [{ type: "result", subtype: "error_during_execution", total_cost_usd: 0.001 }];
    const costs: number[] = [];
    const r = await checkResearchRequest("What is the latest Python version?", rules, judgeOn(claudeKey("sk-ant-fixture-0000000000")), (c) => costs.push(c.cumUsd));
    expect(reasonOf(r)).toBe("afk's judge could not be asked (Claude Code's turn ended error_during_execution), so the request was not sent");
    expect(costs).toEqual([0.001]);
  });

  it("says it gave no verdict only where the judge answered and its last line is no verdict", async () => {
    sdk.messages = [{ type: "result", subtype: "success", result: "Looks like a public question to me.", total_cost_usd: 0.001 }];
    const r = await checkResearchRequest("What is the latest Python version?", rules, judgeOn(claudeKey("sk-ant-fixture-0000000000")), () => {});
    expect(reasonOf(r)).toBe("afk's judge gave no verdict, so the request was not sent");
  });

  it("takes the account's key out of a failure's message that echoes it, and any long value of the call's environment", async () => {
    const key = "sk-ant-fixture-echoed-1111111111";
    sdk.throws = new Error(`401 from the API for ${key} on PATH ${process.env.PATH}`);
    const r = await checkResearchRequest("What is the latest Python version?", rules, judgeOn(claudeKey(key)), () => {});
    expect(reasonOf(r)).toMatch(/^afk's judge could not be asked \(401 from the API for \[a secret\] on PATH \[a secret\]\), so the request was not sent$/);
    expect(reasonOf(r)).not.toContain(key);
  });

  it("takes a Kiro key out of a turn's error that echoes it", async () => {
    const account = kiroKey();
    const key = JSON.parse((await import("node:fs")).readFileSync(account.tokenPath, "utf8")).apiKey as string;
    const echoes = (_command: string, args: string[], o: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, ["-e", `throw new Error(${JSON.stringify(`bad key ${key}`)})`], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
    const outcome = await oneTurnOrWhy({ call: "research-judge", prompt: "x", rubric: "y", model: "sonnet", account }, { spawn: echoes, boundMs: 5_000 });
    expect("why" in outcome && outcome.why).toBeTruthy();
    expect(JSON.stringify(outcome)).not.toContain(key);
  }, 30_000);
});

describe("the upstream and narrowing judges' words for a failed call (AFK-9497)", () => {
  it("names the cause where filing upstream's judge could not be asked", async () => {
    const r = await judgeUpstream("## What to file\nBugs.", "issue", "A bug", "It breaks.", upstreamJudgeOn(signIn()), () => {});
    expect(r).toEqual({ ok: false, section: null, reason: "afk's judge could not be asked (Northwind seat waits for a holder to sign in)." });
  });

  it("names the cause where a narrowing's judge could not be asked", async () => {
    sdk.messages = [{ type: "result", subtype: "error_max_turns", total_cost_usd: 0 }];
    const standard = "## Secrets\n\n- Never in logs.\n- Never in a file.\n";
    const r = await judgeNarrowing(standard, { oldString: "- Never in a file.", newString: "- Never in a file, nor a URL." }, narrowingJudgeOn(claudeKey("sk-ant-fixture-0000000000")), () => {});
    expect(r).toEqual({ narrows: false, why: "afk's judge could not be asked (Claude Code's turn ended error_max_turns)." });
  });
});

describe("every other one-turn caller's failed call (AFK-9497)", () => {
  it("still gets null, on Kiro and on Claude Code", async () => {
    expect(await oneTurn({ call: "todo-kind", prompt: "x", rubric: "y", model: "sonnet", account: signIn() })).toBeNull();
    sdk.messages = [{ type: "result", subtype: "error_during_execution", total_cost_usd: 0 }];
    for (const call of ["todo-waits", "question-kind", "rest-verdict", "peer-verdict", "subject-form"] as const) {
      expect(await oneTurn({ call, prompt: "x", rubric: "y", model: "sonnet", account: claudeKey("sk-ant-fixture-0000000000") })).toBeNull();
    }
  });
});
