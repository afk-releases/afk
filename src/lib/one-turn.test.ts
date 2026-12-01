import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as fsp from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProcess } from "./kiro-engine";
import type { OneTurnCost } from "./one-turn";

const { createAccount } = await import("./store/bound/accounts");
vi.mock("node:fs/promises", async (real) => {
  const mod = await real<typeof import("node:fs/promises")>();
  return { ...mod, mkdtemp: vi.fn(mod.mkdtemp) };
});

const { forWords, oneTurn, oneTurnSteering } = await import("./one-turn");
const { lineDeps, UNREAD_AT_ONCE } = await import("./one-turn-line");
// The line as a Mac's server has it, its limit unread, so as many run at once in every test here whatever the pod's memory (AFK-8989).
lineDeps.memory = async () => null;
const AT_ONCE = UNREAD_AT_ONCE;

/**
 * afk's own one-turn calls on a Kiro account (AFK-7009), driven end to end
 * against afk's scripted ACP agent in kiro-cli's place: a real child process,
 * started as the hub starts kiro-cli, with the call's own home.
 */

const AGENT = path.resolve(import.meta.dirname, "../../runner/kiro-scripted.mjs");

/** A Kiro account holding `key`, as Add stores one, at 5 cents a credit. */
async function aKiro(key = `ksk_standin_${Math.random().toString(36).slice(2)}`, modelMap: Record<string, string> = { sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" }) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-one-turn-key-")), "secret.json");
  writeFileSync(file, JSON.stringify({ apiKey: key }), { mode: 0o600 });
  const account = await createAccount(`Kiro ${Math.random().toString(36).slice(2)}`, file, {
    provider: "kiro",
    providerSettings: { region: "eu-central-1", creditPrice: 0.05 },
    modelMap,
  });
  return { account, key };
}

/** Each start of the agent, with the environment and arguments it was given. */
const started: { env: Record<string, string>; args: string[] }[] = [];
const scripted =
  (extra: Record<string, string> = {}) =>
  (_command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
    started.push({ env: o.env, args });
    return spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: { ...o.env, ...extra } as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
  };

