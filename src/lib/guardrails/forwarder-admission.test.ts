import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ROOT, parseModule } from "./imports";
import { GUARDRAILS_PATH, guardedAmong, parseGuardrails } from "./manifest";

/**
 * Whom the cell agent's build forwarders admit stays in a listed file
 * (AFK-10583).
 *
 * The step forwarder admits a fenced build's RUN steps by a step credential,
 * from the addresses of its client's fenced BuildKit pods, and the push
 * forwarder admits a build's push by the repository its sign-in may push
 * under. Those decisions are cell-agent/forwarder-admission.mts's, which
 * .afk/guardrails.yaml lists, and agent.mts, which it doesn't, only wires
 * them up. So this fails where one of the deciders is declared in an
 * unlisted cell-agent file, or where the agent's two methods that call them
 * do more than call them: either would let a change to whom they admit land
 * without the Security lead's verdict.
 */

const ADMISSION = "cell-agent/forwarder-admission.mts";

/** What decides whom the forwarders admit, each a top-level declaration of ADMISSION's. */
export const DECIDERS = ["StepForwarder", "runningAddresses", "fencedBuildkitPods", "pushScopeOf", "STEP_SOURCES_MS", "STEP_SOURCES_STALE_MS"];

/** The agent's methods that only call a decider, each with the one it calls. */
export const WIRING: Record<string, string> = { pushScope: "pushScopeOf", fencedBuildkitAddresses: "fencedBuildkitPods" };

const HOW =
  "Whom the cell agent's step and push forwarders admit is decided in cell-agent/forwarder-admission.mts, which .afk/guardrails.yaml lists, so a change to it waits for the Security lead (AFK-10583). Put the decider back there, and leave agent.mts only calling it.";

/** The names a module declares at its top level. */
function topLevelNames(source: ts.SourceFile): string[] {
  const names: string[] = [];
  for (const s of source.statements) {
    if ((ts.isClassDeclaration(s) || ts.isFunctionDeclaration(s)) && s.name) names.push(s.name.text);
    else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
  }
  return names;
}

/** Whether a method's body is one return of a call, somewhere in which `callee` is called, with no string or template of its own. */
function onlyCalls(body: ts.Block | undefined, callee: string): boolean {
  if (!body || body.statements.length !== 1) return false;
  const only = body.statements[0];
  if (!ts.isReturnStatement(only) || !only.expression) return false;
  let calls = false;
  let words = false;
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === callee) calls = true;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) words = true;
    ts.forEachChild(n, walk);
  };
  walk(only.expression);
  return calls && !words;
}

/** What breaks the rule in `sources`, each an unlisted file by its repo-relative path. */
export function admissionFaults(sources: Map<string, ts.SourceFile>): string[] {
  const faults: string[] = [];
  for (const [file, source] of sources) {
    for (const name of topLevelNames(source)) if (DECIDERS.includes(name)) faults.push(`${file} declares ${name}`);
    const visit = (n: ts.Node): void => {
      if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.name.text in WIRING && !onlyCalls(n.body, WIRING[n.name.text])) {
        faults.push(`${file}'s ${n.name.text} does more than return ${WIRING[n.name.text]}'s answer`);
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return faults;
}

const parse = (text: string) => ts.createSourceFile("x.mts", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);

describe("whom the cell agent's forwarders admit (AFK-10583)", () => {
  const patterns = parseGuardrails(readFileSync(path.join(ROOT, GUARDRAILS_PATH), "utf8"));

  it("is decided in a file .afk/guardrails.yaml lists, which declares every decider", () => {
    expect(guardedAmong([ADMISSION], patterns)).toEqual([ADMISSION]);
    const declared = topLevelNames(parseModule(path.join(ROOT, ADMISSION)));
    expect(DECIDERS.filter((d) => !declared.includes(d)), HOW).toEqual([]);
  });

  it("is decided nowhere else in the cell agent, whose methods only call it", () => {
    const unlisted = readdirSync(path.join(ROOT, "cell-agent"))
      .filter((f) => /\.m?ts$/.test(f) && !/\.(test|fixture)\.m?ts$/.test(f))
      .map((f) => `cell-agent/${f}`)
      .filter((f) => guardedAmong([f], patterns).length === 0);
    expect(unlisted).toContain("cell-agent/agent.mts");
    const faults = admissionFaults(new Map(unlisted.map((f) => [f, parseModule(path.join(ROOT, f))])));
    expect(faults, HOW).toEqual([]);
  });

  it("fails a decider declared again in an unlisted file, or a method that decides for itself", () => {
    const moved = parse(`
      export class StepForwarder {}
      export function runningAddresses(pods: any[]) { return []; }
      class Agent {
        pushScope(a: string) { if (!a) return null; return pushScopeOf(a, this.pushTokens); }
        async fencedBuildkitAddresses(c: any) { return runningAddresses(await this.kube.list(\`/api/v1/namespaces/x/pods?labelSelector=app\`)); }
      }`);
    expect(admissionFaults(new Map([["cell-agent/agent.mts", moved]]))).toEqual([
      "cell-agent/agent.mts declares StepForwarder",
      "cell-agent/agent.mts declares runningAddresses",
      "cell-agent/agent.mts's pushScope does more than return pushScopeOf's answer",
      "cell-agent/agent.mts's fencedBuildkitAddresses does more than return fencedBuildkitPods's answer",
    ]);
    const wired = parse(`
      class Agent {
        pushScope(a: string) { return pushScopeOf(a, this.pushTokens); }
        async fencedBuildkitAddresses(c: any) { return runningAddresses(await this.kube.list(fencedBuildkitPods(this.cfg.namespace, c))); }
      }`);
    expect(admissionFaults(new Map([["cell-agent/agent.mts", wired]]))).toEqual([]);
  });
});
