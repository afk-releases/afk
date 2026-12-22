import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

// The leader goes last (AFK-5470): deploy/hub/lead-last.sh with kubectl
// stood in. It marks the pod the door's slice names dearer to delete than
// the other servers, so a rollout stops the old standby first, and it never
// fails a delivery.
const DEPLOY = path.join(__dirname, "../../../deploy");
const KEY = "controller.kubernetes.io/pod-deletion-cost";

type Cluster = {
  /** The pod the slice's first endpoint names, or "" for none; null where the slice can't be read. */
  leader: string | null;
  pods: string[] | null;
  /** Pods whose annotate is refused, as one gone between the read and the patch. */
  refuse?: string[];
};

const run = ({ leader, pods, refuse = [] }: Cluster) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-lead-last-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(
    path.join(dir, "bin/kubectl"),
    `#!/bin/sh
echo "$*" >> "${dir}/calls.log"
case "$*" in
  *"get endpointslice afk-hub-leader"*) ${leader === null ? "echo 'forbidden' >&2; exit 1" : `printf %s '${leader}'`} ;;
  *"get pods -l app=afk-hub"*) ${pods === null ? "exit 1" : `printf '${pods.map((p) => `${p}\\n`).join("")}'`} ;;
${refuse.map((p) => `  *"annotate pod ${p} "*) echo 'NotFound' >&2; exit 1 ;;`).join("\n")}
  *"annotate pod "*) echo annotated ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  const r = spawnSync("bash", [path.join(DEPLOY, "hub/lead-last.sh"), "afk-example", "afk"], {
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}` },
  });
  const log = existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf8") : "";
  const annotates = log
    .split("\n")
    .filter((c) => c.includes(" annotate pod "))
    .map((c) => c.replace(/^--context afk-example -n afk annotate pod /, ""));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, annotates };
};

describe("the hub's leader goes last at a rollout (AFK-5470)", () => {
  it("marks the pod the door's slice names and clears the mark on the other server", () => {
    const r = run({ leader: "afk-hub-a-lead", pods: ["afk-hub-a-stand", "afk-hub-a-lead"] });
    expect(r.status).toBe(0);
    expect(r.annotates).toEqual([`afk-hub-a-lead ${KEY}=1000 --overwrite`, `afk-hub-a-stand ${KEY}-`]);
    expect(r.stdout).toContain(`marked the leader afk-hub-a-lead (${KEY}=1000), so it goes last`);
    expect(r.stdout).toContain("cleared afk-hub-a-stand, so it goes first");
  });

  it("clears a mark a takeover left on the pod that now stands by", () => {
    // The last install marked x; x has since lost the lease to y.
    const r = run({ leader: "afk-hub-y", pods: ["afk-hub-x", "afk-hub-y"] });
    expect(r.annotates).toEqual([`afk-hub-y ${KEY}=1000 --overwrite`, `afk-hub-x ${KEY}-`]);
  });

  it.each([
    ["the slice can't be read", { leader: null, pods: ["afk-hub-a"] }, "the door's slice couldn't be read"],
    ["the slice names no server (a first install, a handover)", { leader: "", pods: ["afk-hub-a"] }, "the door's slice names no server"],
    ["the pods can't be listed", { leader: "afk-hub-a", pods: null }, "the servers' pods couldn't be listed"],
    ["the leader the slice names has gone (a server stopped first)", { leader: "afk-hub-old", pods: [] }, "the leader afk-hub-old isn't running"],
    ["the leader goes between the read and the patch", { leader: "afk-hub-a", pods: ["afk-hub-a", "afk-hub-b"], refuse: ["afk-hub-a"] }, "the leader afk-hub-a couldn't be marked"],
  ] as [string, Cluster, string][])("skips without failing where %s", (_, cluster, why) => {
    const r = run(cluster);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(`lead-last: ${why}, so the rollout chooses which server goes first\n`);
    // Nothing is cleared, so no pod is left cheaper than another: the rollout chooses as it did before.
    expect(r.annotates).toEqual(cluster.refuse ? [`${cluster.refuse[0]} ${KEY}=1000 --overwrite`] : []);
  });

  it("says so and carries on where a standby can't be cleared", () => {
    const r = run({ leader: "afk-hub-a", pods: ["afk-hub-a", "afk-hub-b"], refuse: ["afk-hub-b"] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("marked the leader afk-hub-a");
    expect(r.stdout).toContain("lead-last: afk-hub-b couldn't be cleared");
  });

  it("runs from install.sh in apply mode only, after the server is stopped first and just before the release", () => {
    const sh = readFileSync(path.join(DEPLOY, "hub/install.sh"), "utf8");
    const call = sh.indexOf('if applying; then bash "$DIR/lead-last.sh" "$CTX" afk || true; fi');
    expect(call).toBeGreaterThan(sh.indexOf("k -n afk wait --for=condition=complete job/afk-home-share"));
    expect(call).toBeLessThan(sh.indexOf("\ncnpg_release afk-hub afk "));
    expect(sh.slice(call, sh.indexOf("\ncnpg_release afk-hub afk "))).not.toMatch(/\n\s*k |h upgrade/);
  });
});
