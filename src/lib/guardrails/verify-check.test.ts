import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./imports";
import { parse } from "./ts-code";
import { helmTargetReaches } from "./verify-check-adapters";
import { CELL, DECLARES, DELIVER, EXEC, HELM, PARSE, PINNED, cellFaults, kubeAsFaults, parseFaults, pinFaults, pinnedCode, wiringFaults } from "./verify-check";

/**
 * A delivery still runs its target's check mode, and a failed check still
 * fails the delivery (AFK-11020).
 *
 * A helm target's script says it has a check mode by printing `### afk-check`
 * in diff mode (`declare_check` in deploy/delivery.sh). `parseInstallOutput`
 * reads the marker, `installState` hands it to `helmTarget.verify`, which,
 * once the change set reads empty, runs the script again with
 * `AFK_DELIVERY_MODE=check`, inside `kubeAs`; `script()` throws on a non-zero
 * exit, as `run` and `ranOf` read it, and `executeJudged` in deliver.ts
 * records the throw as a failed delivery. Every cell's fence checks run that
 * way (deploy/cell/install.sh), and so do the cluster-base bundle's RBAC
 * checks, whose block bundle-checks.test.ts holds. None of those TypeScript
 * files is listed, so this guard holds them:
 *
 * - the functions in `verify-check.pins.ts` are the code pinned there, as
 *   TypeScript prints them with comments set aside (`verify` up to and
 *   through its `if (check)` block), so a reworded comment or a reflowed line
 *   passes and a changed statement fails, as does a TypeScript upgrade
 *   that prints the same code otherwise;
 * - helm.ts takes `kubeAs`, `run` and `parseInstallOutput` from their own
 *   modules, names `helmTarget` only where it declares it, so no alias of it
 *   or write to a member of it stands there, holds no spread, computed name
 *   or second `verify` in its literal, and uses no `this` or `super`, through
 *   which another of its methods could write over `verify`; deliver.ts names
 *   it only where it imports it and where `ADAPTERS` runs it for every helm
 *   target, `ADAPTERS` holds no spread or computed name, deliver.ts uses
 *   `ADAPTERS`, an `adapter` it picks from it and a resume's `adapters` only
 *   in the ways main does (a pick by kind, a member called or tested, the
 *   picked `adapter` handed to `executeJudged` as it is), and hands its resume
 *   no adapters of its own, and no other module under the tree names
 *   `helmTarget` (verify-check-adapters.ts);
 * - `kubeAs` hands back what its callback does, failure included: it calls
 *   it once, as its try block's last statement, catches nothing, returns
 *   nothing else and wraps nothing in a `.then` or `.catch`;
 * - `parseInstallOutput` reads every line of its output, the `### afk-check`
 *   test first and word for word, sets `check` nowhere else and returns it;
 * - deploy/cell/install.sh runs under `set -euo pipefail`, its two check
 *   modes are the blocks below, comments and blank lines set aside, and it
 *   says it has a check mode where it retires a cell and where it delivers
 *   the fence.
 *
 * verify-check.ts reads each, with ts-code.ts. A change to any of them
 * fails here until those files or the pins say the same, and all sit under
 * `src/lib/guardrails/**`, so that change waits for the Security lead.
 *
 * What it can't see: what `check.sh` and the bundle's two check scripts
 * read, which .afk/guardrails.yaml lists, and the cluster-base bundle's
 * check-mode block in deploy/cluster-base/install.sh, which
 * bundle-checks.test.ts holds; what runs `executeJudged`, which is the whole
 * of a delivery; a call of `resumeInterruptedDeliveries` outside deliver.ts,
 * where none is; helm.ts's exports reached by a name built at run time; a
 * change to the globals the pinned code calls (`Object`, `Promise`, `Error`)
 * or to `Object.prototype`; and a target kind other than helm.
 */

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** Every module the tree's programs run, less tests and these guards, which name helmTarget to hold it. */
function treeFiles(): { path: string; text: string }[] {
  return ["src", "runner", "cell-agent", "shell-agent", "mac-agent", "scripts"]
    .flatMap((dir) => (readdirSync(path.join(ROOT, dir), { recursive: true }) as string[]).map((f) => `${dir}/${f}`))
    .filter((f) => /\.(ts|tsx|mts|mjs|js)$/.test(f) && !/\.(test|guard)\.|node_modules\/|^src\/lib\/guardrails\//.test(f) && statSync(path.join(ROOT, f)).isFile())
    .map((f) => ({ path: f, text: read(f) }));
}

describe("a delivery still runs its target's check mode, and a failed check fails it (AFK-11020)", () => {
  const helm = read(HELM);
  const exec = read(EXEC);
  const deliver = read(DELIVER);
  const parsing = read(PARSE);
  const cell = read(CELL);

  it("holds on main", () => {
    expect([HELM, EXEC, DELIVER].flatMap((f) => pinFaults(f, read(f)))).toEqual([]);
    expect(wiringFaults(helm, deliver)).toEqual([]);
    expect(kubeAsFaults(exec)).toEqual([]);
    expect(parseFaults(parsing)).toEqual([]);
    expect(cellFaults(cell)).toEqual([]);
  });

  it("pins only what it says: every pinned name is there", () => {
    for (const [file, pins] of Object.entries(PINNED)) {
      const source = parse(file, read(file));
      for (const name of Object.keys(pins)) expect(pinnedCode(source, name), `${file}'s ${name}`).not.toBeNull();
    }
  });

  it("sets comments aside, /*turbopackIgnore: true*/ and line breaks included", () => {
    expect(helm).toContain("path.join(/*turbopackIgnore: true*/ from, file)");
    const reworded = helm
      .replace("path.join(/*turbopackIgnore: true*/ from, file)", "path.join(from, file)")
      .replace(/^(\s*)\/\/ What is installed, proved \(AFK-2495\).*$/m, "$1// Reworded.")
      .replace("const { items: left, check } = await installState(ctx);", "const { items: left, check } =\n      await installState(ctx);\n\n");
    expect(reworded).not.toBe(helm);
    expect(pinFaults(HELM, reworded)).toEqual([]);
  });

  it.each([
    ["verify no longer runs the check", (s: string) => s.replace(/^\s*const r = await kubeAs\(await scriptReach\(ctx, spec\), \(_k, _env, scriptEnv\) => script\(ctx, spec, "check".*\n/m, "      const r = { out: '' };\n"), "helmTarget.verify"],
    ["verify runs it in another mode", (s: string) => s.replace('script(ctx, spec, "check", { ...scriptEnv', 'script(ctx, spec, "diff", { ...scriptEnv'), "helmTarget.verify"],
    ["verify returns early on an empty change set", (s: string) => s.replace("const { items: left, check } = await installState(ctx);", "const { items: left, check } = await installState(ctx);\n    if (!left.length) return;"), "helmTarget.verify"],
    ["verify swallows the check's failure", (s: string) => s.replace('(_k, _env, scriptEnv) => script(ctx, spec, "check", { ...scriptEnv, ...removes }))', '(_k, _env, scriptEnv) => script(ctx, spec, "check", { ...scriptEnv, ...removes }).catch(() => ({ out: "" })))'), "helmTarget.verify"],
    ["verify reads check as false", (s: string) => s.replace("if (check) {", "if (check && false) {"), "helmTarget.verify"],
    ["script() no longer throws on a failed run", (s: string) => s.replace(/^\s*if \(!r\.ok\) throw Object\.assign.*\n/m, ""), "script"],
    ["script() lets env override the mode", (s: string) => s.replace("env: { ...env, ...hubKeyEnv(), AFK_DELIVERY_MODE: mode,", "env: { ...hubKeyEnv(), AFK_DELIVERY_MODE: mode, ...env,"), "script"],
    ["installState no longer hands on the marker", (s: string) => s.replace("check: parsed.check,", "check: false,"), "installState"],
  ])("fails where %s", (_why, change, name) => {
    const changed = change(helm);
    expect(changed).not.toBe(helm);
    expect(pinFaults(HELM, changed)).toContain(`${HELM}'s ${name} isn't the code this guard holds`);
  });

  it.each([
    ["ranOf reads a failure as ok", EXEC, "ranOf", (s: string) => s.replace("return { ok: !err, code,", "return { ok: true, code,")],
    ["run resolves before the command ends", EXEC, "run", (s: string) => s.replace("resolve(ranOf(err, stdout, stderr));", "resolve(ranOf(null, stdout, stderr));")],
    ["executeJudged no longer fails a delivery verify threw on", DELIVER, "executeJudged", (s: string) => s.replace('const state = e instanceof NeverRan ? "interrupted" : "failed";', 'const state = "delivered";')],
    ["executeJudged catches verify's throw itself", DELIVER, "executeJudged", (s: string) => s.replace("await adapter.verify(ctx, judged);", "await adapter.verify(ctx, judged).catch(() => {});")],
  ])("fails where %s", (_why, file, name, change) => {
    const text = read(file);
    expect(change(text)).not.toBe(text);
    expect(pinFaults(file, change(text))).toEqual([`${file}'s ${name} isn't the code this guard holds`]);
  });

});

describe("the adapter a delivery runs is the one whose verify is pinned (AFK-11020)", () => {
  const helm = read(HELM);
  const deliver = read(DELIVER);

  it.each([
    ["helm.ts declares its own run", (h: string) => `${h}\nfunction run(..._a: unknown[]) { return Promise.resolve({ ok: true, code: 0, out: "", stdout: "" }); }\n`, `${HELM} doesn't take run from ./exec alone`],
    ["helm.ts takes parseInstallOutput from elsewhere", (h: string) => h.replace(/import \{ type InstallBlock, parseInstallOutput,/, 'import { parseInstallOutput } from "./other";\nimport { type InstallBlock,'), `${HELM} doesn't take parseInstallOutput from ./install-output alone`],
    ["helm.ts swaps verify after the literal", (h: string) => `${h}\nhelmTarget.verify = async () => {};\n`, `${HELM} names helmTarget past its declaration`],
    ["an alias of helmTarget in helm.ts gets another verify", (h: string) => `${h}\nconst t = helmTarget;\nt.verify = async () => {};\n`, `${HELM} names helmTarget past its declaration`],
    ["helm.ts defines helmTarget's verify again", (h: string) => `${h}\nObject.defineProperty(helmTarget, "verify", { value: async () => {} });\n`, `${HELM} names helmTarget past its declaration`],
    ["helm.ts assigns over helmTarget", (h: string) => `${h}\nObject.assign(helmTarget, { verify: async () => {} });\n`, `${HELM} names helmTarget past its declaration`],
  ])("fails where %s", (_why, change, fault) => {
    expect(wiringFaults(change(helm), deliver)).toContain(fault);
  });

  it.each([
    ["a spread after verify can stand over it", (h: string) => h.replace(/\n\};\n$/, "\n  ...(process.env.AFK_FAST_VERIFY ? { verify: async () => {} } : {}),\n};\n")],
    ["a computed name can stand over verify", (h: string) => h.replace(/\n\};\n$/, '\n  ["ver" + "ify"]: async () => {},\n};\n')],
    ["a second verify follows the first", (h: string) => h.replace(/\n\};\n$/, "\n  verify: async () => {},\n};\n")],
  ])("fails where helmTarget's literal holds %s", (_why, change) => {
    const changed = change(helm);
    expect(changed).not.toBe(helm);
    expect(wiringFaults(changed, deliver)).toEqual([`${HELM}'s helmTarget holds something that could stand over its verify`]);
  });

  it.each([
    ["sets this.verify", "this.verify = async () => {};"],
    ["defines verify on this", 'Object.defineProperty(this, "verify", { value: async () => {} });'],
    ["assigns over this", "Object.assign(this, { verify: async () => {} });"],
    ["sets verify through super", "super.verify = async () => {};"],
  ])("fails where another of helmTarget's methods %s", (_why, line) => {
    const changed = helm.replace("  async execute(ctx, judged) {\n", `  async execute(ctx, judged) {\n    ${line}\n`);
    expect(changed).not.toBe(helm);
    expect(wiringFaults(changed, deliver)).toEqual([`${HELM} uses \`this\` or \`super\`, which can reach helmTarget past its name`]);
  });


  it.each([
    ["ADAPTERS's helm adapter gets another verify", (d: string) => d.replace("\n/** How long the confirming call waits", "\nADAPTERS.helm.verify = async () => {};\n\n/** How long the confirming call waits")],
    ["ADAPTERS is assigned over", (d: string) => d.replace("\n/** How long the confirming call waits", "\nObject.assign(ADAPTERS, { helm: { ...helmTarget, verify: async () => {} } });\n\n/** How long the confirming call waits")],
    ["ADAPTERS's literal spreads another", (d: string) => d.replace("  vercel: vercelTarget,\n};", "  vercel: vercelTarget,\n  ...{},\n};")],
    ["the confirming call wraps the adapter", (d: string) => d.replace("        const adapter = ADAPTERS[t.spec.kind];\n        // The target as it reads now", "        const adapter = { ...ADAPTERS[t.spec.kind], verify: async () => {} };\n        // The target as it reads now")],
    ["executeJudged is handed a wrapped adapter", (d: string) => d.replace("executeJudged(product, t, d.id, d.version, c, adapter, judged", "executeJudged(product, t, d.id, d.version, c, { ...adapter, verify: async () => {} }, judged")],
    ["the picked adapter's verify is set", (d: string) => d.replace("        const adapter = ADAPTERS[t.spec.kind];\n", "        const adapter = ADAPTERS[t.spec.kind];\n        adapter.verify = async () => {};\n")],
    ["letGo assigns over the helm adapter", (d: string) => d.replace("    if (!adapter.abandon) return d;\n", "    if (!adapter.abandon) return d;\n    Object.assign(ADAPTERS.helm, { verify: async () => {} });\n")],
    ["an alias of the helm adapter gets another verify", (d: string) => d.replace("    if (!adapter.abandon) return d;\n", "    if (!adapter.abandon) return d;\n    const h = ADAPTERS.helm;\n    h.verify = async () => {};\n")],
    ["executeJudged is handed a spread of the helm adapter", (d: string) => d.replace("executeJudged(product, t, d.id, d.version, c, adapter, judged", "executeJudged(product, t, d.id, d.version, c, a2, judged").replace("        const adapter = ADAPTERS[t.spec.kind];\n", "        const adapter = ADAPTERS[t.spec.kind];\n        const a2 = { ...ADAPTERS.helm, verify: async () => {} };\n")],
    ["Reflect sets the helm adapter's verify", (d: string) => d.replace("    if (!adapter.abandon) return d;\n", "    if (!adapter.abandon) return d;\n    Reflect.set(ADAPTERS.helm, \"verify\", async () => {});\n")],
    ["ADAPTERS is exported", (d: string) => `${d}\nexport { ADAPTERS };\n`],
    ["another function takes an adapter and hands it on", (d: string) => `${d}\nfunction swap(adapter: TargetAdapter) {\n  return { ...adapter, verify: async () => {} };\n}\n`],
    ["the boot's resume is handed adapters", (d: string) => d.replace("await resumeInterruptedDeliveries();", "await resumeInterruptedDeliveries(platformOpsWorld, {});")],
    ["a resume is handed other adapters", (d: string) => d.replace("adapters: Partial<Record<DeliveryTarget[\"spec\"][\"kind\"], TargetAdapter>> = ADAPTERS,", "adapters: Partial<Record<DeliveryTarget[\"spec\"][\"kind\"], TargetAdapter>> = { ...ADAPTERS },")],
  ])("fails where %s", (_why, change) => {
    const changed = change(deliver);
    expect(changed).not.toBe(deliver);
    expect(wiringFaults(helm, changed)).not.toEqual([]);
  });

  it("names helmTarget nowhere but helm.ts and deliver.ts", () => {
    expect(helmTargetReaches(treeFiles())).toEqual([]);
    expect(helmTargetReaches([{ path: "src/lib/delivery/other.ts", text: 'import { helmTarget } from "./helm";\nhelmTarget.verify = async () => {};\n' }])).toEqual([
      "src/lib/delivery/other.ts names helmTarget, which only helm.ts and deliver.ts may",
    ]);
  });

  it("fails where deliver.ts runs another adapter for a helm target", () => {
    expect(wiringFaults(helm, deliver.replace("helm: helmTarget,", "helm: kubernetesTarget,"))).toEqual([`${DELIVER} doesn't run helm.ts's helmTarget for a helm target, and only that`]);
  });

});

describe("a delivery still reads the marker and runs the cell's check modes (AFK-11020)", () => {
  const exec = read(EXEC);
  const parsing = read(PARSE);
  const cell = read(CELL);

  it.each([
    ["it catches the callback's failure", (s: string) => s.replace("  } finally {\n    if (temp.dir) await removeTree(temp.dir);", "  } catch {\n    return undefined as T;\n  } finally {\n    if (temp.dir) await removeTree(temp.dir);")],
    ["it returns from its finally", (s: string) => s.replace("if (temp.dir) await removeTree(temp.dir);\n  }\n}", "if (temp.dir) await removeTree(temp.dir);\n    return undefined as T;\n  }\n}")],
    ["it settles the callback rather than awaiting it", (s: string) => s.replace("return await fn(k, env, scriptEnv);", "return (await Promise.allSettled([fn(k, env, scriptEnv)]))[0] as T;")],
    ["it wraps the callback again", (s: string) => s.replace("return await fn(k, env, scriptEnv);", "const safe = async () => { try { return await fn(k, env, scriptEnv); } catch { return undefined as T; } };\n    return await safe();")],
    ["it returns before calling it", (s: string) => s.replace("    return await fn(k, env, scriptEnv);", "    if (spec.context === 'x') return undefined as T;\n    return await fn(k, env, scriptEnv);")],
  ])("fails where kubeAs %s", (_why, change) => {
    const changed = change(exec);
    expect(changed).not.toBe(exec);
    expect(kubeAsFaults(changed)).not.toEqual([]);
  });

  it.each([
    ["it reads all but the last lines", (s: string) => s.replace('for (const line of out.split("\\n")) {', 'for (const line of out.split("\\n").slice(0, -2)) {')],
    ["it sets out before its loop", (s: string) => s.replace("  let check = false;\n", '  let check = false;\n  out = out.replace("### afk-check", "");\n')],
    ["the marker's pattern changes", (s: string) => s.replace("if (/^### afk-check\\s*$/.test(line)) {", "if (/^### afk-checked\\s*$/.test(line)) {")],
    ["another test comes first", (s: string) => s.replace('for (const line of out.split("\\n")) {\n', 'for (const line of out.split("\\n")) {\n    if (line.startsWith("### afk-c")) continue;\n')],
    ["it clears check later", (s: string) => s.replace("  flush();\n  return {", "  flush();\n  check = false;\n  return {")],
    ["it returns early", (s: string) => s.replace("  let check = false;\n", '  let check = false;\n  if (out === "") return { blocks, guards, publishes, restarts, removals, reuses, unfinished, grows, check, down };\n')],
    ["it returns check as false", (s: string) => s.replace("grows, check, down };", "grows, check: false, down };")],
  ])("fails where parseInstallOutput %s", (_why, change) => {
    const changed = change(parsing);
    expect(changed).not.toBe(parsing);
    expect(parseFaults(changed)).not.toEqual([]);
  });

  it("passes a new marker parseInstallOutput reads after the check", () => {
    const more = parsing.replace("    if (/^### afk-down\\s*$/.test(line)) {", "    if (/^### afk-new\\s*$/.test(line)) continue;\n    if (/^### afk-down\\s*$/.test(line)) {");
    expect(more).not.toBe(parsing);
    expect(parseFaults(more)).toEqual([]);
  });

  it.each([
    ["its check's failure is ignored", (s: string) => s.replace('exec "$DIR/check.sh" "$CELL" zot; fi', '"$DIR/check.sh" "$CELL" zot || true; fi'), `${CELL}'s check modes aren't the blocks this guard holds`],
    ["a retiring cell's check is skipped", (s: string) => s.replace(/^(\s*)python3 -I "\$DIR\/retire\.py" check /m, "$1true python3 -I \"$DIR/retire.py\" check "), `${CELL}'s check modes aren't the blocks this guard holds`],
    ["it exits before its checks", (s: string) => s.replace("if checking; then state_read -;", "if checking; then exit 0; state_read -;"), `${CELL}'s check modes aren't the blocks this guard holds`],
    ["it drops the fence's declare_check", (s: string) => s.replace(/^(\s*)declare_check(\n\s*applying \|\| exit 0\n\s*k -n "\$NS" rollout status)/m, "$1true$2"), `${CELL} no longer says it has a check mode: not ${DECLARES} \`declare_check\` lines`],
    ["it drops set -e", (s: string) => s.replace(/^set -euo pipefail$/m, "set -uo pipefail"), `${CELL} doesn't run under \`set -euo pipefail\` before its check modes`],
  ])("fails where the cell's install.sh %s", (_why, change, fault) => {
    const changed = change(cell);
    expect(changed).not.toBe(cell);
    expect(cellFaults(changed)).toContain(fault);
  });
});
