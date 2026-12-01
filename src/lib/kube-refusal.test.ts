import { describe, expect, it } from "vitest";
import type { PostToolUseFailureHookInput, PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { kubeRefusalHooks, kubeRefusalNote } from "./kube-refusal";

// kubectl's refusals as a Do's identity read them on afk-devsquad, 16 Nov 2026.
const IN_COPY =
  'Error from server (Forbidden): pods "afk-integration-0" is forbidden: User "system:serviceaccount:afk-sessions-kube:afk-session-do" cannot get resource "pods/log" in API group "" in the namespace "afk-fixture-copy-1a2b": Azure does not have opinion for this user.';
const NODE_PROXY =
  'Error from server (Forbidden): nodes "x" is forbidden: User "system:serviceaccount:afk-sessions-kube:afk-session-do" cannot get resource "nodes/proxy" in API group "" at the cluster scope: Azure does not have opinion for this user.';
const SANDBOX =
  'Error from server (Forbidden): replicasets.apps is forbidden: User "system:serviceaccount:afk-sessions-kube:afk-session-do" cannot list resource "replicasets" in API group "apps" in the namespace "agent-sandbox-system": Azure does not have opinion for this user.';
const PODS_EVERYWHERE =
  'Error from server (Forbidden): pods is forbidden: User "system:serviceaccount:afk-sessions-kube:afk-session-do" cannot list resource "pods" in API group "" at the cluster scope: Azure does not have opinion for this user.';

describe("kubeRefusalNote (AFK-7439)", () => {
  it("points a read refused in a namespace to the binding script, with the context the command named", () => {
    const note = kubeRefusalNote(`Exit code 1\n${IN_COPY}`, "kubectl --context afk-devsquad -n afk-fixture-copy-1a2b logs afk-integration-0");
    expect(note).toBe(
      "afk: kubectl refused afk-session-do `get pods/log` in namespace afk-fixture-copy-1a2b. Where you write in afk-fixture-copy-1a2b, as in your own copy's environment or a namespace you made, the read is yours to bind: run afk's `deploy/cell/sessions-kube-read.sh afk-devsquad afk-fixture-copy-1a2b` and read again. Elsewhere, place a `request_command` for the person yourself rather than asking the ops manager, unless the ops manager's identity is known to read it.",
    );
  });

  it("leaves the context a placeholder where the command names none", () => {
    expect(kubeRefusalNote(IN_COPY, "kubectl logs x")).toContain("sessions-kube-read.sh <context> afk-fixture-copy-1a2b");
    expect(kubeRefusalNote(IN_COPY, "kubectl --context=acme-cell logs x")).toContain("sessions-kube-read.sh acme-cell ");
  });

  it("sends a read the ops manager is refused too straight to request_command", () => {
    for (const refusal of [NODE_PROXY, SANDBOX]) {
      const note = kubeRefusalNote(refusal, "kubectl --context afk-devsquad get --raw /api/v1/nodes/x/proxy/stats/summary")!;
      expect(note).toMatch(/The ops manager's identity is refused this read too, so place a `request_command` for the person yourself rather than asking the ops manager\.$/);
      expect(note).not.toContain("sessions-kube-read.sh");
    }
  });

  it("says request_command first for any other refusal at the cluster scope", () => {
    expect(kubeRefusalNote(PODS_EVERYWHERE, "kubectl --context afk-devsquad get pods -A")).toBe(
      "afk: kubectl refused afk-session-do `list pods` at the cluster scope, where a session's identity reads only cluster-scoped kinds. Place a `request_command` for the person yourself rather than asking the ops manager, unless the ops manager's identity is known to read it.",
    );
  });

  it("sends a context no session holds, such as staging's, to request_command", () => {
    expect(kubeRefusalNote("error: context was not found for specified context: afk-stg", "kubectl --context afk-stg get pods")).toMatch(
      /^afk: no kubeconfig of this session holds context afk-stg\. .* so place a `request_command`/,
    );
    expect(kubeRefusalNote('error: context "afk-stg" does not exist', "")).toContain("holds context afk-stg.");
  });

  it("says nothing on any other output, or a refusal of an identity that isn't a session's", () => {
    expect(kubeRefusalNote("NAME   READY\nafk-0  1/1", "kubectl get pods")).toBeNull();
    expect(kubeRefusalNote(IN_COPY.replace("afk-session-do", "someone-else"), "kubectl get pods")).toBeNull();
    expect(kubeRefusalNote("", undefined)).toBeNull();
  });
});

describe("kubeRefusalHooks (AFK-7439)", () => {
  const signal = { signal: new AbortController().signal };
  const input = { command: "kubectl --context afk-devsquad -n afk-fixture-copy-1a2b logs afk-integration-0" };

  it("adds the note beside a Do's failed Bash call", async () => {
    const [matcher] = kubeRefusalHooks(true).PostToolUseFailure;
    expect(matcher.matcher).toBe("^Bash$");
    const failure = { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: input, tool_use_id: "t", error: `Exit code 1\n${IN_COPY}` } as PostToolUseFailureHookInput;
    expect(await matcher.hooks[0](failure, "t", signal)).toEqual({
      continue: true,
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: kubeRefusalNote(IN_COPY, input.command) },
    });
  });

  it("adds it where a pipe kept the call from failing", async () => {
    const [matcher] = kubeRefusalHooks(true).PostToolUse;
    const done = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: input, tool_use_id: "t", tool_response: { stdout: "", stderr: SANDBOX } } as unknown as PostToolUseHookInput;
    const out = (await matcher.hooks[0](done, "t", signal)) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(out.hookSpecificOutput.additionalContext).toContain("The ops manager's identity is refused this read too");
  });

  it("adds nothing on clean output, or for a session that isn't a Do", async () => {
    const [matcher] = kubeRefusalHooks(true).PostToolUse;
    const done = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: input, tool_use_id: "t", tool_response: { stdout: "ok", stderr: "" } } as unknown as PostToolUseHookInput;
    expect(await matcher.hooks[0](done, "t", signal)).toEqual({ continue: true });
    expect(kubeRefusalHooks(false)).toEqual({ PostToolUse: [], PostToolUseFailure: [] });
  });

  /* AFK-7505: an afk-tool call's output is a tool's answer, such as a todo
     quoting a refusal, never kubectl's. */
  it("adds nothing beside an afk-tool call, whatever its output quotes", async () => {
    const call = { command: `afk-tool read_todo <<'JSON'\n{"todo_id":"AFK-7439"}\nJSON` };
    const [done] = kubeRefusalHooks(true).PostToolUse;
    const answer = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: call, tool_use_id: "t", tool_response: { stdout: IN_COPY, stderr: "" } } as unknown as PostToolUseHookInput;
    expect(await done.hooks[0](answer, "t", signal)).toEqual({ continue: true });
    const [failed] = kubeRefusalHooks(true).PostToolUseFailure;
    const refusal = { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: call, tool_use_id: "t", error: `Exit code 1\n${IN_COPY}` } as PostToolUseFailureHookInput;
    expect(await failed.hooks[0](refusal, "t", signal)).toEqual({ continue: true });
    expect(kubeRefusalNote(IN_COPY, "afk-tool list && kubectl get pods")).not.toBeNull();
  });
});
