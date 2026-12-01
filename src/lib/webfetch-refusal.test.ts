import { describe, expect, it } from "vitest";
import type { PostToolUseFailureHookInput } from "@anthropic-ai/claude-agent-sdk";
import { VERIFY_SURFACE } from "./job-profiles";
import { webFetchRefusalHooks, webFetchRefusalNote } from "./webfetch-refusal";

const DO_SEAT = new Set(["research", "set_egress", "read_todo"]);
const REFUSED = "proxy refused the connection";

describe("webFetchRefusalNote (AFK-3970)", () => {
  it("names the host, the research tool and set_egress to a seat served both", () => {
    const note = webFetchRefusalNote(REFUSED, { url: "https://example.com/a?b=1", prompt: "title" }, DO_SEAT);
    expect(note).toBe(
      "afk: the cell's egress gateway refused example.com: it is not on this session's allow-list. Read it through the research tool (`mcp__harness__research`), or ask for it with `set_egress`.",
    );
  });

  it("names neither tool to a Verify, which is served neither", () => {
    expect(VERIFY_SURFACE.has("research") || VERIFY_SURFACE.has("set_egress")).toBe(false);
    expect(webFetchRefusalNote(REFUSED, { url: "https://example.com/" }, VERIFY_SURFACE)).toBe(
      "afk: the cell's egress gateway refused example.com: it is not on this session's allow-list.",
    );
  });

  it("names only the tool a seat is served", () => {
    expect(webFetchRefusalNote(REFUSED, { url: "https://example.com/" }, new Set(["research"]))).toMatch(/research tool \(`mcp__harness__research`\)\.$/);
    expect(webFetchRefusalNote(REFUSED, { url: "https://example.com/" }, new Set(["set_egress"]))).toMatch(/allow-list\. Ask for it with `set_egress`\.$/);
  });

  it("reads a Kiro session's refused web_fetch, which undici words its own way (AFK-6743)", () => {
    const kiro = "web_fetch failed: Proxy response (403) !== 200 when HTTP Tunneling";
    expect(webFetchRefusalNote(kiro, { url: "https://example.com/" }, DO_SEAT)).toContain("refused example.com");
    expect(webFetchRefusalNote("Proxy response (502) !== 200 when HTTP Tunneling", { url: "https://example.com/" }, DO_SEAT)).toBeNull();
  });

  it("keeps a port in the host it names", () => {
    expect(webFetchRefusalNote(REFUSED, { url: "https://example.com:8443/" }, DO_SEAT)).toContain("example.com:8443");
  });

  it("says nothing on any other failure", () => {
    expect(webFetchRefusalNote("The server returned HTTP 404 Not Found.", { url: "https://example.com/" }, DO_SEAT)).toBeNull();
    expect(webFetchRefusalNote("proxy refused the connection: 407", { url: "https://example.com/" }, DO_SEAT)).toBeNull();
    expect(webFetchRefusalNote(undefined, { url: "https://example.com/" }, DO_SEAT)).toBeNull();
  });

  it("says nothing where the URL names no host", () => {
    expect(webFetchRefusalNote(REFUSED, { url: "not a url" }, DO_SEAT)).toBeNull();
    expect(webFetchRefusalNote(REFUSED, null, DO_SEAT)).toBeNull();
  });
});

describe("webFetchRefusalHooks (AFK-3970)", () => {
  const failure = (error: string) =>
    ({ hook_event_name: "PostToolUseFailure", tool_name: "WebFetch", tool_input: { url: "https://example.com/" }, tool_use_id: "t", error }) as PostToolUseFailureHookInput;
  const run = async (inPod: boolean, served: ReadonlySet<string>, error = REFUSED) => {
    const [matcher] = webFetchRefusalHooks(() => inPod, served);
    expect(matcher.matcher).toBe("^WebFetch$");
    return await matcher.hooks[0](failure(error), "t", { signal: new AbortController().signal });
  };

  it("adds the note beside a pod session's refused WebFetch", async () => {
    const out = await run(true, DO_SEAT);
    expect(out).toEqual({
      continue: true,
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: webFetchRefusalNote(REFUSED, { url: "https://example.com/" }, DO_SEAT) },
    });
  });

  it("tells a Verify in a pod the host without naming a tool it can't call", async () => {
    const out = (await run(true, VERIFY_SURFACE)) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.additionalContext).not.toMatch(/research|set_egress/);
  });

  it("adds nothing outside a pod, or on another failure", async () => {
    expect(await run(false, DO_SEAT)).toEqual({ continue: true });
    expect(await run(true, DO_SEAT, "The server returned HTTP 404 Not Found.")).toEqual({ continue: true });
  });
});
