import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { elfMachine, forTarget, takesCpu } from "../../images/hub/natives.mjs";

/**
 * The hub image for two platforms from one `next build` (AFK-12417): the
 * Dockerfile's build stage on the builder's platform, and natives.mjs, which
 * makes the standalone tree the target's.
 */

const sh = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "images/hub/natives.mjs");
const AARCH64 = 183;
const X86_64 = 62;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An ELF header's first 20 bytes, little-endian, for `machine`, and some padding. */
function elf(machine: number): Buffer {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(machine, 18);
  return b;
}

function put(file: string, content: string | Buffer) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A standalone tree shaped as pnpm and Next leave it: sharp with both architectures' packages beside it, node-pty's traced build/Release alone, and a binding compiled for `ptyMachine`. */
function standalone(ptyMachine = X86_64) {
  const root = mkdtempSync(path.join(tmpdir(), "hub-natives-"));
  dirs.push(root);
  const pnpm = path.join(root, "node_modules/.pnpm");
  const pkg = (entry: string, name: string, json: object, files: Record<string, string | Buffer> = {}) => {
    const dir = path.join(pnpm, entry, "node_modules", name);
    put(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", ...json }));
    for (const [f, c] of Object.entries(files)) put(path.join(dir, f), c);
    return dir;
  };
  pkg("sharp@1.0.0", "sharp", {}, { "lib/index.js": "module.exports = 1;\n" });
  pkg("@img+sharp-linux-arm64@1.0.0", "@img/sharp-linux-arm64", { cpu: ["arm64"] }, { "lib/sharp.node": elf(AARCH64) });
  pkg("@img+sharp-linux-x64@1.0.0", "@img/sharp-linux-x64", { cpu: ["x64"] }, { "lib/sharp.node": elf(X86_64) });
  const img = path.join(pnpm, "sharp@1.0.0/node_modules/@img");
  mkdirSync(img, { recursive: true });
  symlinkSync("../../../@img+sharp-linux-arm64@1.0.0/node_modules/@img/sharp-linux-arm64", path.join(img, "sharp-linux-arm64"));
  symlinkSync("../../../@img+sharp-linux-x64@1.0.0/node_modules/@img/sharp-linux-x64", path.join(img, "sharp-linux-x64"));
  put(path.join(pnpm, "node-pty@1.1.0/node_modules/node-pty/build/Release/pty.node"), elf(ptyMachine));
  put(path.join(root, "server.js"), "// the server\n");
  return root;
}

/** A node-pty build/Release as the image's `pty` stage leaves it, compiled for `machine`. */
function ptyRelease(machine: number) {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-pty-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "pty.node"), elf(machine));
  return dir;
}

describe("a package's cpu, as npm and pnpm read it", () => {
  it("takes every cpu where none is named, only those named, and none refused with !", () => {
    expect(takesCpu(undefined, "x64")).toBe(true);
    expect(takesCpu([], "arm64")).toBe(true);
    expect(takesCpu(["arm64"], "arm64")).toBe(true);
    expect(takesCpu(["arm64"], "x64")).toBe(false);
    expect(takesCpu(["!arm64"], "x64")).toBe(true);
    expect(takesCpu(["!x64"], "x64")).toBe(false);
  });
});