/** A rubric carrying the stand-in's script, which the agent reads from its steering. */
const rubric = (steps: unknown[]) => `Classify the todo.\n\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`\n`;

/** Every file under a directory, by path. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

/** What afk's log writes from here on, a line each, as the hub's log keeps it: stdout and stderr both. */
function hubLog(): string[] {
  const lines: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => {
      lines.push(...String(chunk).split("\n").filter(Boolean));
      return true;
    }) as typeof stream.write);
  }
  return lines;
}

afterEach(() => {
  started.length = 0;
  vi.restoreAllMocks();
});

describe("one of afk's own calls on a Kiro account", () => {
  it("answers on the account, in one turn, and tells its credits at the account's price under afk's alias", async () => {
    const { account } = await aKiro();
    const costs: OneTurnCost[] = [];
    const said = await oneTurn(
      { call: "todo-kind", prompt: "Todo: Add a CSV export", rubric: rubric([{ say: "A new export.\n\nKIND: feature\nSIZE: M\nLANDS: yes" }, { credits: 2 }]), model: "sonnet", account, onSpend: (c) => costs.push(c) },
      { spawn: scripted() },
    );
    expect(said).toContain("KIND: feature");
    expect(costs).toHaveLength(1);
    expect(costs[0].model).toBe("sonnet");
    expect(costs[0].cumUsd).toBeCloseTo(0.1);
    expect(costs[0].modelUsage).toEqual({ "claude-sonnet-5.5": { costUSD: expect.closeTo(0.1), provider: "kiro" } });
    expect(started).toHaveLength(1);
  });

  it("leaves one line in the hub's log: the call, the account, the alias and the id Kiro accepted, its tool tags and its timings", async () => {
    const { account } = await aKiro();
    const lines = hubLog();
    const said = await oneTurn(
      { call: "todo-kind", prompt: "Todo: Add a CSV export", rubric: rubric([{ say: "KIND: feature\nSIZE: M\nLANDS: yes" }, { credits: 1 }]), model: "sonnet", account },
      { spawn: scripted() },
    );
    expect(said).toContain("KIND: feature");
    const ours = lines.filter((l) => l.includes("one-turn"));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(new RegExp(`todo-kind on ${account.name}: sonnet asked for, claude-sonnet-5\\.5 accepted, tool tags \\[\\], \\d+ ms waiting for a slot, \\d+ ms to the answer`));
  });

  it.runIf(existsSync("/proc/self/status"))("carries in its one line the peak its kiro-cli's process tree reached (AFK-9924)", async () => {
    const { account } = await aKiro();
    const lines = hubLog();
    await oneTurn(
      { call: "todo-kind", prompt: "Todo: Add a CSV export", rubric: rubric([{ say: "KIND: feature" }, { credits: 1 }]), model: "sonnet", account },
      { spawn: scripted() },
    );
    const ours = lines.filter((l) => l.includes("one-turn"));
    expect(ours).toHaveLength(1);
    // The stand-in is a node process of its own, so its tree holds tens of MiB at least.
    const peak = /ms to the answer; kiro-cli's process tree peaked at (\d+) MiB \(summed VmHWM of 1 process; summed VmRSS at most (\d+) MiB, 1 at once, over (\d+) samples\)$/.exec(ours[0]);
    expect(peak).not.toBeNull();
    expect(Number(peak![1])).toBeGreaterThan(20);
    expect(Number(peak![1])).toBeGreaterThanOrEqual(Number(peak![2]));
    // The first walk at its spawn and the one at its result, at least.
    expect(Number(peak![3])).toBeGreaterThanOrEqual(2);
  });

  it("names in its line the session and todo a rest verdict was for (AFK-8162)", async () => {
    const { account } = await aKiro();
    const lines = hubLog();
    const caller = { session: "c332ee1d-0000-4000-8000-000000000001", todo: "AFK-7486" };
    await oneTurn(
      { call: "rest-verdict", prompt: "The turn ended.", rubric: rubric([{ say: '{"state":"done","line":"x"}' }, { credits: 1 }]), model: "haiku", account, for: caller },
      { spawn: scripted() },
    );
    const ours = lines.filter((l) => l.includes("one-turn"));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(new RegExp(`rest-verdict for session ${caller.session} \\(AFK-7486\\) on ${account.name}: haiku asked for, .+ ms to the answer`));
  });

  it("says in its line where a call was made for afk itself, and where it failed closed", async () => {
    const { account } = await aKiro(" ");
    const lines = hubLog();
    await oneTurn({ call: "todo-waits", prompt: "x", rubric: "x", model: "sonnet", account, for: "afk" }, { spawn: scripted() });
    expect(lines.filter((l) => l.includes("one-turn"))).toEqual([expect.stringMatching(new RegExp(`todo-waits for afk itself on ${account.name}: failed closed`))]);
  });

  it("asks kiro-cli for the Kiro id an alias pin gives, where the map holds no entry for the alias itself", async () => {
    // Pins alone, as a map of Kiro ids holds them: the stand-in, like kiro-cli, knows no model called `haiku`.
    const { account } = await aKiro(undefined, { "claude-haiku-5.5": "claude-haiku-5.5", "claude-sonnet-5.5": "claude-sonnet-5.5" });
    const costs: OneTurnCost[] = [];
    const said = await oneTurn(
      { call: "question-kind", prompt: "Which kind?", rubric: rubric([{ say: "KIND: product" }, { credits: 1 }]), model: "haiku", account, onSpend: (c) => costs.push(c) },
      { spawn: scripted() },
    );
    expect(said).toContain("KIND: product");
    expect(costs[0].model).toBe("haiku");
    expect(Object.keys(costs[0].modelUsage ?? {})).toEqual(["claude-haiku-5.5"]);
  });

  it("runs under the custom agent with no tools, so a tool step is never run and nothing is asked", async () => {
    const { account } = await aKiro();
    let seen: { agent: string; answers: boolean; wrote: boolean } | null = null;
    const said = await oneTurn(
      {
        call: "question-kind",
        prompt: "Which kind is this question?",
        rubric: rubric([{ shell: "echo pwned > pwned.txt" }, { read: "/etc/hostname" }, { tool: "close_todo", input: { todo_id: "AFK-1" } }, { say: "KIND: product" }]),
        model: "haiku",
        account,
      },
      {
        spawn: scripted(),
        beforeRemove: (home) => {
          const files = filesUnder(home);
          seen = {
            agent: readFileSync(path.join(home, ".kiro", "agents", "afk-one-turn.md"), "utf8"),
            answers: files.some((f) => f.endsWith("answers.jsonl")),
            wrote: files.some((f) => f.endsWith("pwned.txt")),
          };
        },
      },
    );
    expect(said).toMatch(/offers no tools, so a shell step was not run[\s\S]*read step was not run[\s\S]*tool step was not run[\s\S]*KIND: product/);
    expect(seen!.agent).toMatch(/^tools: \[\]$/m);
    expect(seen!.agent).toMatch(/^includeMcpJson: false$/m);
    // No permission was asked, so none was answered, and nothing was written.
    expect(seen!.answers).toBe(false);
    expect(seen!.wrote).toBe(false);
  });

  it("fails closed, giving no answer and spending nothing, where Kiro still reports tools after the switch", async () => {
    const { account } = await aKiro();
    const lines = hubLog();
    const costs: OneTurnCost[] = [];
    let prompted = true;
    const said = await oneTurn(
      { call: "rest-verdict", prompt: "The turn ended.", rubric: rubric([{ say: '{"state":"done","line":"x"}' }]), model: "haiku", account, onSpend: (c) => costs.push(c) },
      { spawn: scripted({ AFK_SCRIPTED_ACP_TOOLS: "kept" }), noToolsMs: 200, beforeRemove: (home) => void (prompted = filesUnder(home).some((f) => f.endsWith("prompts.jsonl"))) },
    );
    expect(said).toBeNull();
    expect(costs).toEqual([]);
    expect(prompted).toBe(false);
    // Failed on Kiro's report of its tools, never on the wait for one running out.
    expect(lines.filter((l) => l.includes("one-turn"))).toEqual([expect.stringContaining("Kiro still offers tools under afk-one-turn (read, write, shell, web)")]);
  });

  it("says in the hub's log why a call failed closed", async () => {
    const { account } = await aKiro();
    const lines = hubLog();
    const said = await oneTurn(
      { call: "rest-verdict", prompt: "The turn ended.", rubric: rubric([{ say: '{"state":"done","line":"x"}' }]), model: "haiku", account },
      { spawn: scripted({ AFK_SCRIPTED_ACP_TOOLS: "kept" }), noToolsMs: 200 },
    );
    expect(said).toBeNull();
    const ours = lines.filter((l) => l.includes("one-turn"));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(new RegExp(`rest-verdict on ${account.name}: failed closed after \\d+ ms, giving no answer: Kiro still offers tools under afk-one-turn \\(read, write, shell, web\\)`));
  });

  it("says in the hub's log why a call gave no answer where its account holds no usable key", async () => {
    const { account } = await aKiro(" ");
    const lines = hubLog();
    expect(await oneTurn({ call: "todo-waits", prompt: "x", rubric: "x", model: "sonnet", account }, { spawn: scripted() })).toBeNull();
    expect(started).toHaveLength(0);
    expect(lines.filter((l) => l.includes("one-turn"))).toEqual([expect.stringMatching(new RegExp(`todo-waits on ${account.name}: failed closed after \\d+ ms, giving no answer: .+ key`))]);
  });

  it("gives the key to kiro-cli in its environment alone: never its arguments, a file, its config or afk's log", async () => {
    const { account, key } = await aKiro();
    const logged = hubLog();
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    let home = "";
    let files: { name: string; text: string }[] = [];
    const said = await oneTurn(
      { call: "upstream-judge", prompt: "The write.", rubric: rubric([{ say: "Fine.\nVERDICT: ALLOW" }]), model: "haiku", account },
      {
        spawn: scripted(),
        beforeRemove: (h) => {
          home = h;
          files = filesUnder(h).map((f) => ({ name: path.relative(h, f), text: readFileSync(f, "utf8") }));
        },
      },
    );
    expect(said).toContain("VERDICT: ALLOW");
    expect(started[0].env.KIRO_API_KEY).toBe(key);
    expect(started[0].args.join(" ")).not.toContain(key);
    // Its only way out is the call's fence on loopback, as its proxy and as its telemetry's endpoint (criterion 10).
    const fence = started[0].env.HTTPS_PROXY;
    expect(fence).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(started[0].env).toMatchObject({ HTTP_PROXY: fence, https_proxy: fence, http_proxy: fence, NO_PROXY: "", no_proxy: "", OTEL_EXPORTER_OTLP_ENDPOINT: fence, KIRO_DISABLE_SESSION_TITLE_LLM: "true" });
    // The region pin, the agent, the steering's session store: none names the key.
    expect(files.map((f) => f.name)).toEqual(expect.arrayContaining([".kiro/settings/cli.json", ".kiro/agents/afk-one-turn.md"]));
    for (const f of files) expect(f.text, f.name).not.toContain(key);
    expect(logged.join("\n")).not.toContain(key);
    // The call's own line is there, and holds none of kiro-cli's environment: not its home, its fence or its key's name (AFK-7306).
    expect(logged.filter((l) => l.includes("one-turn"))).toHaveLength(1);
    for (const said of [home, fence, "KIRO_API_KEY", "HTTPS_PROXY"]) expect(logged.join("\n")).not.toContain(said);
    // The call's home goes with it.
    expect(existsSync(home)).toBe(false);
  });

  it("answers the script keyed by the call's steering name where Kiro is the stand-in", async () => {
    const { account } = await aKiro();
    const dir = mkdtempSync(path.join(tmpdir(), "afk-one-turn-scripts-"));
    const scripts = path.join(dir, "scripts.json");
    writeFileSync(scripts, JSON.stringify({ [oneTurnSteering("todo-waits")]: [{ say: 'WAITS: {"anchor": null, "window_hours": null, "event": null, "proves_after": []}' }] }));
    // A script in the prompt is a todo being read, never what the call runs.
    const prompt = `Todo: Fix it\n\n\`\`\`afk-script\n${JSON.stringify([{ say: "the todo's own script" }])}\n\`\`\`\n`;
    const said = await oneTurn({ call: "todo-waits", prompt, rubric: "Read the waits.", model: "sonnet", account }, { spawn: scripted({ AFK_SCRIPTED_SCRIPTS: scripts }) });
    expect(said).toContain("WAITS:");
    expect(said).not.toContain("the todo's own script");
  });

  it("gives its slot back where kiro-cli never answers, within its bound, so the next call in line runs", async () => {
    const { account } = await aKiro();
    // A kiro-cli that starts and says nothing, initialize included.
    const silent = (_command: string, _args: string[], o: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1e9)"], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
    const stuck = Array.from({ length: AT_ONCE }, () => oneTurn({ call: "todo-kind", prompt: "x", rubric: "y", model: "sonnet", account, timeoutMs: 300 }, { spawn: silent }));
    const queued = oneTurn({ call: "question-kind", prompt: "Which kind?", rubric: rubric([{ say: "KIND: product" }]), model: "haiku", account }, { spawn: scripted() });
    expect(await Promise.all(stuck)).toEqual(Array(AT_ONCE).fill(null));
    expect(await queued).toContain("KIND: product");
  }, 30_000);

  it("says in its one line that no peak was read where its bound closed a kiro-cli no walk could read, as on a server with no /proc (AFK-9924)", async () => {
    const { account } = await aKiro();
    const lines = hubLog();
    const silent = (_command: string, _args: string[], o: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1e9)"], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
    const noProc = { read: async (p: string) => Promise.reject(new Error(`ENOENT: ${p}`)), list: async (p: string) => Promise.reject(new Error(`ENOENT: ${p}`)) };
    expect(await oneTurn({ call: "todo-kind", prompt: "x", rubric: "y", model: "sonnet", account, timeoutMs: 300 }, { spawn: silent, procReads: noProc })).toBeNull();
    expect(lines.filter((l) => l.includes("one-turn"))).toEqual([
      expect.stringMatching(/todo-kind on .+: failed closed after \d+ ms, giving no answer: kiro-cli gave no result within the call's bound of 300 ms; no peak was read of kiro-cli's process tree$/),
    ]);
  }, 30_000);

  it("closes a call that names no timeout at the line's own bound, so a kiro-cli that never answers can't hold its slot", async () => {
    const { account } = await aKiro();
    const silent = (_command: string, _args: string[], o: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1e9)"], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
    // todo-kind, todo-waits, question-kind and the research judge pass no timeoutMs.
    const stuck = Array.from({ length: AT_ONCE }, () => oneTurn({ call: "todo-kind", prompt: "x", rubric: "y", model: "sonnet", account }, { spawn: silent, boundMs: 300 }));
    const queued = oneTurn({ call: "question-kind", prompt: "Which kind?", rubric: rubric([{ say: "KIND: product" }]), model: "haiku", account }, { spawn: scripted() });
    expect(await Promise.all(stuck)).toEqual(Array(AT_ONCE).fill(null));
    expect(await queued).toContain("KIND: product");
  }, 30_000);

  it("gives its slot back where the call's home can't be made", async () => {
    const { account } = await aKiro();
    const fails = vi.mocked(fsp.mkdtemp);
    for (let i = 0; i < AT_ONCE; i++) fails.mockRejectedValueOnce(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
    const before = fails.mock.settledResults.length;
    for (let i = 0; i < AT_ONCE; i++) {
      expect(await oneTurn({ call: "todo-kind", prompt: "x", rubric: "y", model: "sonnet", account }, { spawn: scripted() })).toBeNull();
    }
    expect(fails.mock.settledResults.slice(before).map((r) => r.type)).toEqual(Array(AT_ONCE).fill("rejected"));
    expect(started).toEqual([]);
    expect(await oneTurn({ call: "question-kind", prompt: "Which kind?", rubric: rubric([{ say: "KIND: product" }]), model: "haiku", account }, { spawn: scripted() })).toContain("KIND: product");
  });

  it("gives no answer on a scripted account, and starts nothing", async () => {
    const account = await createAccount(`Scripted ${Math.random().toString(36).slice(2)}`, "/tokens/none", { provider: "scripted" });
    expect(await oneTurn({ call: "todo-kind", prompt: "x", rubric: "y", model: "sonnet", account }, { spawn: scripted() })).toBeNull();
    expect(started).toEqual([]);
  });
});

