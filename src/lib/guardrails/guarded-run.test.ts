import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ROOT } from "./imports";
import { GUARDRAIL_CONFIG, checkRefusal, commandRefusal, fileRefusal, podRefusal, wholeRuns } from "./guarded-run";
import { GUARDRAIL_GUARDS } from "./vitest.config.mts";

/**
 * A landing still runs the guardrail guards whole (AFK-9262). This file runs
 * from their own config, so a branch that changes .afk/checks.yaml runs it
 * at its own landing by main's command, over the branch's copy read here.
 */

const CHECKS = path.join(ROOT, ".afk/checks.yaml");
const WRAP = (inner: string) => `sh scripts/cpu-use.sh 'echo 1000 > /proc/self/oom_score_adj && ${inner}'`;
const WHOLE = `node node_modules/vitest/vitest.mjs run --maxWorkers=1 --config ${GUARDRAIL_CONFIG} --reporter=default --reporter=./scripts/vitest-json-report.mts --outputFile.json=test-results/guardrails.json`;

const INSTALL = "corepack pnpm@10.34.9 install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --store-dir /cache/pnpm-store";
const REBUILD = "test -f node_modules/node-pty/build/Release/pty.node || corepack pnpm@10.34.9 rebuild node-pty --config.ignore-pnpmfile=true --store-dir /cache/pnpm-store";

const file = (check: string) => `image: x\nchecks:\n  guardrails:\n${check.replace(/^/gm, "    ")}\n`;

