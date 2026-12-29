import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COREFILE_KIND, COREFILE_MADE, COREFILE_REWRITTEN, REWRITES, TEMPLATE, ca, calls, run, sandbox } from "./up.fixture";

// The local sample's CoreDNS (AFK-15203): the afk.localhost rewrites, and
// every AAAA query answered in the cluster with no records, each put in by a
// check of its own, run in the sandbox of up.fixture.ts.
describe("deploy/local's Corefile", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const corefile = (sb: { dir: string }) => readFileSync(path.join(sb.dir, "Corefile"), "utf8");
  const count = (text: string, line: string) => text.split("\n").filter((l) => l === line).length;
  const applies = (sb: { calls: string }) =>
    calls(sb).filter((c) => c.includes("create configmap coredns") || c.includes("rollout restart deployment/coredns"));

  it("up.sh on a new cluster adds the rewrites and the AAAA template once each, and restarts CoreDNS once", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "Corefile"), COREFILE_KIND);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(count(corefile(sb), TEMPLATE)).toBe(1);
    for (const line of REWRITES) expect(count(corefile(sb), line)).toBe(1);
    expect(corefile(sb)).toBe(COREFILE_MADE);
    expect(calls(sb).filter((c) => c.includes("rollout restart deployment/coredns"))).toHaveLength(1);
  });

  it("up.sh on a sample whose Corefile already holds the rewrites adds the template once and keeps the rewrites", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "Corefile"), COREFILE_REWRITTEN);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(count(corefile(sb), TEMPLATE)).toBe(1);
    for (const line of REWRITES) expect(count(corefile(sb), line)).toBe(1);
    expect(corefile(sb)).toBe(COREFILE_MADE);
    expect(calls(sb).filter((c) => c.includes("rollout restart deployment/coredns"))).toHaveLength(1);
  });

  it("up.sh counts the template added by hand on three lines right after ready as present, and changes nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const byHand = COREFILE_REWRITTEN.replace("    ready\n", "    ready\n    template IN AAAA . {\n        rcode NOERROR\n    }\n");
    writeFileSync(path.join(sb.dir, "Corefile"), byHand);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(corefile(sb)).toBe(byHand);
    expect(applies(sb)).toEqual([]);
  });

  it("a second run of up.sh leaves the Corefile as it was and restarts nothing", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "Corefile"), COREFILE_KIND);
    expect(run(sb, "up.sh").status).toBe(0);
    const made = corefile(sb);
    writeFileSync(sb.calls, "");
    const again = run(sb, "up.sh");
    expect(again.status, again.out).toBe(0);
    expect(corefile(sb)).toBe(made);
    expect(applies(sb)).toEqual([]);
  });
});
