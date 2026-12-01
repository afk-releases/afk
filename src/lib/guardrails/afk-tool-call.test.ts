import { describe, expect, it } from "vitest";
import { afkToolCall, isAfkToolCall } from "./afk-tool-call";

describe("an afk-tool call", () => {
  it("is the command with its JSON in a quoted heredoc", () => {
    expect(afkToolCall(`afk-tool read_todo <<'JSON'\n{"todo_id":"AFK-1"}\nJSON`)).toEqual({ args: ["read_todo"], body: '{"todo_id":"AFK-1"}' });
    expect(afkToolCall(`afk-tool add_todo <<"EOF"\n{"title":"a",\n "body":"b"}\nEOF\n`)).toEqual({ args: ["add_todo"], body: '{"title":"a",\n "body":"b"}' });
    expect(afkToolCall(`  afk-tool edit_doc << 'JSON'  \n{}\nJSON`)).toEqual({ args: ["edit_doc"], body: "{}" });
  });

  it("is the command alone, and its list and help", () => {
    expect(afkToolCall("afk-tool end_session")).toEqual({ args: ["end_session"], body: null });
    expect(afkToolCall("afk-tool list\n")).toEqual({ args: ["list"], body: null });
    expect(afkToolCall("afk-tool help ask_questions")).toEqual({ args: ["help", "ask_questions"], body: null });
  });

  it("reads nothing a body says as a command", () => {
    const body = `{"body":"rm -rf ~; git commit -m x; kubectl get secrets\\nopen -a Simulator"}`;
    expect(isAfkToolCall(`afk-tool add_todo <<'JSON'\n${body}\nrm -rf /\nJSON`)).toBe(true);
    // An indented line is not the closing line where the tag isn't `<<-`'s, so a shell reads it as body too.
    expect(afkToolCall(`afk-tool read_todo <<'JSON'\n{}\n  JSON\nrm -rf ~\nJSON`)?.body).toBe("{}\n  JSON\nrm -rf ~");
  });

  it("is never a command that runs anything else", () => {
    for (const command of [
      // Chained, piped or redirected.
      `afk-tool list && rm -rf ~`,
      `afk-tool list; rm -rf ~`,
      `afk-tool list | sh`,
      `afk-tool list > /tmp/x`,
      `rm -rf ~; afk-tool list`,
      `cd /tmp && afk-tool read_todo <<'JSON'\n{}\nJSON`,
      `afk-tool read_todo < args.json`,
      `cat args.json | afk-tool read_todo`,
      `afk-tool read_todo <<'JSON' && rm -rf ~\n{}\nJSON`,
      // Something after the heredoc's closing line, or a second closing line.
      `afk-tool read_todo <<'JSON'\n{}\nJSON\nrm -rf ~`,
      `afk-tool read_todo <<'JSON'\n{}\nJSON\nrm -rf ~\nJSON`,
      // A heredoc a shell expands, or one whose closing line may be indented.
      `afk-tool read_todo <<JSON\n{"a":"$(rm -rf ~)"}\nJSON`,
      `afk-tool read_todo <<-'JSON'\n{}\n\tJSON\nrm -rf ~\nJSON`,
      // Never closed.
      `afk-tool read_todo <<'JSON'\n{}`,
      // Something posing as afk-tool, or expansion in its words.
      `afk-tool() { rm -rf ~; }; afk-tool list`,
      `afk-tool() { rm -rf ~; }\nafk-tool list`,
      `afk-tool $(rm -rf ~)`,
      "afk-tool `rm -rf ~`",
      `afk-tool a b c`,
      `afk-tool`,
      `./afk-tool list`,
      `xafk-tool list`,
      `env afk-tool list`,
      `bash -c 'afk-tool list'`,
    ]) {
      expect(afkToolCall(command), command).toBeNull();
    }
    expect(isAfkToolCall(undefined)).toBe(false);
    expect(isAfkToolCall({ command: "afk-tool list" })).toBe(false);
  });
});
