import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COMPOSE_FILES, composeSource, KIT_FILES, SIM_KIT_FILES } from "./journey-kit";
import { RECORDING_MAX_BYTES, RECORDING_MAX_FILES } from "./recording-bundle";

/**
 * What a simulator journey's recording job takes to its Mac (AFK-1864,
 * AFK-3651), held to what the Mac agent, which imports nothing of afk's,
 * accepts. The agent is read as text, as setup-mac.test.ts reads it, since
 * afk's typecheck leaves it to its own, and this file runs in the `mac`
 * project, whose paths take in mac-agent. That the server's build carries
 * the compose files is journey-kit.test.ts's, in `app`, which reads
 * next.config.ts.
 */
const agent = readFileSync(path.join(process.cwd(), "mac-agent", "agent.mts"), "utf8");
const KIT_NAMES = [...(/export const KIT_NAMES = new Set\(\[([^\]]+)\]\)/.exec(agent)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const pinned = (name: string) => /^export const (\w+) = (.+);$/m.exec(agent.slice(agent.indexOf(`export const ${name} =`)))?.[2];

describe("a recording's kit", () => {
  it("sends only files the Mac agent knows by name", () => {
    expect([...KIT_FILES, ...SIM_KIT_FILES, ...COMPOSE_FILES].sort()).toEqual(KIT_NAMES.sort());
  });

  it("composes from files that import nothing but each other beside them, by `./<name>.ts`, so they run flat in a job", () => {
    for (const f of COMPOSE_FILES) {
      const text = readFileSync(path.join(composeSource(), f), "utf8");
      // A type import is erased with its types; a value import must be a node: module or one of the others.
      for (const [, spec] of text.matchAll(/^import\s+(?!type\b)[^"']*["']([^"']+)["']/gm)) {
        if (spec.startsWith("node:")) continue;
        expect(COMPOSE_FILES, `${f} imports ${spec}`).toContain(spec.replace(/^\.\//, ""));
      }
    }
  });

  it("draws labels with the sharp afk's own lockfile pins", () => {
    const lock = readFileSync(path.join(process.cwd(), "pnpm-lock.yaml"), "utf8");
    expect(`"${/^ {2}sharp@([\d.]+):$/m.exec(lock)?.[1]}"`).toBe(pinned("SHARP_VERSION"));
  });

  it("comes back in a bundle the agent caps where afk does", () => {
    expect([pinned("BUNDLE_MAX_BYTES"), pinned("BUNDLE_MAX_FILES")]).toEqual(["64 * 1024 ** 2", "16"]);
    expect([RECORDING_MAX_BYTES, RECORDING_MAX_FILES]).toEqual([64 * 1024 ** 2, 16]);
  });
});
