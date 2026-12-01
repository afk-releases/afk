import { describe, expect, it } from "vitest";
import {
  CELL_CREDENTIAL,
  cellGatewayToken,
  evalLaunch,
  GENERATE_EXIT,
  GENERATED_TREE,
  generatedFirst,
  generatedLine,
  generatedLines,
  HAND_BACK_BY_HAND,
  handedBackLines,
  NO_SANDBOX_FLAG,
  REFUSED_EXIT,
  SANDBOX_EXIT,
  sandboxGate,
  TOKEN_FLAG,
  withoutOwnAblation,
} from "./eval-token";

const FILES: Record<string, string> = {
  "/s/token": "  fixture-token\n",
  "/s/empty": "\n",
};
const read = (file: string) => {
  if (file in FILES) return FILES[file];
  throw new Error("ENOENT");
};

describe("evalLaunch", () => {
  it("refuses a run that names no credential, saying how to get one", () => {
    const out = evalLaunch(["--case", "x"], { PATH: "/bin" }, read);
    expect(out).toEqual({ refusal: expect.stringContaining(TOKEN_FLAG) });
    if (!("refusal" in out)) throw new Error("not refused");
    expect(out.refusal).toContain("ops manager (kind ops)");
    expect(out.refusal).toContain("claude.ai login");
  });

  it("refuses an unset variable, an unreadable file and an empty one", () => {
    for (const env of [{}, { T: "" }, { T: "/s/missing" }, { T: "/s/empty" }]) {
      expect(evalLaunch([TOKEN_FLAG, "T"], env, read)).toHaveProperty("refusal");
    }
    expect(evalLaunch([TOKEN_FLAG], { T: "/s/token" }, read)).toHaveProperty("refusal");
  });

  it("never prints the variable's value", () => {
    const out = evalLaunch([TOKEN_FLAG, "T"], { T: "pasted-token-value" }, read);
    expect(JSON.stringify(out)).not.toContain("pasted-token-value");
  });

  it("hands the CLI the file's token alone, and takes the flag out of its args", () => {
    const env = {
      PATH: "/bin",
      T: "/s/token",
      CLAUDE_CODE_OAUTH_TOKEN: "inherited",
      ANTHROPIC_API_KEY: "key",
      CLAUDE_CODE_USE_BEDROCK: "1",
    };
    for (const argv of [["--case", "x", TOKEN_FLAG, "T", "-j", "1"], ["--case", "x", `${TOKEN_FLAG}=T`, "-j", "1"]]) {
      const out = evalLaunch(argv, env, read);
      expect(out).toEqual({
        args: ["--case", "x", "-j", "1"],
        env: { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "fixture-token" },
        credential: "T",
        cell: false,
      });
    }
  });
});