describe("the standalone tree made a platform's (AFK-12417)", () => {
  it("drops the other cpu's packages and their links, swaps in the target's node-pty binding, and leaves only the target's ELF files", () => {
    const root = standalone(AARCH64);
    const lines = forTarget("amd64", root, ptyRelease(X86_64));
    const pnpm = path.join(root, "node_modules/.pnpm");
    expect(existsSync(path.join(pnpm, "@img+sharp-linux-arm64@1.0.0/node_modules/@img/sharp-linux-arm64"))).toBe(false);
    expect(existsSync(path.join(pnpm, "sharp@1.0.0/node_modules/@img/sharp-linux-x64/lib/sharp.node"))).toBe(true);
    expect(() => readFileSync(path.join(pnpm, "sharp@1.0.0/node_modules/@img/sharp-linux-arm64"))).toThrow(/ENOENT/);
    expect(elfMachine(path.join(pnpm, "node-pty@1.1.0/node_modules/node-pty/build/Release/pty.node"))).toBe(X86_64);
    expect(lines).toEqual([
      "dropped 1 package for another cpu: @img/sharp-linux-arm64@1.0.0",
      "node-pty's binding is amd64's: node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/build/Release",
      "every ELF file is for amd64",
    ]);
  });

  it("makes arm64's from the same tree", () => {
    const root = standalone(X86_64);
    forTarget("arm64", root, ptyRelease(AARCH64));
    const pnpm = path.join(root, "node_modules/.pnpm");
    expect(existsSync(path.join(pnpm, "sharp@1.0.0/node_modules/@img/sharp-linux-arm64/lib/sharp.node"))).toBe(true);
    expect(existsSync(path.join(pnpm, "@img+sharp-linux-x64@1.0.0/node_modules/@img/sharp-linux-x64"))).toBe(false);
    expect(elfMachine(path.join(pnpm, "node-pty@1.1.0/node_modules/node-pty/build/Release/pty.node"))).toBe(AARCH64);
  });

  it("fails on an ELF file for another machine that no package's cpu names, and on a binding compiled for the wrong one", () => {
    const stray = standalone();
    put(path.join(stray, "node_modules/.pnpm/other@1.0.0/node_modules/other/bin/tool"), elf(AARCH64));
    expect(() => forTarget("amd64", stray, ptyRelease(X86_64))).toThrow(/ELF files for another machine:\nnode_modules\/\.pnpm\/other@1\.0\.0\/node_modules\/other\/bin\/tool \(e_machine 183\)/);
    expect(() => forTarget("arm64", standalone(), ptyRelease(X86_64))).toThrow(/node-pty\/build\/Release\/pty\.node \(e_machine 62\)/);
  });

  it("fails where there is no node-pty binding to swap, no compiled one to swap in, or a platform afk doesn't build", () => {
    const root = standalone();
    rmSync(path.join(root, "node_modules/.pnpm/node-pty@1.1.0"), { recursive: true });
    expect(() => forTarget("amd64", root, ptyRelease(X86_64))).toThrow(/node-pty's binding is not in the server's tree/);
    const empty = mkdtempSync(path.join(tmpdir(), "hub-pty-"));
    dirs.push(empty);
    expect(() => forTarget("amd64", standalone(), empty)).toThrow(/holds no pty\.node compiled for amd64/);
    expect(() => forTarget("riscv64", standalone(), ptyRelease(X86_64))).toThrow(/no hub image for riscv64/);
  });

  it("runs as the Dockerfile's server stage runs it, failing by its exit code", async () => {
    const { stdout } = await sh("node", [SCRIPT, "amd64", standalone(), ptyRelease(X86_64)]);
    expect(stdout).toContain("afk hub natives: every ELF file is for amd64\n");
    await expect(sh("node", [SCRIPT, "arm64", standalone(), ptyRelease(X86_64)])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("afk hub natives: the server's tree for arm64 holds ELF files") });
  });
});

describe("the hub's Dockerfile (AFK-12417)", () => {
  const dockerfile = readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8");
  /** Each stage's text by its name, from its FROM to the next. */
  const stages = Object.fromEntries(
    dockerfile
      .split(/^(?=FROM )/m)
      .slice(1)
      .map((s) => [/^FROM .* AS (\S+)$/m.exec(s)?.[1] ?? "", s]),
  );

  it("runs next build once, in a stage on the builder's platform that names no target", () => {
    expect(stages.build).toMatch(/^FROM --platform=\$BUILDPLATFORM \$\{NODE_IMAGE\} AS build$/m);
    expect(stages.build).not.toMatch(/TARGET(ARCH|PLATFORM|OS|VARIANT)/);
    const builds = Object.entries(stages).filter(([, s]) => /\bpnpm build\b/.test(s)).map(([name]) => name);
    expect(builds).toEqual(["build"]);
    expect(stages.build).toContain("pnpm install --frozen-lockfile --cpu=arm64 --cpu=x64 --os=linux --libc=glibc");
  });

  it("makes the target's server tree on the builder's platform, with node-pty compiled on the target's, and the hub runs that tree", () => {
    expect(stages.server).toMatch(/^FROM --platform=\$BUILDPLATFORM \$\{NODE_IMAGE\} AS server$/m);
    expect(stages.server).toContain('RUN node /tmp/natives.mjs "$TARGETARCH" /server /pty-release');
    expect(stages.pty).toMatch(/^FROM \$\{NODE_IMAGE\} AS pty$/m);
    expect(stages.hub).toMatch(/^COPY --from=server --chown=node:node \/server \.\/$/m);
    expect(stages.hub).not.toMatch(/--from=build[^\n]*standalone/);
  });
});
