import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChecks } from "../src/lib/checks";
import { gatingChecks } from "../src/lib/landing-checks";
import { commandMatches, erasureProblems, guard, READERS, reachPast, runtimeImportsOnly, type Reader } from "./check-reach.mts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repo of `files`, its checks file holding `checks` and `shared`. */
function repo(files: Record<string, string>, checks: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "check-reach-"));
  made.push(root);
  const all = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], allowImportingTsExtensions: true, module: "esnext", moduleResolution: "bundler" }, include: ["src/**/*.ts"] }),
    ".afk/checks.yaml": `image: alpine:3\n${checks}`,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}

const typecheck: Record<string, Reader> = { t: { tsconfig: "tsconfig.json" } };
const declaring = (paths: string, shared = "") => `${shared}checks:\n  t:\n    run: tsc --noEmit\n    paths: ${paths}\n`;

describe("the reach guard (AFK-2436)", () => {
  it("passes a check whose program stays within its paths", async () => {
    const root = repo({ "src/a.ts": 'import { b } from "./lib/b.ts";\nexport const a = b;\n', "src/lib/b.ts": "export const b = 1;\n", "other/c.ts": "export const c = 1;\n" }, declaring("[src, tsconfig.json]"));
    const { ok, lines } = await guard(root, typecheck);
    expect(ok).toBe(true);
    expect(lines).toEqual(["t: reads 3 files of the repo, all within its paths"]);
  });

  it("refuses a check that imports past its paths, naming the file", async () => {
    const root = repo({ "src/a.ts": 'import { c } from "../other/c.ts";\nexport const a = c;\n', "other/c.ts": "export const c = 1;\n" }, declaring("[src, tsconfig.json]"));
    const { ok, lines } = await guard(root, typecheck);
    expect(ok).toBe(false);
    expect(lines).toEqual(["t reads 1 files outside its paths (src, tsconfig.json). Declare them, put what decides them in shared:, or stop it reading them:", "  other/c.ts"]);
  });

  it("counts a literal import() as a read", async () => {
    const root = repo({ "src/a.ts": 'export const a = () => import("../other/c.ts");\n', "other/c.ts": "export const c = 1;\n" }, declaring("[src, tsconfig.json]"));
    const { ok, lines } = await guard(root, typecheck);
    expect(ok).toBe(false);
    expect(lines[1]).toBe("  other/c.ts");
  });

  it("counts every form a file can take another in by, though it reads files as their imports alone (AFK-2935)", async () => {
    const root = repo(
      {
        "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true, types: [], allowJs: true, allowImportingTsExtensions: true, module: "esnext", moduleResolution: "bundler" }, include: ["src/**/*.ts", "src/**/*.js"] }),
        "src/a.ts": '/// <reference path="../other/ref.d.ts" />\nexport * from "../other/r.ts";\nimport type { T } from "../other/t.ts";\nexport type U = T | typeof import("../other/tq.ts");\n',
        "src/b.js": 'const j = require("../other/j.js");\nmodule.exports = j;\n',
        "other/ref.d.ts": "declare const ref: number;\n",
        "other/r.ts": "export const r = 1;\n",
        "other/t.ts": "export type T = 1;\n",
        "other/tq.ts": "export const tq = 1;\n",
        "other/j.js": "module.exports = 1;\n",
      },
      declaring("[src, tsconfig.json]"),
    );
    const { ok, lines } = await guard(root, typecheck);
    expect(ok).toBe(false);
    expect(lines.slice(1)).toEqual(["  other/j.js", "  other/r.ts", "  other/ref.d.ts", "  other/t.ts", "  other/tq.ts"]);
  });

  it("refuses an include glob that takes in files past its paths", async () => {
    const root = repo({ "src/a.ts": "export const a = 1;\n", "src/lib/b.ts": "export const b = 1;\n" }, declaring("[src/a.ts, tsconfig.json]"));
    const { ok, lines } = await guard(root, typecheck);
    expect(ok).toBe(false);
    expect(lines.slice(1)).toEqual(["  src/lib/b.ts"]);
  });

  it("lets shared:, the checks file and lockfiles stand outside a check's paths", async () => {
    const root = repo({ "src/a.ts": 'import { c } from "../other/c.ts";\nexport const a = c;\n', "other/c.ts": "export const c = 1;\n" }, declaring("[src]", "shared: [other, tsconfig.json]\n"));
    expect((await guard(root, typecheck)).ok).toBe(true);
    expect(reachPast([".afk/checks.yaml", "pnpm-lock.yaml", "web/package-lock.json", "src/a.ts", "x.ts"], ["src"], [])).toEqual(["x.ts"]);
  });

  it("refuses a declaring check it has no reader for, and one whose command its reader doesn't read", async () => {
    const root = repo({ "src/a.ts": "export const a = 1;\n" }, "checks:\n  t:\n    run: tsc --noEmit -p other.json\n    paths: [src]\n  u:\n    run: make\n    paths: [src]\n");
    const { ok, lines } = await guard(root, typecheck);
    expect(ok).toBe(false);
    expect(lines).toEqual([
      "t declares paths, and its command isn't the one its reader reads (tsc by tsconfig.json): make them agree",
      "u declares paths, and nothing here can say what it reads: give it a reader in scripts/check-reach.mts, or declare no paths",
    ]);
  });

  it("reads scripts/typecheck.mjs as the script and each program it runs, its configs among them (AFK-8638)", async () => {
    const files = {
      "tsconfig.lib.json": JSON.stringify({ extends: "./tsconfig.json", include: ["src/lib/**/*.ts"] }),
      "tsconfig.rest.json": JSON.stringify({ extends: "./tsconfig.json", include: ["src/*.ts"] }),
      "src/lib/b.ts": "export const b = 1;\n",
      "src/a.ts": 'import { c } from "../other/c.ts";\nexport const a = c;\n',
      "other/c.ts": "export const c = 1;\n",
    };
    const programs: Record<string, Reader> = { t: { typecheck: { name: "app", tsconfigs: ["tsconfig.lib.json", "tsconfig.rest.json"] } } };
    const check = (paths: string) => `checks:\n  t:\n    run: sh scripts/cpu-use.sh 'next typegen && node scripts/typecheck.mjs app'\n    paths: ${paths}\n`;
    const past = await guard(repo(files, check("[src, scripts/typecheck.mjs, tsconfig.json]")), programs);
    expect(past.ok).toBe(false);
    expect(past.lines.slice(1)).toEqual(["  other/c.ts", "  tsconfig.lib.json", "  tsconfig.rest.json"]);
    expect(await guard(repo(files, check('[src, other, scripts/typecheck.mjs, tsconfig.json, "tsconfig.*.json"]')), programs)).toEqual({ ok: true, lines: ["t: reads 7 files of the repo, all within its paths"] });
    expect(commandMatches(programs.t, "node scripts/typecheck.mjs mac")).toBe(false);
    expect(commandMatches(programs.t, "tsc --noEmit")).toBe(false);
  });

  it("says so where no check declares paths", async () => {
    const root = repo({}, "checks:\n  t:\n    run: tsc --noEmit\n");
    expect(await guard(root, typecheck)).toEqual({ ok: true, lines: ["no check declares paths, so every check runs on every landing"] });
  });

  it("reads a command as its reader's only where it names the same project or tsconfig", () => {
    expect(commandMatches({ vitest: "mac" }, "corepack pnpm exec vitest run --maxWorkers=2 --project mac")).toBe(true);
    expect(commandMatches({ vitest: "mac" }, "vitest run --project=mac")).toBe(true);
    expect(commandMatches({ vitest: "mac" }, "vitest run")).toBe(false);
    expect(commandMatches({ vitest: "mac" }, "vitest run --project mac --project app")).toBe(false);
    expect(commandMatches({ tsconfig: "tsconfig.json" }, "next typegen && tsc --noEmit")).toBe(true);
    expect(commandMatches({ tsconfig: "tsconfig.json" }, "tsc --noEmit -p mac-agent/tsconfig.json")).toBe(false);
    expect(commandMatches({ tsconfig: "mac-agent/tsconfig.json" }, "tsc --noEmit -p mac-agent/tsconfig.json")).toBe(true);
    expect(commandMatches({ tsconfig: "mac-agent/tsconfig.json" }, "tsc --noEmit")).toBe(false);
    // Through the CPU wrapper (AFK-4325), the command inside it is the one read.
    expect(commandMatches({ vitest: "mac" }, "sh scripts/cpu-use.sh 'vitest run --project mac'")).toBe(true);
    expect(commandMatches({ tsconfig: "mac-agent/tsconfig.json" }, "sh scripts/cpu-use.sh 'tsc --noEmit -p mac-agent/tsconfig.json'")).toBe(true);
    expect(commandMatches({ tsconfig: "mac-agent/tsconfig.json" }, "sh scripts/cpu-use.sh 'tsc --noEmit'")).toBe(false);
  });

  it("reads a vitest project run through a script that names it as the script's command alone (AFK-11886)", () => {
    expect(commandMatches(READERS.suite!, "sh scripts/cpu-use.sh 'echo 1000 > /proc/self/oom_score_adj && node --import tsx scripts/suite-select/run.mts --maxWorkers=10 --reporter=default'")).toBe(true);
    expect(commandMatches(READERS.suite!, "node --import tsx scripts/suite-select/run.mts --project mac")).toBe(false);
    expect(commandMatches(READERS.suite!, "corepack pnpm exec vitest run --project app")).toBe(false);
  });

  const terraform: Record<string, Reader> = { tf: { terraform: "mods" } };
  const tfCheck = (paths: string) => `checks:\n  tf:\n    run: for m in mods/*/; do terraform -chdir="$m" init -backend=false && terraform -chdir="$m" test || exit 1; done\n    paths: ${paths}\n`;

  it("reads a Terraform module's files and the local modules it and its tests source (AFK-2669)", async () => {
    const files = {
      "mods/a/main.tf": 'module "p" {\n  source = "./pool"\n}\n',
      "mods/a/pool/main.tf": "locals {}\n",
      "mods/a/tests/a.tftest.hcl": 'run "x" {\n  module {\n    source = "../shared/fixture"\n  }\n}\n',
      "mods/a/.terraform.lock.hcl": "\n",
      "mods/untested/main.tf": 'module "q" {\n  source = "../../other/q"\n}\n',
      "mods/shared/fixture/main.tf": 'module "deep" {\n  source = "../../../other/deep"\n}\n',
      "other/deep/main.tf": "locals {}\n",
      "other/deep/README.md": "not read\n",
    };
    const { ok, lines } = await guard(repo(files, tfCheck("[mods]")), terraform);
    // A test's module source resolves from the module under test (mods/a/../shared), and what it sources in turn.
    expect(ok).toBe(false);
    expect(lines).toEqual(["tf reads 1 files outside its paths (mods). Declare them, put what decides them in shared:, or stop it reading them:", "  other/deep/main.tf"]);
    expect((await guard(repo(files, tfCheck("[mods, other/deep]")), terraform)).lines).toEqual(["tf: reads 6 files of the repo, all within its paths"]);
  });

  it("refuses a Terraform reader over a directory with no tested module", async () => {
    await expect(guard(repo({ "mods/a/main.tf": "locals {}\n" }, tfCheck("[mods]")), terraform)).rejects.toThrow("mods holds no module with a tests/ directory");
  });

  it("reads a command as the Terraform reader's only where it tests that directory's modules", () => {
    expect(commandMatches({ terraform: "mods" }, 'for m in mods/*/; do terraform -chdir="$m" test; done')).toBe(true);
    expect(commandMatches({ terraform: "mods" }, 'for m in mods/*/; do terraform -chdir="$m" validate; done')).toBe(false);
    expect(commandMatches({ terraform: "mods" }, 'for m in other/*/; do terraform -chdir="$m" test; done')).toBe(false);
  });

  const locks: Record<string, Reader> = { cache: { locks: { script: "inst.sh", dirs: ["mods", "ex"] } } };
  const lockKeyed = (key: string) => `checks:\n  cache:\n    run: sh inst.sh mods ex\n    keep: [/cache/p]\n    key: ${key}\n`;

  it("holds a provider install's key to its script and every lock file under its directories (AFK-5108)", async () => {
    const files = { "inst.sh": "true\n", "mods/a/.terraform.lock.hcl": "\n", "mods/a/main.tf": "locals {}\n", "ex/r/.terraform.lock.hcl": "\n" };
    const narrow = await guard(repo(files, lockKeyed("[inst.sh, mods/**/.terraform.lock.hcl]")), locks);
    expect(narrow.lines).toEqual(["cache reads 1 files its key doesn't name (inst.sh, mods/**/.terraform.lock.hcl), so a change to them would serve a stale output. Name them in its key, or stop it reading them:", "  ex/r/.terraform.lock.hcl"]);
    expect((await guard(repo(files, lockKeyed("[inst.sh, mods/**/.terraform.lock.hcl, ex/**/.terraform.lock.hcl]")), locks)).lines).toEqual(["cache: reads 3 files of the repo, all within its key"]);
    expect(commandMatches(locks.cache, "sh scripts/cpu-use.sh 'sh inst.sh mods ex'")).toBe(true);
    expect(commandMatches(locks.cache, "sh inst.sh mods")).toBe(false);
    expect(commandMatches(locks.cache, "sh inst.sh mods ex more")).toBe(false);
  });

  it("holds a fetching script's key to the script and the files named as its opens (AFK-7448)", async () => {
    const sh: Record<string, Reader> = { bins: { sh: { script: "get.sh", args: ["/cache/b"], opens: ["fetch.sh", "pins.txt"] } } };
    const files = { "get.sh": "true\n", "fetch.sh": "true\n", "pins.txt": "v1\n" };
    const at = (key: string) => `checks:\n  bins:\n    run: sh get.sh /cache/b\n    keep: [/cache/b]\n    key: ${key}\n`;
    expect((await guard(repo(files, at("[get.sh, fetch.sh]")), sh)).lines).toEqual(["bins reads 1 files its key doesn't name (get.sh, fetch.sh), so a change to them would serve a stale output. Name them in its key, or stop it reading them:", "  pins.txt"]);
    expect((await guard(repo(files, at("[get.sh, fetch.sh, pins.txt]")), sh)).lines).toEqual(["bins: reads 3 files of the repo, all within its key"]);
    expect(commandMatches(sh.bins, "sh scripts/cpu-use.sh 'sh get.sh /cache/b'")).toBe(true);
    expect(commandMatches(sh.bins, "sh get.sh /cache/other")).toBe(false);
  });

  const keyed = (key: string) => `checks:\n  pool:\n    run: node --import tsx src/make.ts /cache/out\n    keep: [/cache/out]\n    key: ${key}\n`;
  const node: Record<string, Reader> = { pool: { node: ["src/make.ts", "src/child.ts"] } };
  const made2 = { "src/make.ts": 'import { a } from "./lib/a.ts";\nexport const m = a;\n', "src/lib/a.ts": "export const a = 1;\n", "src/child.ts": 'import { c } from "../other/c.ts";\nexport const x = c;\n', "other/c.ts": "export const c = 1;\n" };

  it("holds a key to every file its check reads, the scripts it spawns' too, and fails a key too narrow (AFK-4130)", async () => {
    const narrow = await guard(repo(made2, keyed("[src/make.ts, tsconfig.json]")), node);
    expect(narrow.ok).toBe(false);
    expect(narrow.lines).toEqual([
      "pool reads 3 files its key doesn't name (src/make.ts, tsconfig.json), so a change to them would serve a stale output. Name them in its key, or stop it reading them:",
      "  other/c.ts",
      "  src/child.ts",
      "  src/lib/a.ts",
    ]);
    expect(await guard(repo(made2, keyed("[src, other, tsconfig.json]")), node)).toEqual({ ok: true, lines: ["pool: reads 5 files of the repo, all within its key"] });
  });

  it("lets nothing of shared: stand outside a key, as it does outside paths, but the checks file and lockfiles", async () => {
    const root = repo(made2, `shared: [other]\n${keyed("[src, tsconfig.json]")}`);
    const { ok, lines } = await guard(root, node);
    expect(ok).toBe(false);
    expect(lines.slice(1)).toEqual(["  other/c.ts"]);
  });

  it("refuses a keyed check it has no reader for", async () => {
    const { ok, lines } = await guard(repo(made2, keyed("[src]")), {});
    expect(ok).toBe(false);
    expect(lines).toEqual(["pool declares a key, and nothing here can say what it reads: give it a reader in scripts/check-reach.mts, or declare no key"]);
  });

  it("reads a command as a node reader's only where it runs that script under tsx", () => {
    expect(commandMatches({ node: ["scripts/pglite-pool.mts"] }, "echo 1000 > /proc/self/oom_score_adj && node --import tsx scripts/pglite-pool.mts /cache/pglite-pool")).toBe(true);
    expect(commandMatches({ node: ["scripts/pglite-pool.mts"] }, "node --import tsx scripts/pglite-pool.mts.bak /x")).toBe(false);
    expect(commandMatches({ node: ["scripts/pglite-pool.mts"] }, "node scripts/pglite-pool.mts /x")).toBe(false);
  });

  it("has a reader for each of afk's own declaring checks, matching its command", () => {
    const file = parseChecks(readFileSync(path.join(__dirname, "../.afk/checks.yaml"), "utf8"));
    const named = gatingChecks(file).filter((c) => c.paths || c.key);
    expect(named.map((c) => c.name).sort()).toEqual(Object.keys(READERS).sort());
    for (const c of named) expect([c.name, commandMatches(READERS[c.name], c.run ?? "")]).toEqual([c.name, true]);
    // The guard itself declares none, so it runs on every landing.
    expect(gatingChecks(file).find((c) => c.name === "reach")?.paths).toBeNull();
  });
});