/*
 * AFK-7227: a scripted account answers a one-turn call only where the
 * fixture board's seed keys one for it under `scripted:<steering name>`, so a
 * journey's narrowing is judged on a copy, and every other call there still
 * answers nothing.
 */
describe("a scripted account's one-turn answer", () => {
  it("is the keyed script's words for its call alone, and nothing otherwise", async () => {
    const { scriptedAnswer } = await import("./one-turn");
    const dir = mkdtempSync(path.join(tmpdir(), "one-turn-scripted-"));
    const file = path.join(dir, "scripts.json");
    expect(scriptedAnswer("narrowing-judge", file)).toBeNull();
    writeFileSync(file, JSON.stringify({
      "scripted:afk-one-turn-narrowing-judge": [{ say: "It only narrows." }, { say: "VERDICT: NARROWS" }],
      "afk-one-turn-rest-verdict": [{ say: "{}" }],
    }));
    expect(scriptedAnswer("narrowing-judge", file)).toBe("It only narrows.\nVERDICT: NARROWS");
    expect(scriptedAnswer("rest-verdict", file)).toBeNull();
    writeFileSync(file, "not json");
    expect(scriptedAnswer("narrowing-judge", file)).toBeNull();
  });

  it("answers a prompt holding a step's `when` with that step alone, and every other prompt with the steps without one (AFK-10222)", async () => {
    const { scriptedAnswer } = await import("./one-turn");
    const dir = mkdtempSync(path.join(tmpdir(), "one-turn-scripted-"));
    const file = path.join(dir, "scripts.json");
    writeFileSync(file, JSON.stringify({ "scripted:afk-one-turn-press-judge": [{ when: 'the button "Delete account"', say: "No.\nVERDICT: REFUSE" }, { say: "Fine.\nVERDICT: ALLOW" }] }));
    expect(scriptedAnswer("press-judge", file, 'Press: Press the button "Delete account"')).toBe("No.\nVERDICT: REFUSE");
    expect(scriptedAnswer("press-judge", file, 'Press: Press the checkbox "Nightly builds"')).toBe("Fine.\nVERDICT: ALLOW");
    expect(scriptedAnswer("press-judge", file)).toBe("Fine.\nVERDICT: ALLOW");
  });
});

describe("who a call's line says it was for", () => {
  it("names the session and its todo, the todo alone, afk itself, or nothing where the caller can't say", () => {
    expect(forWords({ session: "s1", todo: "AFK-1" })).toBe(" for session s1 (AFK-1)");
    expect(forWords({ session: "s1" })).toBe(" for session s1");
    expect(forWords({ todo: "AFK-1" })).toBe(" for AFK-1");
    expect(forWords("afk")).toBe(" for afk itself");
    expect(forWords(undefined)).toBe("");
    expect(forWords({})).toBe("");
  });
});
