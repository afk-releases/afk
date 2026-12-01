import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * The Mac agent is served as one file (`mac-service/coordinator.ts` reads
 * it, and the agent replaces itself by its hash). It takes afk's wire types
 * with `import type` (AFK-1096), which node's type stripping erases, so that
 * file must still load with nothing beside it.
 */
describe("the Mac agent's served file", () => {
  it("loads on its own, with afk's types erased", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-mac-agent-"));
    try {
      const file = path.join(dir, "agent.mts");
      copyFileSync(path.resolve(import.meta.dirname, "agent.mts"), file);
      // Its main guard keeps it from starting: only the import is tried.
      const said = execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(file)}); console.log(typeof m.SIM_OPS)`], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(said.trim()).toBe("object");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has a root helper that loads on its own too (AFK-1005), which setup-mac-host.sh installs as it is", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-mac-helper-"));
    try {
      const file = path.join(dir, "helper.mts");
      copyFileSync(path.resolve(import.meta.dirname, "helper.mts"), file);
      const said = execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(file)}); console.log(typeof m.answer)`], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(said.trim()).toBe("function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has a VM runner that loads on its own too (AFK-1682), which setup-mac-host.sh installs as it is", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-vm-runner-"));
    try {
      const file = path.join(dir, "vm-runner.mts");
      copyFileSync(path.resolve(import.meta.dirname, "vm-runner.mts"), file);
      const said = execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(file)}); console.log(typeof m.answer)`], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(said.trim()).toBe("function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the root helper's socket (AFK-2014)", () => {
  it("is where the agent asks for it: the served agent can't import the helper's value, so both name it", async () => {
    const was = process.env.AFK_MAC_HELPER_SOCKET;
    delete process.env.AFK_MAC_HELPER_SOCKET;
    try {
      vi.resetModules();
      const [agent, helper] = await Promise.all([import("./agent.mts"), import("./helper.mts")]);
      expect(agent.HELPER_SOCKET).toBe(helper.HELPER_SOCKET);
    } finally {
      if (was !== undefined) process.env.AFK_MAC_HELPER_SOCKET = was;
    }
  });
});

describe("what the agent asks of its helpers (AFK-2550)", () => {
  it("is their own protocol: the served agent can't import their versions or verbs, so each names them and these pin them", async () => {
    const [agent, helper, leaseRun, runner] = await Promise.all([import("./agent.mts"), import("./helper.mts"), import("./lease-run.mts"), import("./vm-runner.mts")]);
    expect(agent.HELPER_VERSION).toBe(helper.HELPER_VERSION);
    expect(agent.LEASE_RUN_VERSION).toBe(leaseRun.LEASE_RUN_VERSION);
    expect(agent.VM_RUNNER_VERSION).toBe(runner.VM_RUNNER_VERSION);
    // Every verb a role needs is one its sibling has, so no role waits on a verb nothing serves.
    const has = { helper: helper.HELPER_VERBS as readonly string[], leaseRun: leaseRun.LEASE_RUN_VERBS as readonly string[], vmRunner: runner.VM_VERBS as readonly string[] };
    for (const needs of [...Object.values(agent.ROLE_NEEDS), agent.VM_HOST_NEEDS]) {
      for (const [sibling, verbs] of Object.entries(needs) as [keyof typeof has, readonly string[]][]) expect(has[sibling]).toEqual(expect.arrayContaining([...verbs]));
    }
  });
});
