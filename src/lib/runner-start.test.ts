import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * What a runner runs between its hello and its CLI's start (AFK-4626): no
 * clone, no `mise install` and no devcontainer command, which ran there
 * synchronously and silenced the runner past the hub's patience. Its link
 * keeps hearing it through what is left: `runner-channel.test.ts`.
 */

vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), exec: vi.fn(), spawn: vi.fn(), spawnSync: vi.fn() };
});
const child = await import("node:child_process");
const { beforeCli } = await import("./runner-start");
const { LOST_PICTURE } = await import("./cli-transcript");

const RUNNER = path.resolve(__dirname, "../../runner/runner.mts");

describe("a runner before its CLI starts (AFK-4626)", () => {
  it("syncs its memory and takes its transcript from the hub, and runs no command", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-before-cli-"));
    try {
      const asked: string[] = [];
      const channel = {
        until: async (route: string) => {
          asked.push(route);
          return { files: [{ name: "a.md", content: "a" }], names: ["a.md"], version: "v1" };
        },
        request: async (method: string, route: string) => {
          asked.push(`${method} ${route}`);
          return { status: 200, body: '{"type":"user"}\n' };
        },
      };
      const memory = path.join(dir, "memory");
      const cwd = path.join(dir, "workspace");
      const out = await beforeCli({
        options: { cwd, resume: "cli-1", settings: { autoMemoryDirectory: memory } },
        channel: channel as never,
        keepsTranscript: true,
        configDir: path.join(dir, "config"),
        log: () => {},
      });
      expect(asked).toEqual(["memory", "GET transcript?cli=cli-1"]);
      expect(readFileSync(path.join(memory, "a.md"), "utf8")).toBe("a");
      expect(readFileSync(path.join(dir, "config", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "cli-1.jsonl"), "utf8")).toBe('{"type":"user"}\n');
      expect(out.sync).not.toBeNull();
      // The workspace the CLI is spawned in, which a fresh pod's disk lacks.
      expect(existsSync(cwd)).toBe(true);
      for (const run of [child.execFileSync, child.execSync, child.execFile, child.exec, child.spawn, child.spawnSync]) expect(run).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("makes its scratch directory with mode 700 on a fresh disk, and keeps a revived pod's clone in it (AFK-3972, AFK-8121)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-before-cli-"));
    try {
      const channel = { until: async () => ({ files: [], names: [], version: "v1" }), request: async () => ({ status: 404, body: "" }) };
      const scratch = path.join(dir, "afk-disk", "scratch");
      const start = (resume?: string) =>
        beforeCli({
          options: { cwd: path.join(dir, "workspace"), resume, env: { AFK_SCRATCH: scratch }, settings: { autoMemoryDirectory: path.join(dir, "memory") } },
          channel: channel as never,
          keepsTranscript: true,
          configDir: path.join(dir, "config"),
          log: () => {},
        });
      // A fresh pod: nothing on its disk yet.
      await start();
      expect(statSync(scratch).isDirectory()).toBe(true);
      expect(statSync(scratch).mode & 0o777).toBe(0o700);
      // A revive into a new pod on the same disk, where it is still there wider: its clone kept, made 700.
      mkdirSync(path.join(scratch, "afk"), { recursive: true });
      chmodSync(scratch, 0o755);
      await start("cli-1");
      expect(statSync(scratch).mode & 0o777).toBe(0o700);
      expect(existsSync(path.join(scratch, "afk"))).toBe(true);
      // A revive past its disk's keep starts on a fresh disk, and makes it again.
      rmSync(path.join(dir, "afk-disk"), { recursive: true, force: true });
      await start("cli-1");
      expect(statSync(scratch).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mends a kept transcript whose picture an older redaction cut into before the CLI resumes from it, and logs how many (AFK-12822)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-before-cli-"));
    try {
      const picture = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
      const kept = [
        JSON.stringify({ type: "user", uuid: "u-1", message: { content: [{ type: "tool_result", tool_use_id: "toolu_01", content: [picture("iVBORw0KGgoAAAA[redacted: Identity Center access token …QmCC]")] }] } }),
        JSON.stringify({ type: "user", uuid: "u-2", message: { content: [picture("iVBORw0KGgoAAAAElFTkSuQmCC")] } }),
      ];
      const channel = { until: async () => ({ files: [], names: [], version: "v1" }), request: async () => ({ status: 200, body: `${kept.join("\n")}\n` }) };
      const logged: string[] = [];
      const cwd = path.join(dir, "workspace");
      await beforeCli({
        options: { cwd, resume: "cli-1", settings: { autoMemoryDirectory: path.join(dir, "memory") } },
        channel: channel as never,
        keepsTranscript: true,
        configDir: path.join(dir, "config"),
        log: (...args) => logged.push(args.join(" ")),
      });
      const lines = readFileSync(path.join(dir, "config", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "cli-1.jsonl"), "utf8").trimEnd().split("\n");
      expect(JSON.parse(lines[0]).message.content[0].content).toEqual([{ type: "text", text: LOST_PICTURE }]);
      expect(lines[1]).toBe(kept[1]);
      expect(logged).toContain("1 picture in it cut by an older redaction became a line saying afk lost it");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is all the runner does between its hello and its CLI: no clone, mise or devcontainer command, nothing synchronous", () => {
    const text = readFileSync(RUNNER, "utf8");
    const from = text.indexOf("const helloTimer = setInterval(");
    // Either engine's start: the SDK's query, or kiro-cli's (AFK-6741), which comes first in the file.
    const to = text.indexOf("q = kiro", from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const between = text.slice(from, to);
    expect(between).toContain("await beforeCli(");
    expect(between).not.toMatch(/execFileSync|execSync|spawnSync|"clone"|"mise"|lifecycle|boot\.repos/);
    expect(text).not.toMatch(/execFileSync|boot\.repos|boot\.lifecycle/);
  });
});
