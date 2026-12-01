import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { memoryDirOf } from "./memory-sync";
import { settingsFilePath, withSettingsFile } from "./settings-file";

const dirs: string[] = [];
function folder(): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-settings-file-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A spawner whose CLI exits when told to, recording the args it was spawned with. */
function fakeSpawner() {
  const child = new EventEmitter();
  const spawned: SpawnOptions[] = [];
  const spawner = (opts: SpawnOptions): SpawnedProcess => {
    spawned.push(opts);
    return child as unknown as SpawnedProcess;
  };
  return { spawner, spawned, exit: () => child.emit("exit", 0, null) };
}

const settings = {
  enableArtifact: false,
  autoMode: { environment: ["$defaults", "colima is the local cluster"] },
  autoMemoryDirectory: "/m",
};

describe("withSettingsFile", () => {
  it("writes the settings to a file of mode 600 and names it by its path", () => {
    const file = settingsFilePath(folder(), "s1");
    const out = withSettingsFile({ settings: settings as never }, file);
    expect(out.settings).toBe(file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(settings);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("tightens a file that was already there", () => {
    const file = settingsFilePath(folder(), "s1");
    writeFileSync(file, "{}", { mode: 0o644 });
    withSettingsFile({ settings: settings as never }, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("removes the file when the CLI exits", () => {
    const file = settingsFilePath(folder(), "s1");
    const cli = fakeSpawner();
    const out = withSettingsFile({ settings: settings as never, spawnClaudeCodeProcess: cli.spawner }, file);
    out.spawnClaudeCodeProcess!({ command: "claude", args: ["--settings", file], env: {}, signal: new AbortController().signal });
    expect(cli.spawned).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
    cli.exit();
    expect(existsSync(file)).toBe(false);
  });

  it("gives each spawn its own file, so one CLI's exit leaves the next one's", () => {
    const dir = folder();
    expect(settingsFilePath(dir, "s1")).not.toBe(settingsFilePath(dir, "s1"));
    expect(path.dirname(settingsFilePath(dir, "s1"))).toBe(dir);
  });

  it("leaves options with no settings object as they were", () => {
    const options = { settings: "/already/a/path.json" };
    expect(withSettingsFile(options, settingsFilePath(folder(), "s1"))).toBe(options);
  });

  it("is applied after the memory folder is read, which a path no longer carries", () => {
    const options = { settings: settings as never };
    expect(memoryDirOf(options)).toBe("/m");
    expect(memoryDirOf(withSettingsFile(options, settingsFilePath(folder(), "s1")))).toBeNull();
  });
});
