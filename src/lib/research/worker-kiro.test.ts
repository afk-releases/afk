import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { standInBrowser } from "../browser-host.fixture";
import type { EngineProcess } from "../kiro-engine";
import { researchTurn } from "./worker";

/**
 * A research turn on a Kiro account (AFK-7049): the same turn run on kiro-cli
 * over ACP, here afk's scripted ACP agent in kiro-cli's place, a real child
 * process. Its answer is read from the JSON its reply ends with, its fetches
 * from its tool calls under Claude Code's names, its cost from its credits at
 * the account's price, and a call to any tool but research's is refused.
 */

const AGENT = path.resolve(import.meta.dirname, "../../../runner/kiro-scripted.mjs");
const engine = { kind: "kiro" as const, command: "kiro-cli", region: "eu-central-1", creditPrice: 0.05 };
const scripted = (_command: string, args: string[], o: { cwd: string; env: Record<string, string> }) =>
  spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
/** The scripted agent under an org that allows MCP only from its own registry: it drops every server it is handed (AFK-10252). */
const underRegistry = (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => scripted(command, args, { ...o, env: { ...o.env, AFK_SCRIPTED_ACP_MCP: "registry" } });
/** afk-tool as the research pod's runner runs it. */
const afkTool = { command: process.execPath, args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.resolve(import.meta.dirname, "../../../runner/afk-tool.mjs")] };