describe("the run-time read of a vitest project (AFK-8351)", () => {
  it("leaves out only what compiling erases: type-only imports and exports, and import() in a type", () => {
    const text = [
      'import type { A } from "./type-only";',
      'import { type B, type C } from "./all-types";',
      'import d, { type E } from "./default-beside";',
      'import * as ns from "./namespace";',
      'import { type F, g } from "./one-value";',
      'import {} from "./empty";',
      'import "./side-effect";',
      'export type { H } from "./export-type";',
      'export { type I } from "./export-all-types";',
      'export { j } from "./export-value";',
      'export * from "./export-star";',
      'export type K = typeof import("./type-position");',
      'const l = () => import("./dynamic");',
      'vi.mock("./mocked");',
      'vi.importActual("./actual");',
      '/// <reference path="./referenced.d.ts" />',
    ].join("\n");
    expect(runtimeImportsOnly(text, "a.ts")).toBe(
      ["./default-beside", "./namespace", "./one-value", "./empty", "./side-effect", "./export-value", "./export-star", "./dynamic", "./mocked", "./actual"].map((s) => `import ${JSON.stringify(s)};`).join("\n"),
    );
    expect(runtimeImportsOnly('/// <reference path="./r.d.ts" />\nconst j = require("./j.js");\n', "b.js")).toBe('import "./j.js";');
  });

  it("reads a type-only import as a typecheck's read and not as a vitest project's", async () => {
    const files = {
      "src/a.test.ts": 'import type { T } from "../other/t.ts";\nimport { v } from "../other/v.ts";\nexport const a: T = v;\n',
      "other/t.ts": "export type T = 1;\n",
      "other/v.ts": "export const v = 1;\n",
      "vitest.config.mts": 'export default { test: { projects: [{ test: { name: "p", include: ["src/**/*.test.ts"] } }] } };\n',
    };
    const checks = "checks:\n  t:\n    run: tsc --noEmit\n    paths: [src, tsconfig.json]\n  p:\n    run: vitest run --project p\n    paths: [src, tsconfig.json]\n";
    const { ok, lines } = await guard(repo(files, checks), { t: { tsconfig: "tsconfig.json" }, p: { vitest: "p" } });
    expect(ok).toBe(false);
    expect(lines).toEqual([
      "t reads 2 files outside its paths (src, tsconfig.json). Declare them, put what decides them in shared:, or stop it reading them:",
      "  other/t.ts",
      "  other/v.ts",
      "p reads 2 files outside its paths (src, tsconfig.json). Declare them, put what decides them in shared:, or stop it reading them:",
      "  other/v.ts",
      "  vitest.config.mts",
    ]);
  });

  it("holds a vitest project to the files it opens and the scripts it spawns, as their imports run", async () => {
    const files = {
      "src/a.test.ts": "export const a = 1;\n",
      "scripts/pool.ts": 'import type { T } from "../other/t.ts";\nimport { v } from "../other/v.ts";\nexport const p: T = v;\n',
      "other/t.ts": "export type T = 1;\n",
      "other/v.ts": "export const v = 1;\n",
      "fixtures/f.yaml": "a: 1\n",
      "vitest.config.mts": 'export default { test: { projects: [{ test: { name: "p", include: ["src/**/*.test.ts"] } }] } };\n',
    };
    const checks = "checks:\n  p:\n    run: vitest run --project p\n    paths: [src, scripts, tsconfig.json, vitest.config.mts]\n";
    const { lines } = await guard(repo(files, checks), { p: { vitest: "p", spawns: ["scripts/pool.ts"], opens: ["fixtures/f.yaml"] } });
    expect(lines.slice(1)).toEqual(["  fixtures/f.yaml", "  other/v.ts"]);
  });

  it("fails where a tsconfig keeps type-only imports' loads, since the run-time read rests on their erasure", async () => {
    const files = {
      "src/a.test.ts": "export const a = 1;\n",
      "web/tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
      "vitest.config.mts": 'export default { test: { projects: [{ test: { name: "p", include: ["src/**/*.test.ts"] } }] } };\n',
    };
    const checks = "checks:\n  p:\n    run: vitest run --project p\n    paths: [src, web, tsconfig.json, vitest.config.mts]\n";
    const { ok, lines } = await guard(repo(files, checks), { p: { vitest: "p" } });
    expect(ok).toBe(false);
    expect(lines[0]).toBe("web/tsconfig.json sets verbatimModuleSyntax, so an import the vitest readers leave out as type-only may still load: take it out, or read vitest projects as their whole program");
    expect(erasureProblems(path.join(__dirname, ".."))).toEqual([]);
  });

  it("fails where a vitest config turns Vite's module runner off, so node's own import loads each file", async () => {
    const files = {
      "src/a.test.ts": "export const a = 1;\n",
      "vitest.config.mts": 'export default { test: { experimental: { viteModuleRunner: false }, projects: [{ extends: true, test: { name: "p", include: ["src/**/*.test.ts"] } }] } };\n',
    };
    const checks = "checks:\n  p:\n    run: vitest run --project p\n    paths: [src, tsconfig.json, vitest.config.mts]\n";
    await expect(guard(repo(files, checks), { p: { vitest: "p" } })).rejects.toThrow(`vitest's "p" project turns Vite's module runner off`);
  });
});
