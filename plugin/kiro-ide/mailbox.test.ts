import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The Kiro IDE pack's mailbox (AFK-8217): the real script, run by sh with
 * HOME in a throwaway directory, so its messages land under that home. A
 * stand-in `osascript` on PATH records each notification it is asked for.
 */

const MAILBOX = path.resolve(import.meta.dirname, "bin/mailbox");
let home: string;
let bin: string;
let calls: string;

function env(withOsascript: boolean): NodeJS.ProcessEnv {
  // Only the stand-in's directory and the system's: the host's own PATH
  // could hold a real osascript.
  const PATH = `${withOsascript ? `${bin}:` : ""}/usr/bin:/bin`;
  return { ...process.env, HOME: home, PATH, MAILBOX_DIR: undefined, MAILBOX_POLL: "0.1" };
}

function mailbox(args: string[], opts: { osascript?: boolean; input?: string } = {}) {
  const r = spawnSync("sh", [MAILBOX, ...args], { env: env(opts.osascript ?? true), input: opts.input, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function notifications(): string[] {
  return existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "mailbox-"));
  bin = path.join(home, "stand-in");
  calls = path.join(home, "osascript-calls");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "osascript"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n`);
  chmodSync(path.join(bin, "osascript"), 0o755);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("mailbox", () => {
  it("sends each kind, and inbox prints them oldest first, once", () => {
    expect(mailbox(["inbox", "explore/billing"]).out).toBe("No messages for explore/billing.\n");
    for (const [kind, text] of [["question", "Which currency?"], ["loose-end", "The export drops a column"], ["note", "Plan: src/a.ts"]]) {
      const sent = mailbox(["send", "--from", "implement/#12", "explore/billing", kind, text]);
      expect(sent.code).toBe(0);
      expect(sent.out).toMatch(new RegExp(`^sent ${kind} \\S+ to explore/billing\\n$`));
    }
    const read = mailbox(["inbox", "explore/billing"]);
    expect(read.code).toBe(0);
    const heads = read.out.split("\n").filter((l) => l.startsWith("--- "));
    expect(heads.map((h) => h.split(" ")[1])).toEqual(["question", "loose-end", "note"]);
    expect(heads.every((h) => h.includes(" from implement/#12 at "))).toBe(true);
    expect(read.out).toContain("Which currency?\n");
    expect(read.out).toContain("The export drops a column\n");
    expect(mailbox(["inbox", "explore/billing"]).out).toBe("No messages for explore/billing.\n");
  });

  it("keeps messages as files under the home directory", () => {
    mailbox(["send", "verify/#12", "note", "Pass"]);
    const chat = path.join(home, ".kiro-mailbox", "chats", "verify+#12", "new");
    const [file] = readdirSync(chat);
    expect(readFileSync(path.join(chat, file), "utf8")).toMatch(/^id: \S+\nfrom: -\nkind: note\nat: \S+\n\nPass\n$/);
  });

  it("reads the text from stdin, keeping lines that look like headers as text", () => {
    mailbox(["send", "explore/billing", "note", "-"], { input: "line one\nkind: not a header\n" });
    const out = mailbox(["inbox", "explore/billing"]).out;
    expect(out).toMatch(/^--- note \S+ from - at /);
    expect(out).toContain("line one\nkind: not a header\n");
  });

  it("refuses an unknown kind, a bad chat name and a message with no text", () => {
    expect(mailbox(["send", "explore/billing", "answer", "Yes"]).err).toContain("kind is question, loose-end or note");
    expect(mailbox(["inbox", "../etc"]).code).toBe(64);
    expect(mailbox(["send", "explore/billing", "note", "-"], { input: "" }).err).toContain("needs text");
  });

  it("who lists the open chats, which waits and what is unread, and close takes one off", () => {
    expect(mailbox(["who"]).out).toBe("No open chats.\n");
    mailbox(["inbox", "explore/billing"]);
    mailbox(["inbox", "implement/#12"]);
    mailbox(["wait", "implement/#12", "--timeout", "0"]);
    mailbox(["send", "explore/billing", "question", "Which currency?"]);
    expect(mailbox(["who"]).out).toBe("explore/billing, 1 unread\nimplement/#12 waiting, 0 unread\n");
    expect(mailbox(["close", "implement/#12"]).out).toBe("closed implement/#12\n");
    expect(mailbox(["who"]).out).toBe("explore/billing, 1 unread\n");
  });

  it("wait returns with the message once one arrives", async () => {
    const waiting = spawn("sh", [MAILBOX, "wait", "implement/#12"], { env: env(true) });
    let out = "";
    waiting.stdout.on("data", (b) => (out += b));
    const ended = new Promise<number | null>((resolve) => waiting.on("exit", resolve));
    await new Promise((r) => setTimeout(r, 500));
    expect(waiting.exitCode).toBeNull();
    mailbox(["send", "--from", "explore/billing", "implement/#12", "note", "re 1: pounds"]);
    expect(await ended).toBe(0);
    expect(out).toMatch(/^--- note \S+ from explore\/billing at \S+\nre 1: pounds\n/);
    expect(mailbox(["who"]).out).toBe("implement/#12, 0 unread\n");
  });

  it("wait with a timeout ends with code 3, still marked waiting", () => {
    const r = mailbox(["wait", "implement/#12", "--timeout", "0"]);
    expect(r.code).toBe(3);
    expect(r.out).toBe("No message yet; implement/#12 is still waiting.\n");
    expect(mailbox(["who"]).out).toBe("implement/#12 waiting, 0 unread\n");
  });

  it("notifies through osascript, naming the chat, only when the chat waits", () => {
    mailbox(["inbox", "implement/#12"]);
    mailbox(["send", "implement/#12", "note", "Not waiting yet"]);
    expect(notifications()).toEqual([]);
    mailbox(["inbox", "implement/#12"]);
    mailbox(["wait", "implement/#12", "--timeout", "0"]);
    mailbox(["send", "--from", "explore/billing", "implement/#12", "note", "re 1: pounds"]);
    expect(notifications()).toEqual(['-e display notification "A note from explore/billing has arrived." with title "mailbox: implement/#12"']);
  });

  // A Mac has a real osascript in /usr/bin, so there it is never absent.
  it.skipIf(existsSync("/usr/bin/osascript"))("does nothing where osascript is absent, and still delivers", () => {
    mailbox(["wait", "implement/#12", "--timeout", "0"], { osascript: false });
    const sent = mailbox(["send", "implement/#12", "note", "re 1: pounds"], { osascript: false });
    expect(sent.code).toBe(0);
    expect(sent.err).toBe("");
    expect(notifications()).toEqual([]);
    expect(mailbox(["inbox", "implement/#12"]).out).toContain("re 1: pounds\n");
  });
});