describe("evalLaunch in a cell pod (AFK-4069)", () => {
  const PLACEHOLDER = "afk-gateway-placeholder-CLAUDE_CODE_OAUTH_TOKEN";
  /* AFK-9774: an eval's pod holds no gateway token; its base URL and proxy name the pod's own forwarder, at fixed ports. */
  const pod = {
    PATH: "/bin",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:23180",
    HTTPS_PROXY: "http://127.0.0.1:23128",
    CLAUDE_CODE_OAUTH_TOKEN: "inherited",
    ANTHROPIC_API_KEY: "key",
  };

  it("runs an eval pod's on the session's own account through its forwarder, on a placeholder, with no flag", () => {
    const out = evalLaunch(["--case", "x"], pod, read);
    expect(out).toEqual({
      args: ["--case", "x"],
      env: { PATH: "/bin", HTTPS_PROXY: pod.HTTPS_PROXY, ANTHROPIC_BASE_URL: pod.ANTHROPIC_BASE_URL, ENABLE_TOOL_SEARCH: "true", CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER },
      credential: CELL_CREDENTIAL,
      cell: true,
    });
    expect(cellGatewayToken({ ...pod, HTTPS_PROXY: undefined, https_proxy: pod.HTTPS_PROXY })).toBe(PLACEHOLDER);
  });

  it("refuses --claude-token there, which the gateway would only refuse", () => {
    expect(evalLaunch(["--case", "x", TOKEN_FLAG, "T"], { ...pod, T: "/s/token" }, read)).toHaveProperty("refusal");
  });

  /* AFK-9773: a session's pod holds no gateway token; its base URL and proxy name its runner's forwarder on loopback. */
  it("runs a session pod's through its runner's forwarder, on the same placeholder", () => {
    const session = { PATH: "/bin", ANTHROPIC_BASE_URL: "http://127.0.0.1:40123", HTTPS_PROXY: "http://127.0.0.1:40121", CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER };
    expect(evalLaunch(["--case", "x"], session, read)).toEqual({
      args: ["--case", "x"],
      env: { PATH: "/bin", HTTPS_PROXY: session.HTTPS_PROXY, ANTHROPIC_BASE_URL: session.ANTHROPIC_BASE_URL, ENABLE_TOOL_SEARCH: "true", CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER },
      credential: CELL_CREDENTIAL,
      cell: true,
    });
    expect(evalLaunch(["--case", "x", TOKEN_FLAG, "T"], { ...session, T: "/s/token" }, read)).toHaveProperty("refusal");
  });

  it("is no cell without both forwarders on loopback, and refuses with no flag", () => {
    const GW = "afkgw2.0000.client.product.do.acct.1.2.ab";
    for (const env of [
      { ...pod, ANTHROPIC_BASE_URL: undefined },
      { ...pod, HTTPS_PROXY: undefined },
      // A loopback base URL with a proxy elsewhere, or with a credential in it, is no forwarder.
      { ...pod, HTTPS_PROXY: "http://proxy:3128" },
      { ...pod, HTTPS_PROXY: "http://u:p@127.0.0.1:23128" },
      { ...pod, HTTPS_PROXY: "::not a url" },
      // The pod a cell agent older than AFK-9774 made, its proxy URL holding the gateway token (AFK-10193).
      { ...pod, ANTHROPIC_BASE_URL: "http://afk-gateway.cell.svc:8080", HTTPS_PROXY: `http://session:${encodeURIComponent(GW)}@afk-gateway.cell.svc:3128` },
    ]) {
      expect(cellGatewayToken(env)).toBeNull();
      expect(evalLaunch(["--case", "x"], env, read)).toHaveProperty("refusal");
    }
  });
});

describe("sandboxGate (AFK-4069, until AFK-4320)", () => {
  it("refuses a cell run whose sandbox can't start, naming AFK-4320, before anything is spent", () => {
    const out = sandboxGate(true, ["--case", "x"], () => false);
    expect(out).toEqual({ refusal: expect.stringContaining("AFK-4320") });
    expect(SANDBOX_EXIT).not.toBe(REFUSED_EXIT);
  });

  it("runs a cell run whose sandbox starts, and one told to go ahead with its scores void", () => {
    expect(sandboxGate(true, ["--case", "x"], () => true)).toEqual({ args: ["--case", "x"], scoresVoid: false });
    expect(sandboxGate(true, ["--case", "x", NO_SANDBOX_FLAG], () => false)).toEqual({ args: ["--case", "x"], scoresVoid: true });
  });

  it("probes nothing outside a cell", () => {
    const probe = () => {
      throw new Error("probed");
    };
    expect(sandboxGate(false, ["--case", "x", NO_SANDBOX_FLAG], probe)).toEqual({ args: ["--case", "x"], scoresVoid: false });
  });
});

describe("withoutOwnAblation (AFK-5359)", () => {
  const own = ["plugin", "eval", "./plugin/afk", "--ablation", "with-without", "--scaffold"];

  it("keeps the wrapper's arm where the caller names none", () => {
    expect(withoutOwnAblation(own, ["--case", "do-todo-*"])).toEqual(own);
  });

  it("drops the wrapper's whole pair for a caller's arm, in either spelling", () => {
    expect(withoutOwnAblation(own, ["--ablation", "none"])).toEqual(["plugin", "eval", "./plugin/afk", "--scaffold"]);
    expect(withoutOwnAblation(own, ["--ablation=none"])).toEqual(["plugin", "eval", "./plugin/afk", "--scaffold"]);
  });
});