describe("the guardrail guards' run", () => {
  it("is in afk's checks.yaml: some landing check runs the config whole", () => {
    expect(wholeRuns(readFileSync(CHECKS, "utf8"))).not.toEqual([]);
  });

  it("is a config that reads nothing of the root config or a setup file, so no edit to vitest.config.mts reaches it", () => {
    const source = readFileSync(path.join(ROOT, GUARDRAIL_CONFIG), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["node:url", "vitest/config"]);
    expect(source).not.toMatch(/setupFiles|globalSetup|exclude|projects|mergeConfig/);
  });

  it("passes a check that runs it whole, bare or wrapped, by either --config form", () => {
    expect(wholeRuns(file(`run: ${JSON.stringify(WRAP(WHOLE))}\npod: quick`))).toEqual(["guardrails"]);
    expect(commandRefusal(`node node_modules/vitest/vitest.mjs run --config=${GUARDRAIL_CONFIG}`)).toBeNull();
    expect(commandRefusal(`node node_modules/vitest/vitest.mjs run -c ${GUARDRAIL_CONFIG}`)).toBeNull();
  });

  // AFK-9306: `pnpm exec` loads a root .pnpmfile.cjs the branch writes before
  // it runs anything, whatever its flags, and npx takes node-options from the
  // branch's .npmrc, so either could rewrite a guard before vitest reads it.
  it.each([
    `corepack pnpm exec vitest run --config ${GUARDRAIL_CONFIG}`,
    `pnpm exec vitest run --config ${GUARDRAIL_CONFIG}`,
    `corepack pnpm@10.34.9 exec vitest run --config ${GUARDRAIL_CONFIG}`,
    `npx vitest run --config ${GUARDRAIL_CONFIG}`,
    `npm exec vitest -- run --config ${GUARDRAIL_CONFIG}`,
  ])("fails a run launched by a package manager: %s", (inner) => {
    expect(commandRefusal(WRAP(inner))).toContain("through a package manager");
  });

  it("fails where the check is removed, or the file no longer parses as checks", () => {
    expect(wholeRuns("image: x\nchecks:\n  types:\n    run: tsc --noEmit\n")).toEqual([]);
    expect(wholeRuns("checks: nothing\n")).toEqual([]);
  });

  it.each([
    ["paths: [src]", "declares paths"],
    ["key: [src/**]", "declares a key"],
    ["shards: 2", "runs as shards"],
    ["on: schedule", "doesn't gate a landing"],
    ["where: mac", "doesn't run in the image"],
    ["env: { VITEST_INCLUDE: x }", "sets env of its own"],
    ["env: { NODE_OPTIONS: --require=./x.js }", "sets env of its own"],
    ["env: { PATH: ./x:/usr/bin }", "sets env of its own"],
    ["image: node:24", "runs in an image of its own"],
    ["build: { dockerfile: x }", "runs in an image of its own"],
  ])("fails a check that runs it whole but %s", (extra, why) => {
    expect(checkRefusal({ run: WHOLE, ...(parseYaml(extra) as Record<string, unknown>) })).toContain(why);
  });

  it.each(GUARDRAIL_GUARDS)("finds %s in the tree, so no step before this run deleted it", (file) => {
    expect(existsSync(path.join(ROOT, file))).toBe(true);
  });

  it("fails a whole run that runs after another check in its pod, or needs one", () => {
    const pod = (first: string) => `image: x\nchecks:\n${first}  guardrails:\n    run: ${JSON.stringify(WHOLE)}\n    pod: quick\n`;
    expect(wholeRuns(pod(""))).toEqual(["guardrails"]);
    expect(wholeRuns(pod("  types:\n    run: tsc --noEmit\n    pod: other\n"))).toEqual(["guardrails"]);
    const after = pod(`  guards:\n    run: ${JSON.stringify(WRAP("corepack pnpm exec vitest run --project guards && rm -f src/lib/guardrails/imports.test.ts"))}\n    pod: quick\n`);
    expect(wholeRuns(after)).toEqual([]);
    const doc = parseYaml(after) as { checks: Record<string, unknown> };
    expect(podRefusal("guardrails", doc.checks.guardrails, Object.entries(doc.checks))).toContain("runs after guards in pod quick");
    expect(checkRefusal({ run: WHOLE, needs: ["pool"] })).toContain("needs another check");
    expect(checkRefusal({ run: WHOLE, needs: [] })).toBeNull();
  });

  it("passes afk's own file-level env and setup", () => {
    expect(fileRefusal(parseYaml(readFileSync(CHECKS, "utf8")) as Record<string, unknown>)).toBeNull();
    expect(fileRefusal({ setup: ["echo 1000 > /proc/self/oom_score_adj", `sh scripts/cpu-use.sh '${INSTALL}'`, `sh scripts/cpu-use.sh '${REBUILD}'`] })).toBeNull();
  });

  // AFK-9306: corepack runs the pnpm a command names by version, so a branch
  // whose packageManager names another runs main's pnpm in setup all the same;
  // this keeps the pin and package.json in step, so a check pod and a Do's
  // clone run one pnpm.
  it("pins setup's pnpm to the version package.json's packageManager names", () => {
    const { packageManager } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { packageManager: string };
    const doc = parseYaml(readFileSync(CHECKS, "utf8")) as { setup: string[] };
    const pins = doc.setup.flatMap((s) => [...s.matchAll(/corepack (pnpm@\S+)/g)].map((m) => m[1]));
    expect(pins.length).toBeGreaterThan(0);
    expect(new Set(pins)).toEqual(new Set([packageManager]));
  });

  it.each([
    ["env: { VITEST_MODE: x }", "sets VITEST_MODE"],
    ["env: { PATH: ./x:/usr/bin }", "sets PATH"],
    ["env: { npm_config_prefix: ./x }", "sets npm_config_prefix"],
    ["env: { COREPACK_HOME: ./x }", "sets COREPACK_HOME to ./x"],
    ["env: { PNPM_HOME: ./x }", "sets PNPM_HOME"],
    ["setup: [\"rm -f src/lib/guardrails/imports.test.ts\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + INSTALL + "' && rm -rf src/lib/guardrails\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + INSTALL.replace("--frozen-lockfile ", "") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + INSTALL.replace("/cache/pnpm-store", "/cache/../work/x") + "'\"]", "in setup"],
    // AFK-9306: the branch's root lifecycle scripts, its .pnpmfile.cjs and its packageManager.
    ["setup: [\"sh scripts/cpu-use.sh '" + INSTALL.replace("--ignore-scripts ", "") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + INSTALL.replace("--ignore-pnpmfile ", "") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + INSTALL.replace("pnpm@10.34.9", "pnpm") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + REBUILD.replace(" node-pty --", " --pending --") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + REBUILD.replace("--config.ignore-pnpmfile=true ", "") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh '" + REBUILD.replace("pnpm@10.34.9", "pnpm") + "'\"]", "in setup"],
    ["setup: [\"sh scripts/cpu-use.sh 'corepack pnpm@10.34.9 install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --store-dir /cache/pnpm-store && pnpm run postinstall'\"]", "in setup"],
  ])("fails every check where the file's %s", (line, why) => {
    const text = `image: x\n${line}\nchecks:\n  guardrails:\n    run: ${JSON.stringify(WHOLE)}\n`;
    expect(wholeRuns(text)).toEqual([]);
    expect(fileRefusal(parseYaml(text) as Record<string, unknown>)).toContain(why);
  });

  it.each([
    [`node node_modules/vitest/vitest.mjs run --project guards`, "narrows the run with `--project`"],
    [`node node_modules/vitest/vitest.mjs run --maxWorkers=1`, "doesn't name"],
    [`node node_modules/vitest/vitest.mjs run --config vitest.config.mts`, "names another config"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} --project guards`, "narrows the run with `--project`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} --exclude=src/lib/guardrails/imports.test.ts`, "narrows"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} -t helm`, "narrows the run with `-t`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} src/lib/guardrails/imports.test.ts`, "narrows"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} --passWithNoTests`, "narrows"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} --reporter=./scripts/other-report.mts`, "narrows the run with `--reporter=./scripts/other-report.mts`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} --reporter=dot`, "narrows"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} --shard=1/2`, "narrows"],
    [`node node_modules/vitest/vitest.mjs list --config ${GUARDRAIL_CONFIG}`, "not `vitest run`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} || true`, "more than `&&`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG}; true`, "more than `&&`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} | tail`, "more than `&&`"],
    [`node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG} &`, "more than `&&`"],
    [`exit 0 && node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG}`, "runs `exit 0` beside vitest"],
    [`timeout 1 node node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG}`, "through something else"],
    [`echo vitest run --config ${GUARDRAIL_CONFIG}`, "through something else"],
    [`node --require ./x.cjs node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG}`, "through something else"],
    [`node ./node_modules/vitest/vitest.mjs run --config ${GUARDRAIL_CONFIG}`, "through something else"],
  ])("fails a command that stops a guard: %s", (inner, why) => {
    expect(commandRefusal(WRAP(inner))).toContain(why);
  });
});

