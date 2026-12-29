import { describe, expect, it } from "vitest";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import { fetchGuard, fetchesOf, OFF_CELL_RESEARCH_TOOLS, readStructured, researchTurn, RESEARCH_TOOLS, textOnly } from "./worker";
import { researchFetchRefusal } from "../guardrails/research-fetch";

/** One research turn (AFK-1007): its tools, its answer and sources, and what it fetched. */

function fakeQuery(messages: unknown[], seen: { options?: Record<string, unknown> }) {
  return ((params: { options?: Record<string, unknown> }) => {
    seen.options = params.options;
    const gen = (async function* () {
      for (const m of messages) yield m;
    })();
    return Object.assign(gen, { close() {} });
  }) as unknown as typeof query;
}

describe("a research turn (AFK-1007)", () => {
  it("reads the answer, its sources and every fetch, and gives only web tools", async () => {
    const seen: { options?: Record<string, unknown> } = {};
    const out = await researchTurn(
      { question: "How does X work?", model: "sonnet", cwd: "/tmp/research", env: {}, permissionMode: "auto" },
      fakeQuery(
        [
          { type: "system", subtype: "init", session_id: "cli-1" },
          {
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", id: "t1", name: "WebSearch", input: { query: "how x works" } },
                { type: "tool_use", id: "t2", name: "WebFetch", input: { url: "https://docs.example.com/x" } },
                { type: "tool_use", id: "t3", name: "Bash", input: { command: "curl -s https://api.example.org/v1/status | head" } },
                { type: "tool_use", id: "t4", name: "Bash", input: { command: "ls" } },
              ],
            },
          },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "404" }] } },
          {
            type: "result",
            subtype: "success",
            session_id: "cli-1",
            total_cost_usd: 0.03,
            modelUsage: {},
            structured_output: { answer: "X works like so.", sources: [{ url: "https://docs.example.com/x", title: "X docs" }, { url: "javascript:alert(1)" }] },
          },
        ],
        seen,
      ),
    );
    expect(out.answer).toBe("X works like so.");
    expect(out.sources).toEqual([{ url: "https://docs.example.com/x", title: "X docs" }]);
    expect(out.fetches).toEqual([
      { kind: "search", target: "how x works", ok: true },
      { kind: "fetch", target: "https://docs.example.com/x", ok: false },
      { kind: "curl", target: "https://api.example.org/v1/status", ok: null },
    ]);
    expect(out.costUsd).toBe(0.03);
    expect(out.cliSessionId).toBe("cli-1");
    expect(out.error).toBeUndefined();
    expect(seen.options).toMatchObject({ tools: RESEARCH_TOOLS, permissionMode: "auto", strictMcpConfig: true, settingSources: [], mcpServers: {}, settingsDelivery: "argv" });
    expect(seen.options?.allowDangerouslySkipPermissions).toBeUndefined();
  });

  it("runs in full bypass only where it is told to, in its pod", async () => {
    const seen: { options?: Record<string, unknown> } = {};
    await researchTurn(
      { question: "q", model: "haiku", cwd: "/w", env: {}, permissionMode: "bypassPermissions", browser: { type: "stdio", command: "pw", args: [] } },
      fakeQuery([{ type: "result", subtype: "success", structured_output: { answer: "a", sources: [] } }], seen),
    );
    expect(seen.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, mcpServers: { playwright: { command: "pw" } } });
  });

  it("says when it stopped without an answer", async () => {
    const out = await researchTurn(
      { question: "q", model: "haiku", cwd: "/w", env: {}, permissionMode: "auto" },
      fakeQuery([{ type: "result", subtype: "error_max_turns", total_cost_usd: 0.01 }], {}),
    );
    expect(out.answer).toBe("");
    expect(out.error).toContain("error_max_turns");
  });

  it("records each URL a curl call names, with its own outcome, and a refused one not ok (AFK-1812)", async () => {
    const turn = (command: string, result: { is_error?: boolean; content: unknown }) =>
      researchTurn(
        { question: "q", model: "haiku", cwd: "/w", env: {}, permissionMode: "auto" },
        fakeQuery(
          [
            { type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command } }] } },
            { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", ...result }] } },
            { type: "result", subtype: "success", structured_output: { answer: "a", sources: [] } },
          ],
          {},
        ),
      );
    const w = "-sS -w '\\n%{url} %{http_code}\\n'";
    // The gateway refuses the CONNECT for one and answers the other: each says so in its own line.
    const both = await turn(`curl ${w} https://docs.example.com/ ; curl ${w} http://203.0.113.7/`, {
      content: [{ type: "text", text: "<html>docs</html>\nhttps://docs.example.com/ 200\ncurl: (56) CONNECT tunnel failed, response 403\n\nhttp://203.0.113.7/ 000\n" }],
    });
    expect(both.fetches).toEqual([
      { kind: "curl", target: "https://docs.example.com/", ok: true },
      { kind: "curl", target: "http://203.0.113.7/", ok: false },
    ]);
    // A plain-HTTP 403 is not ok either, and a bare host matches its slash.
    const refused = await turn(`curl ${w} https://docs.example.com https://blocked.example.net/x`, {
      content: "https://docs.example.com/ 200\nForbidden\nhttps://blocked.example.net/x 403\n",
    });
    expect(refused.fetches.map((f) => f.ok)).toEqual([true, false]);
    // Without outcome lines, a curl error with one URL can only be that URL's; with two, neither is known.
    const one = await turn("curl -s https://blocked.example.net/", { is_error: true, content: "curl: (56) CONNECT tunnel failed, response 403" });
    expect(one.fetches).toEqual([{ kind: "curl", target: "https://blocked.example.net/", ok: false }]);
    const two = await turn("curl -s https://a.example/ https://b.example/ | head", { content: "curl: (56) CONNECT tunnel failed, response 403" });
    expect(two.fetches.map((f) => f.ok)).toEqual([null, null]);
    // The same URL twice is one line.
    const twice = await turn("curl -s https://a.example/ && curl -sI https://a.example/", { content: "ok" });
    expect(twice.fetches).toEqual([{ kind: "curl", target: "https://a.example/", ok: null }]);
  });

  it("names a browser's page as a browser fetch, and carries no binary through its text", () => {
    expect(fetchesOf("mcp__playwright__browser_navigate", { url: "https://a.example" })).toEqual([{ kind: "browser", target: "https://a.example", ok: true }]);
    expect(fetchesOf("Read", { file_path: "/etc/passwd" })).toEqual([]);
    expect(textOnly("ok\u0000\u0007\nfine")).toBe("ok\nfine");
    expect(readStructured(undefined, "plain words")).toEqual({ answer: "plain words", sources: [] });
  });

  it("off-cell, has only WebSearch and WebFetch, and a guard that keeps it off afk's front door", async () => {
    const seen: { options?: Record<string, unknown> } = {};
    const refuseFetch = (url: string) => researchFetchRefusal(url, ["127.0.0.1"]);
    await researchTurn(
      { question: "q", model: "haiku", cwd: "/w", env: {}, permissionMode: "auto", tools: OFF_CELL_RESEARCH_TOOLS, browser: null, refuseFetch },
      fakeQuery([{ type: "result", subtype: "success", structured_output: { answer: "a", sources: [] } }], seen),
    );
    expect(seen.options).toMatchObject({ tools: ["WebFetch", "WebSearch"], mcpServers: {}, permissionMode: "auto" });
    const hook = (seen.options?.hooks as { PreToolUse: { matcher: string; hooks: ((i: unknown) => Promise<unknown>)[] }[] }).PreToolUse[0];
    expect(hook.matcher).toBe("^WebFetch$");
    const denied = (await hook.hooks[0]({ tool_name: "WebFetch", tool_input: { url: "http://127.0.0.1:2350/api/todos" } })) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    expect(denied.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(denied.hookSpecificOutput.permissionDecisionReason).toMatch(/127\.0\.0\.1/);
  });

  it("fails closed when its guard can't decide", async () => {
    const guard = fetchGuard(async () => {
      throw new Error("dns down");
    });
    const out = (await guard({ tool_name: "WebFetch", tool_input: { url: "https://docs.example.com" } } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe("deny");
  });
});