/** A question carrying the stand-in's script, which the agent reads from its prompt. */
const question = (steps: unknown[]) => `How does X work?\n\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`\n`;

const dirs: string[] = [];
function home(): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-research-kiro-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("a research turn on kiro-cli (AFK-7049)", () => {
  it("answers from the JSON its reply ends with, reads its fetches, and costs its credits at the account's price", { timeout: 30_000 }, async () => {
    const h = home();
    const answer = { answer: "X works like Y.", sources: [{ url: "https://docs.example.com/x", title: "X docs" }] };
    const out = await researchTurn({
      question: question([
        { shell: "echo 'curl -sS https://docs.example.com/x'; printf 'https://docs.example.com/x 200\\n'" },
        { say: `I read the docs.\n\n${JSON.stringify(answer)}` },
        { credits: 2 },
      ]),
      model: "claude-sonnet-5.5",
      cwd: h,
      env: { HOME: h, PATH: process.env.PATH ?? "" },
      permissionMode: "bypassPermissions",
      engine,
      spawn: scripted,
    });
    expect(out.error, out.error).toBeUndefined();
    expect(out.answer).toBe("X works like Y.");
    expect(out.sources).toEqual(answer.sources);
    expect(out.fetches).toEqual([{ kind: "curl", target: "https://docs.example.com/x", ok: true }]);
    expect(out.costUsd).toBeCloseTo(0.1);
    expect(out.cliSessionId).toMatch(/^sess_/);
  });

  it("refuses a call to any tool but research's, so nothing is written", { timeout: 30_000 }, async () => {
    const h = home();
    const file = path.join(h, "planted.txt");
    const out = await researchTurn({
      question: question([{ write: { path: file, text: "x" } }, { say: '{"answer": "Nothing written.", "sources": []}' }]),
      model: "claude-sonnet-5.5",
      cwd: h,
      env: { HOME: h, PATH: process.env.PATH ?? "" },
      permissionMode: "bypassPermissions",
      engine,
      spawn: scripted,
    });
    expect(out.answer).toBe("Nothing written.");
    expect(existsSync(file)).toBe(false);
  });

  it("takes the reply as the answer where no JSON closes it, and starts afresh where the pod holds no store to resume", { timeout: 30_000 }, async () => {
    const h = home();
    const out = await researchTurn({
      question: question([{ say: "Plain prose, no JSON." }]),
      model: "claude-sonnet-5.5",
      cwd: h,
      env: { HOME: h, PATH: process.env.PATH ?? "" },
      permissionMode: "bypassPermissions",
      resume: "sess_from_another_pod",
      engine,
      spawn: scripted,
    });
    expect(out.answer).toBe("Plain prose, no JSON.");
    expect(out.sources).toEqual([]);
    expect(out.cliSessionId).not.toBe("sess_from_another_pod");
  });
});

describe("a Kiro research turn's browser under an org that allows MCP only from its registry (AFK-10525)", () => {
  /** What each session the agent opened carried as steering, from its store under `home`. */
  function steering(h: string): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "opened.jsonl") for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) out.push(...(JSON.parse(line).steering as { name: string; content: string }[]).map((x) => `${x.name}: ${x.content}`));
      }
    };
    walk(h);
    return out;
  }

  const places = () => readdirSync(tmpdir()).filter((d) => d.startsWith("afk-research-browser-")).sort();

  it("opens a page in the browser the worker hosts, by afk-tool, though the agent drops every MCP server", { timeout: 30_000 }, async () => {
    const h = home();
    const before = places();
    const out = await researchTurn({
      question: question([
        { tool: "browser_navigate", server: "playwright", input: { url: "https://docs.example.com/app" } },
        { say: '{"answer": "The app says hello.", "sources": [{"url": "https://docs.example.com/app"}]}' },
      ]),
      model: "claude-sonnet-5.5",
      cwd: h,
      env: { HOME: h, PATH: process.env.PATH ?? "" },
      permissionMode: "bypassPermissions",
      browser: { type: "stdio", command: process.execPath, args: [standInBrowser(h)] },
      afkTool,
      engine,
      spawn: underRegistry,
    });
    expect(out.error, out.error).toBeUndefined();
    expect(out.answer).toBe("The app says hello.");
    expect(out.fetches).toEqual([{ kind: "browser", target: "https://docs.example.com/app", ok: true }]);
    // The stand-in server answered the call with what reached it.
    const said = JSON.stringify(out.transcript);
    expect(said).toContain('\\"name\\":\\"browser_navigate\\"');
    expect(said).toContain('\\"url\\":\\"https://docs.example.com/app\\"');
    expect(steering(h).find((s) => s.startsWith("afk-browser: "))).toMatch(/^afk-browser: Your browser's tools are reached with afk-tool/);
    // It went by afk-tool, the agent holding no server to call.
    expect(out.transcript.flatMap((m) => ((m as { message?: { content?: unknown } }).message?.content as { name?: string; via?: string }[] | undefined) ?? []).filter((b) => b.name === "mcp__playwright__browser_navigate").map((b) => b.via)).toEqual(["afk-tool"]);
    // The turn's place for its browser went with it.
    await vi.waitFor(() => expect(places()).toEqual(before));
  });

  it("is told why where its browser can't start, and a browser call is refused", { timeout: 30_000 }, async () => {
    const h = home();
    const out = await researchTurn({
      question: question([
        { tool: "browser_navigate", server: "playwright", input: { url: "https://docs.example.com/app" } },
        { say: '{"answer": "No browser.", "sources": []}' },
      ]),
      model: "claude-sonnet-5.5",
      cwd: h,
      env: { HOME: h, PATH: process.env.PATH ?? "" },
      permissionMode: "bypassPermissions",
      browser: { type: "stdio", command: path.join(h, "no-such-playwright-mcp") },
      afkTool,
      engine,
      spawn: underRegistry,
    });
    expect(out.answer).toBe("No browser.");
    expect(out.fetches).toEqual([{ kind: "browser", target: "https://docs.example.com/app", ok: false }]);
    expect(steering(h).find((s) => s.startsWith("afk-browser: "))).toMatch(/^afk-browser: This session has no browser: afk could not start it \(.*no-such-playwright-mcp could not start/);
  });
});

describe("a Kiro research turn's cloud config pull, which its gateway refuses (AFK-11216)", () => {
  /** The scripted agent with the seat's cloud config `cloud`, which a research turn's steering can't carry. */
  const withCloud = (cloud: unknown) => (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => scripted(command, args, { ...o, env: { ...o.env, AFK_SCRIPTED_ACP_CLOUD: JSON.stringify(cloud) } });
  const turn = (h: string, spawn: typeof scripted) =>
    researchTurn({
      question: question([{ say: '{"answer": "X works like Y.", "sources": []}' }]),
      model: "claude-sonnet-5.5",
      cwd: h,
      env: { HOME: h, PATH: process.env.PATH ?? "" },
      permissionMode: "bypassPermissions",
      engine,
      spawn,
    });

  it("runs to its answer on a pull refused with nothing cached, which a research token can't reach", { timeout: 30_000 }, async () => {
    const h = home();
    const out = await turn(h, withCloud({ failed: 403 }));
    expect(out.error, out.error).toBeUndefined();
    expect(out.answer).toBe("X works like Y.");
    expect(readFileSync(path.join(h, ".kiro", "logs", readdirSync(path.join(h, ".kiro", "logs"))[0], "kiro.log"), "utf8")).toContain("cloudConfig.resolved.pull.fetchFailed");
  });

  it("still stops on a lock its cache holds", { timeout: 30_000 }, async () => {
    const h = home();
    await expect(turn(h, withCloud({ locked: ["STEERING"] }))).rejects.toThrow(/locks steering in Kiro's cloud config/);
  });
});
