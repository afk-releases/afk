import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { helmRun, helmTemplate } from "./helm-template.fixture";

/**
 * The chart tests' renders, one for each distinct chart, values and
 * arguments in a file (AFK-13616): what a kept render gives is helm's own, and
 * a chart or file changed under the same path renders again.
 */

// Where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A chart of its own for each test, so no test meets a render another kept: `x` refuses "bad". */
function chart(tag: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-helm-template-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "c/templates"), { recursive: true });
  writeFileSync(path.join(dir, "c/Chart.yaml"), `apiVersion: v2\nname: c\nversion: 0.1.0\n`);
  writeFileSync(path.join(dir, "c/values.yaml"), `x: one\n`);
  writeFileSync(
    path.join(dir, "c/templates/cm.yaml"),
    `{{- if eq .Values.x "bad" }}{{ fail "x is bad" }}{{- end }}
apiVersion: v1
kind: ConfigMap
metadata: { name: ${tag} }
data:
  x: {{ .Values.x | quote }}
  file: {{ .Values.file | default "" | quote }}
`,
  );
  return dir;
}

/** helm on the PATH behind a stand-in that counts its calls, for this test. */
function counted(): () => number {
  const bin = mkdtempSync(path.join(tmpdir(), "afk-helm-calls-"));
  const real = execFileSync("sh", ["-c", "command -v helm"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(bin, "helm"), `#!/bin/sh\necho call >> "${bin}/calls"\nexec "${real}" "$@"\n`);
  chmodSync(path.join(bin, "helm"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  onTestFinished(() => {
    process.env.PATH = before;
    rmSync(bin, { recursive: true, force: true });
  });
  return () => (existsSync(path.join(bin, "calls")) ? readFileSync(path.join(bin, "calls"), "utf8").split("\n").filter(Boolean).length : 0);
}

describe.skipIf(!helm)("a chart test's helm template (AFK-13616)", () => {
  it("gives helm's own output, byte for byte, for a render it has already made, and runs helm once for it", () => {
    const dir = chart("same");
    const args = ["template", "f", path.join(dir, "c"), "--set", "x=two"];
    const own = execFileSync("helm", args, { encoding: "utf8" });
    const calls = counted();
    expect(helmTemplate(args)).toBe(own);
    expect(helmTemplate([...args])).toBe(own);
    expect(helmRun(args)).toEqual({ status: 0, stdout: own, stderr: "" });
    expect(calls()).toBe(1);
  });

  it("renders again once the chart's content changes under the same path, a file added to it too", () => {
    const dir = chart("changed");
    const args = ["template", "f", path.join(dir, "c")];
    const calls = counted();
    expect(helmTemplate(args)).toContain('x: "one"');
    writeFileSync(path.join(dir, "c/values.yaml"), `x: three\n`);
    expect(helmTemplate(args)).toContain('x: "three"');
    writeFileSync(path.join(dir, "c/templates/more.yaml"), `apiVersion: v1\nkind: Secret\nmetadata: { name: more }\n`);
    expect(helmTemplate(args)).toContain("kind: Secret");
    expect(helmTemplate(args)).toBe(execFileSync("helm", args, { encoding: "utf8" }));
    expect(calls()).toBe(4);
  });

  it("renders again once a values file or a --set-file file changes under the same path", () => {
    const dir = chart("files");
    const values = path.join(dir, "v.yaml");
    const file = path.join(dir, "file.txt");
    writeFileSync(values, "x: four\n");
    writeFileSync(file, "first");
    const args = ["template", "f", path.join(dir, "c"), "-f", values, "--set-file", `file=${file}`];
    const calls = counted();
    expect(helmTemplate(args)).toMatch(/x: "four"\n {2}file: "first"/);
    writeFileSync(file, "second");
    expect(helmTemplate(args)).toMatch(/file: "second"/);
    writeFileSync(values, "x: five\n");
    expect(helmTemplate(args)).toMatch(/x: "five"/);
    expect(helmTemplate(args)).toMatch(/x: "five"\n {2}file: "second"/);
    expect(calls()).toBe(3);
  });

  it("renders a chart copied into another directory with the same content once", () => {
    const dir = chart("copied");
    const other = mkdtempSync(path.join(tmpdir(), "afk-helm-template-"));
    onTestFinished(() => rmSync(other, { recursive: true, force: true }));
    cpSync(path.join(dir, "c"), path.join(other, "c"), { recursive: true });
    const calls = counted();
    const first = helmTemplate(["template", "f", path.join(dir, "c")]);
    expect(helmTemplate(["template", "f", path.join(other, "c")])).toBe(first);
    expect(calls()).toBe(1);
  });

  it("keeps a refusal, throwing it again as execFileSync throws it, with its status and stderr", () => {
    const dir = chart("refused");
    const args = ["template", "f", path.join(dir, "c"), "--set", "x=bad"];
    let own: any;
    try {
      execFileSync("helm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      own = e;
    }
    expect(own.status).toBe(1);
    const calls = counted();
    for (let i = 0; i < 2; i++) {
      let thrown: any;
      try {
        helmTemplate(args);
      } catch (e) {
        thrown = e;
      }
      expect(thrown.message).toBe(own.message);
      expect([thrown.status, thrown.stdout, thrown.stderr]).toEqual([own.status, own.stdout, own.stderr]);
    }
    const spawned = spawnSync("helm", args, { encoding: "utf8" });
    expect(helmRun(args)).toEqual({ status: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr });
    expect(calls()).toBe(2);
  });

  it("keeps nothing of a helm that couldn't start", () => {
    const dir = chart("unstarted");
    const args = ["template", "f", path.join(dir, "c")];
    const before = process.env.PATH;
    process.env.PATH = dir;
    try {
      expect(() => helmTemplate(args)).toThrow(/ENOENT/);
    } finally {
      process.env.PATH = before;
    }
    expect(helmTemplate(args)).toContain('x: "one"');
  });
});
