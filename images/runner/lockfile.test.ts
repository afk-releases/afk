import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { PLAYWRIGHT_MCP_PACKAGE } from "../../src/lib/session-specs";

/**
 * The runner image's own lockfile (AFK-6337). The image installs the Agent
 * SDK, node-pty and Playwright MCP from images/runner/pnpm-lock.yaml, frozen,
 * so these hold its three files to afk's own: the same advisory overrides,
 * the same three-day release age, the same pnpm, install scripts only for
 * node-pty, and the SDK and node-pty afk itself is built against. A bump to
 * any of those in afk's root fails here until `pnpm install --lockfile-only`
 * in images/runner has resolved the runner's lockfile again.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const RUNNER = path.join(ROOT, "images/runner");
const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const yaml = (p: string) => parse(readFileSync(p, "utf8"));

const rootPackage = json(path.join(ROOT, "package.json"));
const rootWorkspace = yaml(path.join(ROOT, "pnpm-workspace.yaml"));
const rootLock = yaml(path.join(ROOT, "pnpm-lock.yaml"));
const runnerPackage = json(path.join(RUNNER, "package.json"));
const runnerWorkspace = yaml(path.join(RUNNER, "pnpm-workspace.yaml"));
const runnerLock = yaml(path.join(RUNNER, "pnpm-lock.yaml"));
const dockerfile = readFileSync(path.join(RUNNER, "Dockerfile"), "utf8");

/** The version a lockfile's root importer resolves `name` to, without its peers' suffix. */
const resolved = (lock: { importers: Record<string, { dependencies?: Record<string, { version: string }> }> }, name: string) =>
  lock.importers["."].dependencies?.[name]?.version.replace(/\(.*$/, "");

describe("the runner image's lockfile (AFK-6337)", () => {
  it("takes afk's advisory overrides, word for word, and its lockfile carries them", () => {
    expect(runnerPackage.pnpm.overrides).toEqual(rootPackage.pnpm.overrides);
    expect(runnerLock.overrides).toEqual(runnerPackage.pnpm.overrides);
  });

  it("resolves with afk's three-day release age, from its own pnpm-workspace.yaml", () => {
    expect(rootWorkspace.minimumReleaseAge).toBeGreaterThanOrEqual(4320);
    expect(runnerWorkspace.minimumReleaseAge).toBe(rootWorkspace.minimumReleaseAge);
    expect(runnerPackage.pnpm.minimumReleaseAge).toBeUndefined();
  });

  it("runs install scripts for node-pty alone", () => {
    expect(runnerPackage.pnpm.onlyBuiltDependencies).toEqual(["node-pty"]);
  });

  it("installs with afk's pnpm, frozen, and never through npm", () => {
    expect(runnerPackage.packageManager).toBe(rootPackage.packageManager);
    expect(dockerfile).toMatch(/pnpm install --frozen-lockfile --prod\b/);
    expect(dockerfile).not.toMatch(/\bnpm (install|i|pack)\b/);
  });

  it("pins the SDK and node-pty afk's own lockfile resolves, and the Playwright MCP local sessions run", () => {
    expect(runnerPackage.dependencies).toEqual({
      "@anthropic-ai/claude-agent-sdk": resolved(rootLock, "@anthropic-ai/claude-agent-sdk"),
      "@playwright/mcp": PLAYWRIGHT_MCP_PACKAGE.replace("@playwright/mcp@", ""),
      "node-pty": resolved(rootLock, "node-pty"),
    });
  });

  it("has a lockfile resolved from this package.json", () => {
    const importer = runnerLock.importers["."].dependencies as Record<string, { specifier: string }>;
    expect(Object.fromEntries(Object.entries(importer).map(([name, d]) => [name, d.specifier]))).toEqual(runnerPackage.dependencies);
    for (const name of Object.keys(runnerPackage.dependencies)) expect(resolved(runnerLock, name)).toBe(runnerPackage.dependencies[name]);
  });

  it("keeps the lockfile's musl build of the CLI, which the Dockerfile copies to bin/claude", () => {
    expect(runnerWorkspace.supportedArchitectures.libc).toEqual(expect.arrayContaining(["glibc", "musl"]));
    const sdk = runnerPackage.dependencies["@anthropic-ai/claude-agent-sdk"];
    for (const arch of ["arm64", "x64"]) expect(runnerLock.packages[`@anthropic-ai/claude-agent-sdk-linux-${arch}-musl@${sdk}`]?.resolution?.integrity).toMatch(/^sha512-/);
    expect(dockerfile).toContain("node_modules/@anthropic-ai/claude-agent-sdk-linux-$s-musl/claude /opt/afk/bin/claude");
  });
});
