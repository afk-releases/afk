import { query } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { SESSION_PID1 } from "../../../cell-agent/templates.mts";
import { permissionOptions } from "./approval";
import { denyListVerdict, POD_ROOTS } from "./deny-list";
import { readPattern } from "./procps-pattern";
import { cliLine, PID1_SCRIPT } from "./runner-kill";

const NAME = "afk/do/FIX-12";
const verdict = (command: string) => denyListVerdict(command, "/afk-disk/workspace", { ...POD_ROOTS, name: NAME });

/** Each command with what the list says of it, so a case that fails shows which. */
const verdicts = (commands: string[]) => commands.map((c) => [c, verdict(c)] as const);
const refused = (commands: string[]) => verdicts(commands).filter(([, why]) => why === null).map(([c]) => c);
const letThrough = (commands: string[]) => verdicts(commands).filter(([, why]) => why !== null);

/** This thread's CPU time in ms: Node 23.9's `threadCpuUsage`, which @types/node doesn't declare yet. */
function threadCpuMs(): number {
  const { user, system } = (process as NodeJS.Process & { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage();
  return (user + system) / 1000;
}

let fresh = 0;
/**
 * Whether a command takes its thread less than `ms` of CPU to judge on its
 * first run, as a session's always is: V8 keeps a regex it has compiled, so
 * each try is of new text, which `command` makes from a number. CPU rather
 * than the clock, which other tests on the machine hold up.
 */
function judgedWithin(ms: number, command: (n: number) => string): boolean {
  return [1, 2].some(() => {
    const text = command((fresh += 1000));
    const from = threadCpuMs();
    verdict(text);
    return threadCpuMs() - from < ms;
  });
}

describe("a pkill that reaches the session's own runner", () => {
  it("is refused where its pattern is on pid 1's real command line, in words that name a way that works", () => {
    for (const pattern of ["while :", "sleep"]) {
      expect(`/bin/sh -c ${SESSION_PID1}`).toMatch(new RegExp(readPattern(pattern)!.source, "s"));
      expect(verdict(`pkill -f "${pattern}"`)).toBe(
        `afk's deny list refused this: \`pkill -f ${pattern}\` also matches pid 1, the shell its runner runs under, and would end this session. ` +
          "Stop the process you mean by its pid, kept from `$!` when you start it, or start it under `timeout` so that it ends by itself.",
      );
    }
  });

  it("reads pid 1's script as the cell agent writes it", () => {
    expect(PID1_SCRIPT).toBe(SESSION_PID1);
  });

  it("matches as pkill does: over the whole line, newlines crossed, its ends the line's", () => {
    expect(
      refused([
        "pkill -f '^/bin/sh.*done$'",
        "pkill -f 'wait.*sleep'",
        "pkill -f '[w]hile :'",
        "pkill -f 'sleep[[:space:]]3600'",
        "pkill -f 'sleep (3600|60)'",
        "pkill -f 'vitest|while :'",
        "pkill -f 'slee\\b|\\<sleep\\>'",
        "pkill -if 'WHILE :'",
        "pkill -f runner.mts",
        "pkill -xf '/opt/afk/bin/node .*runner.mts'",
        "pkill -f mcp-config",
        "pkill -f FIX-12",
        "pkill -f 'acp --agent'",
        "pkill -f 'r=\\$!'",
      ]),
    ).toEqual([]);
    expect(letThrough(["pkill -f '^while'", "pkill -f 'WHILE :'", "pkill -xf 'while :'", "pkill -f 'sleep[[:digit:]]'", "pkill -f FIX-13"])).toEqual([]);
  });

  it("names which process it would have stopped", () => {
    expect(["pkill -f '^/opt.*runner.mts$'", "pkill -f mcp-config", "killall kiro-cli"].map(verdict)).toEqual([
      expect.stringContaining("also matches its runner,"),
      expect.stringContaining("also matches its CLI,"),
      expect.stringContaining("also matches its CLI,"),
    ]);
  });

  it("is read past its options, their values and its redirections", () => {
    expect(
      refused([
        "pkill -9 -f 'while :'",
        "pkill -KILL -f 'while :'",
        "pkill --signal KILL --full 'while :'",
        "pkill --signal=KILL -f 'while :'",
        "pkill -u 1000 -f 'while :'",
        "pkill -u1000 -f 'while :'",
        "pkill -f 'while :' -e 2>/dev/null",
        "pkill 2> err.log -f -- 'while :'",
        "pkill -n -f 'while :'",
        "pkill -of 'while :'",
        "pkill --inverse -f vitest",
        "sudo timeout 5 pkill -f 'while :' || true",
        "for i in 1 2; do pkill -f 'while :'; done",
        "bash -c \"pkill -f 'while :'\"",
      ]),
    ).toEqual([]);
    // `-0` signals nothing, `-A` spares the command's own ancestors, and a parent, a group or a session narrows it to what the list can't see.
    expect(letThrough(["pkill -0 -f 'while :'", "pkill --signal 0 -f 'while :'", "pkill -P $$ -f 'while :'", "pkill -g 4242 -f sleep", "pkill -u sleep -f vitest", "pkill -Af 'while :'", "pkill --ignore-ancestors -f sleep"])).toEqual([]);
  });

  it("is judged by name without -f, as killall is by exact name", () => {
    expect(refused(["pkill sh", "pkill -x sh", "pkill MainThread", "killall sh", "killall -9 vitest sh", "killall -I SH", "killall -r '^s'", "killall -s KILL sh"])).toEqual([]);
    expect(letThrough(["pkill sleep", "pkill -x s", "killall s", "killall sleep", "killall -s 0 sh", "killall -u sh chrome", "killall -o 1h sh"])).toEqual([]);
  });

  it("leaves what the session started alone, and what it can't resolve", () => {
    expect(
      letThrough([
        "pkill -f vitest",
        "pkill -f loop.sh",
        'pkill -f "port-forward pod/relay"',
        'pkill -f "next start -p 3846"',
        "pkill -f next-server",
        'pkill -f "scripts/serve.js"',
        "pkill -f chrome",
        "pkill -f 'for\\('",
        'pkill -f "$AFK_SCRATCH/run.sh"',
        'pkill -f "$pattern"',
        "pkill -f '(while :'",
        "pkill -f",
        "pkill",
      ]),
    ).toEqual([]);
  });
});

describe("a kill fed by a pgrep", () => {
  it("is refused where the pgrep matches the session's own processes", () => {
    expect(
      refused([
        "kill $(pgrep -f 'while :')",
        'kill -9 "$(pgrep -f "while :")"',
        "kill `pgrep -f 'while :'`",
        'kill "`pgrep -f \'while :\'`"',
        "pgrep -f 'while :' | xargs kill",
        "pgrep -f 'while :' | xargs -r kill -9",
        "pgrep -f 'while :' | xargs -n 1 kill",
        "pgrep -f 'while :' | xargs --max-args 1 kill",
        "kill $(pgrep -f FIX-12)",
        "pids=$(pgrep -f 'while :'); kill $pids",
        'pids="$(pgrep -f "while :")"; [ -n "$pids" ] && kill $pids',
        "for p in $(pgrep -f 'while :'); do kill $p; done",
        "pgrep -f 'while :' | while read p; do kill \"$p\"; done",
      ]),
    ).toEqual([]);
    expect(verdict("kill $(pgrep -f sleep)")).toMatch(/its `pgrep` also matches pid 1, .* and its `kill` may be fed by it, which would end this session\. Stop .*`\$!`.*`timeout`/);
  });

  it("goes through where the pgrep matches another process, or the kill takes other pids", () => {
    expect(
      letThrough([
        "pgrep -f 'while :'",
        "pgrep -af 'while :' | wc -l",
        "kill $(pgrep -f vitest)",
        "pgrep -f vitest | xargs -r kill",
        "pgrep -f 'while :'; kill 4242",
        "pgrep -f 'while :'; kill -9 4242 2>/dev/null",
        "pgrep -f 'while :'; kill $!",
        "pgrep -f 'while :'; kill %1",
        "pgrep -f 'while :' | xargs kill -0",
        "kill $loop; sleep 1; pgrep -f 'while :'",
        "kill $loop; pgrep -f 'while :'",
        "pgrep -f 'while :'; kill -l",
        "sh load.sh & L=$!; sleep 1; pgrep -af 'while :'; kill $L",
        "P=; for i in 1 2; do sh load.sh & P=\"$P $!\"; done; pgrep -fc 'while :'; kill -9 ${P}",
        "setsid sh load.sh & L=$!; pgrep -f 'while :'; kill -- -$L",
      ]),
    ).toEqual([]);
  });

  it("is taken as fed by the pgrep before it where its pids aren't plainly the line's own", () => {
    expect(
      refused([
        "pgrep -fa sleep; kill $(cat run.pid)",
        "pgrep -fa sleep; kill $LOOP",
        "L=$!; L=$(pgrep -f 'while :'); kill $L",
        "p=$!; for p in $(pgrep -f 'while :'); do kill $p; done",
        "L=$!; pgrep -f 'while :'; kill $L $other",
        "sh a.sh & p=$!; pgrep -f 'while :' | while read p; do kill $p; done",
        "sh a.sh & p=$!; pgrep -f 'while :' | while IFS= read -r p; do kill $p; done",
        "sh a.sh & p=$!; read p < <(pgrep -f 'while :'); kill $p",
        "sh a.sh & p=$!; mapfile -t p < <(pgrep -f 'while :'); kill $p",
        "sh a.sh & p=$!; readarray -t p < <(pgrep -f 'while :'); kill $p",
      ]),
    ).toEqual([]);
  });
});

describe("the patterns it judges", () => {
  it("are an extended regex's, as JavaScript writes them", () => {
    expect(["a.b", "[]a]", "[^[:digit:]_]", "\\<x\\>", "x\\.y", "[a\\]"].map((p) => readPattern(p)?.source)).toEqual(["a.b", "[\\]a]", "[^0-9_]", "\\bx\\b", "x\\.y", "[a\\\\]"]);
  });

  it("leave out what could hold the hub's thread, and what the two read differently", () => {
    const out = ["(a+)+$", "(a|a)(a|a)(a|a)$", ".*.*.*x", "a?a?a?aaa", "(a)*", "(?:a)", "a+?", "\\1", "[[:word:]]", "[[.a.]]", "[a", "a{x", "a{2}", "a{2,}", ".{0,999}.{0,999}Z", "$HOME", "`x`", "x".repeat(101), ""];
    expect(out.filter((p) => readPattern(p) !== null)).toEqual([]);
  });

  it("each come back in under 50 ms, the worst it admits included", () => {
    const worst = [".*.*Z", ".*.*" + ".".repeat(85) + "Z", "[^Z]*[^Z]+[^Y]Z", "[^Z^Y]*.[^Z^Y]*[^Y]Z", ".*..*.Z", `(${".|".repeat(40)}.).*Z`, ".".repeat(90) + "Z", "(a+)+$", "(.*)*Z", "(.|.)".repeat(18) + "Z"];
    const commands = worst.flatMap((p) => ["-f", "-if"].map((o) => `pkill ${o} '${p}`));
    verdict("pkill -f warm");
    expect(commands.filter((c) => !judgedWithin(50, (n) => `${c}${n}'`))).toEqual([]);
  });
});

describe("a command of many", () => {
  const many = (count: number, line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i)).join("\n");
  const dots = ".".repeat(90);

  it("comes back in under 250 ms, half what the stall log tells of, however many patterns and kills it holds", () => {
    const commands: Record<string, (n: number) => string> = {
      pkills: (n) => many(200, (i) => `pkill -if '.*.*Z${n + i}'`),
      sets: (n) => many(200, (i) => `pkill -f '[^Z]*[^Z]+[^Y]Z${n + i}'`),
      "no choice, in any case": (n) => many(200, (i) => `pkill -if '${dots}Z${n + i}'`),
      killalls: (n) => many(200, (i) => `killall -rI '${dots}Z${n + i}'`),
      nested: (n) => many(50, (i) => `bash -c "pkill -if '.*.*Y${n + i}'; pkill -if '${dots}${n + i}'"`),
      pgreps: (n) => `${many(200, (i) => `pgrep -if '.*.*Z${n + i}'`)}\nkill $p`,
      pairs: () => many(4000, () => "pgrep -f zz; kill 4242"),
    };
    const slow = Object.keys(commands).filter((name) => !judgedWithin(250, commands[name]));
    expect(slow).toEqual([]);
  });

  it("has its patterns judged up to its points, nested strings counted with it, and the rest let through", () => {
    const dear = (count: number) => many(count, (i) => `pkill -f '.*.*Z${i}'`);
    const plain = (count: number) => many(count, (i) => `pkill -f zz${i}`);
    expect(refused([`${dear(3)}\npkill -f 'whil.* :'`, `${plain(35)}\npkill -f 'while :'`])).toEqual([]);
    expect(letThrough([`${dear(4)}\npkill -f 'while :'`, `bash -c "${dear(4)}"\npkill -f 'while :'`, `${plain(36)}\npkill -f 'while :'`])).toEqual([]);
  });
});

it("holds its CLI's line to the argv the SDK builds for a session", () => {
  let argv: string[] = [];
  const start = () =>
    query({
      prompt: (async function* () {})(),
      options: {
        ...permissionOptions(),
        pathToClaudeCodeExecutable: "/opt/afk/bin/claude",
        extraArgs: { name: NAME, "mcp-config": "/afk-secrets/", "replay-user-messages": null },
        includePartialMessages: true,
        plugins: [{ type: "local", path: "/opt/afk/plugin/afk", skipMcpDiscovery: true }],
        settingSources: ["user", "project"],
        settings: "/afk-secrets/",
        canUseTool: async () => ({ behavior: "deny", message: "" }),
        spawnClaudeCodeProcess: ({ command, args }) => {
          argv = [command, ...args];
          throw new Error("spawned");
        },
      },
    });
  expect(start).toThrow("spawned");
  expect(argv.join(" ")).toBe(cliLine(NAME));
});