describe("generatedFirst (AFK-5365)", () => {
  const rewrote = [
    "evals: wrote 140 files",
    generatedLine("plugin/afk/evals", ["do-todo-small-change/case.yaml", "mocks/harness/_tools.json"], []),
    generatedLine("plugin/afk/evals-by-command", [], []),
  ].join("\n");

  it("runs the generator before the eval, and says each root's line again after it, last", async () => {
    const steps: string[] = [];
    const said: string[] = [];
    const code = await generatedFirst(
      async () => {
        steps.push("generate");
        return { code: 0, output: rewrote };
      },
      async () => {
        steps.push("eval");
        return 1;
      },
      (line) => said.push(line),
    );
    expect(steps).toEqual(["generate", "eval"]);
    expect(code).toBe(1);
    expect(said).toEqual([
      "[afk] generated plugin/afk/evals: rewrote 2: do-todo-small-change/case.yaml mocks/harness/_tools.json",
      "[afk] generated plugin/afk/evals-by-command: rewrote nothing",
      GENERATED_TREE,
    ]);
  });

  it("stops before the eval where generation fails, so nothing is spent", async () => {
    let ran = false;
    const said: string[] = [];
    const code = await generatedFirst(
      async () => ({ code: 1, output: "" }),
      async () => {
        ran = true;
        return 0;
      },
      (line) => said.push(line),
    );
    expect(ran).toBe(false);
    expect(code).toBe(GENERATE_EXIT);
    expect([REFUSED_EXIT, SANDBOX_EXIT, 1, 2]).not.toContain(GENERATE_EXIT);
    expect(said).toEqual([expect.stringContaining("nothing was spent")]);
  });

  it("says nothing of the working tree where the generator rewrote nothing", async () => {
    const said: string[] = [];
    const nothing = [generatedLine("plugin/afk/evals", [], []), generatedLine("plugin/afk/evals-by-command", [], [])].join("\n");
    await generatedFirst(async () => ({ code: 0, output: nothing }), async () => 0, (line) => said.push(line));
    expect(said).toEqual(nothing.split("\n"));
  });
});

describe("generatedLine and generatedLines (AFK-5365)", () => {
  it("names what was rewritten and removed in one line a root", () => {
    expect(generatedLine("plugin/afk/evals", ["a/case.yaml"], ["gone/case.yaml"])).toBe(
      "[afk] generated plugin/afk/evals: rewrote 1: a/case.yaml; removed 1: gone/case.yaml",
    );
    expect(generatedLine("plugin/afk/evals", [], ["gone/case.yaml"])).toBe("[afk] generated plugin/afk/evals: removed 1: gone/case.yaml");
  });

  it("finds only the generator's lines, and whether any changed the tree", () => {
    const quiet = generatedLines(`noise\n${generatedLine("x", [], [])}\n`);
    expect(quiet).toEqual({ lines: ["[afk] generated x: rewrote nothing"], changed: false });
    expect(generatedLines(generatedLine("x", [], ["y"])).changed).toBe(true);
  });
});

describe("what the generator says of a hand-back (AFK-12596)", () => {
  it("names the two commands that hand nothing back wherever it handed anything back, and only there", () => {
    expect(handedBackLines([
      { dir: "plugin/afk/evals", stale: ["mocks/harness/_tools.json", "a/mocks/harness/_tools.json"], orphaned: [] },
      { dir: "plugin/afk/evals-by-command", stale: [], orphaned: ["gone/case.yaml"] },
    ])).toEqual(["plugin/afk/evals: handed back 2 stale files", "plugin/afk/evals-by-command: handed back 0 stale files, and 1 removed", HAND_BACK_BY_HAND]);
    expect(handedBackLines([{ dir: "plugin/afk/evals", stale: [], orphaned: [] }])).toEqual(["plugin/afk/evals: handed back 0 stale files"]);
    expect(HAND_BACK_BY_HAND).toContain("`pnpm eval:gen`");
    expect(HAND_BACK_BY_HAND).toContain("`AFK_TOOLS_BASELINE=write pnpm vitest run src/lib/tools/schema-compat.test.ts`");
  });
});
