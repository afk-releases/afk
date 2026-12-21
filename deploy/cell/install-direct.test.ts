import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * install.sh's direct path (a cell's first install, the local sample's, a
 * full copy's), run from a copy of the cell's scripts against a stand-in
 * kubectl, helm, curl and package.sh, and stand-ins for the two Python
 * scripts that read and write the cell's Zot (AFK-7337). Each records what
 * it was asked, so the test reads where the agent's image comes from and
 * how it reaches the cell's Zot.
 */

const DEPLOY = path.join(__dirname, "..");
const IMAGE = `afk/agent:25faba43cd76@sha256:${"c".repeat(64)}`;
const HUB_IMAGE = `afk/agent:0123456789ab@sha256:${"a".repeat(64)}`;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const FAKE = String.raw`import json, os, sys
tool, args = sys.argv[1], sys.argv[2:]
while args and args[0] in ("--context", "--kube-context"):
    args = args[2:]
work = os.environ["FAKE_WORK"]
with open(os.path.join(work, "calls"), "a") as f:
    f.write(" ".join([tool] + args) + "\n")
def has(name):
    return os.path.exists(os.path.join(work, name))
if tool == "curl":
    print(200, end="")
    sys.exit(0)
# A queue a test writes, one answer a call: the last one answers every call after it.
def pop(name):
    q = os.path.join(work, name)
    if not os.path.exists(q):
        return ""
    lines = [l for l in open(q).read().split("\n") if l]
    if len(lines) > 1:
        open(q, "w").write("\n".join(lines[1:]) + "\n")
    return lines[0] if lines else ""
if tool == "helm":
    if args[:2] == ["show", "values"]:
        print('agentImage: "' + open(os.path.join(work, "stamped")).read() + '"')
    elif args[:2] == ["history", "afk-cell"]:
        line = pop("history")
        if line in ("", "none"):
            sys.exit("Error: release: not found")
        rev, status, chart = line.split()
        print(json.dumps([{"revision": int(rev), "status": status, "chart": chart}]))
    elif args[:3] == ["get", "values", "afk-cell"]:
        print(json.dumps({"chart": {"version": "9.9.9"}} if has("agent-values") else {"part": "cell"}))
    elif args[:3] == ["upgrade", "--install", "afk-cell"]:
        line = pop("upgrade")
        if line == "busy":
            sys.exit("Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress")
        if line == "fail":
            sys.exit("Error: UPGRADE FAILED: the API server refused it")
        if line:
            print("STATUS: deployed\nREVISION: " + line)
    sys.exit(0)
ns = None
if args[:1] == ["-n"]:
    ns, args = args[1], args[2:]
if args[:1] == ["port-forward"]:
    import time; time.sleep(3); sys.exit(0)
if args[:3] == ["get", "deploy", "afk-hub"]:
    print(os.environ.get("FAKE_HUB_IMAGE", ""), end="")
elif args[:2] == ["create", "namespace"]:
    print("apiVersion: v1\nkind: Namespace")
elif args[:1] == ["apply"]:
    body = sys.stdin.read()
    if body.startswith("{"):
        if has("apply-fails"):
            sys.exit("the Secret's apply failed")
        open(os.path.join(work, "applied.json"), "a").write(body)
elif args[:3] == ["get", "service", "zot"]:
    sys.exit(0 if has("cell-runs") else 1)
elif args[:3] == ["get", "secret", "zot-builder"]:
    sys.exit(0 if has("builder-secret") else 1)
elif args[:2] == ["get", "secret"] or args[:2] == ["get", "configmap"]:
    sys.exit(1)
elif args[:1] == ["exec"]:
    print("join-token")
`;

function direct(o: { runs?: boolean; secret?: boolean; file?: boolean; applyFails?: boolean; image?: string; hubImage?: string; held?: string[]; copies?: boolean; history?: string[]; upgrade?: string[]; agentValues?: boolean; bound?: number }) {
  const root = mkdtempSync(path.join(tmpdir(), "afk-direct-"));
  dirs.push(root);
  const deploy = path.join(root, "deploy");
  mkdirSync(path.join(deploy, "cell"), { recursive: true });
  for (const f of ["cell/install.sh", "delivery.sh"]) copyFileSync(path.join(DEPLOY, f), path.join(deploy, f));
  // package.sh as it stamps: the image it was handed, which helm show values then reads.
  writeFileSync(
    path.join(deploy, "cell/package.sh"),
    `#!/usr/bin/env bash\nprintf '%s' "\${AFK_AGENT_IMAGE:-}" > "$FAKE_WORK/stamped"\nmkdir -p "$(dirname "$0")/dist" && : > "$(dirname "$0")/dist/afk-cell-9.9.9.tgz"\necho "9.9.9 sha256:fixture"\n`,
  );
  // agent-image-held.py answers from a queue, one line a read: "" for held, else what is missing.
  writeFileSync(path.join(root, "held"), (o.held ?? [""]).join("\n") + "\n");
  writeFileSync(
    path.join(deploy, "cell/agent-image-held.py"),
    `import os, sys\nq = os.path.join(os.environ["FAKE_WORK"], "held")\nlines = open(q).read().split("\\n")\nopen(q, "w").write("\\n".join(lines[1:]) if len(lines) > 2 else lines[0] + "\\n")\nopen(os.path.join(os.environ["FAKE_WORK"], "calls"), "a").write("held " + " ".join(sys.argv[2:]) + "\\n")\nif lines[0]:\n    print(lines[0]); sys.exit(1)\n`,
  );
  writeFileSync(
    path.join(deploy, "cell/zot-copy.py"),
    `import os, sys\nw = os.environ["FAKE_WORK"]\nauth = os.environ.get("ZOT_COPY_TO_AUTH_FILE", "")\nopen(os.path.join(w, "copies"), "a").write(" ".join(sys.argv[1:]) + "|" + auth + "|" + (open(auth).read() if auth else "") + "|" + (oct(os.stat(auth).st_mode & 0o777) if auth else "") + "\\n")\n${o.copies === false ? 'sys.exit("finish 401")' : 'print("done")'}\n`,
  );
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(root, "fake.py"), FAKE);
  for (const tool of ["kubectl", "helm", "curl"]) writeFileSync(path.join(bin, tool), `#!/usr/bin/env bash\nexec python3 -I "${root}/fake.py" ${tool} "$@"\n`);
  for (const f of ["deploy/cell/package.sh", "bin/kubectl", "bin/helm", "bin/curl"]) chmodSync(path.join(root, f), 0o755);
  const cellDir = path.join(root, "cells/fixture");
  mkdirSync(cellDir, { recursive: true });
  writeFileSync(path.join(cellDir, "values.yaml"), "name: fixture\n");
  writeFileSync(path.join(cellDir, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=kind\nHUB_KUBE_CONTEXT=kind\nCELL_VALUES=values.yaml\n");
  if (o.runs) writeFileSync(path.join(root, "cell-runs"), "");
  if (o.secret) writeFileSync(path.join(root, "builder-secret"), "");
  if (o.applyFails) writeFileSync(path.join(root, "apply-fails"), "");
  if (o.history) writeFileSync(path.join(root, "history"), o.history.join("\n") + "\n");
  if (o.upgrade) writeFileSync(path.join(root, "upgrade"), o.upgrade.join("\n") + "\n");
  if (o.agentValues) writeFileSync(path.join(root, "agent-values"), "");
  const builder = path.join(root, "state/zot-builder");
  mkdirSync(path.dirname(builder));
  const r = spawnSync("bash", [path.join(deploy, "cell/install.sh"), cellDir], {
    cwd: root,
    encoding: "utf8",
    // A loop that never ends fails its case rather than the run.
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_WORK: root,
      FAKE_HUB_IMAGE: o.hubImage ?? "",
      AFK_DELIVERY_MODE: "apply",
      AFK_AGENT_IMAGE: o.image ?? "",
      AFK_CELL_ZOT_BUILDER_FILE: o.file ? builder : "",
      AFK_CELL_SETTLE_POLL: "0.05",
      AFK_CELL_SETTLE_BOUND: String(o.bound ?? 30),
    },
  });
  const read = (f: string) => (existsSync(path.join(root, f)) ? readFileSync(path.join(root, f), "utf8") : "");
  return { ...r, root, builder, calls: read("calls"), stamped: read("stamped"), applied: read("applied.json"), copies: read("copies") };
}

const upgrades = (calls: string) => calls.split("\n").filter((c) => c.startsWith("helm upgrade --install")).map((c) => c.split(" ")[3]);

describe("a cell's direct install runs the agent from its own image (AFK-7337)", () => {
  it("stamps the image the caller names, else the one the live hub names, and refuses where neither names one", () => {
    expect(direct({ image: IMAGE, runs: true }).stamped).toBe(IMAGE);
    const fromHub = direct({ hubImage: HUB_IMAGE, runs: true });
    expect(fromHub.status, fromHub.stderr).toBe(0);
    expect(fromHub.stamped).toBe(HUB_IMAGE);
    const none = direct({ runs: true });
    expect(none.status).toBe(2);
    expect(none.stderr).toMatch(/names no agent image, and AFK_AGENT_IMAGE names none/);
    expect(upgrades(none.calls)).toEqual([]);
  });

  it("reads a running cell's Zot for the image before anything installs, which syncs it through its agent, and mints and copies nothing", () => {
    const r = direct({ image: IMAGE, runs: true, file: true, secret: true });
    expect(r.status, r.stderr).toBe(0);
    const calls = r.calls.split("\n");
    expect(calls.findIndex((c) => c.startsWith("held "))).toBeLessThan(calls.findIndex((c) => c.startsWith("helm upgrade")));
    expect(upgrades(r.calls)).toEqual(["afk-cell-fence", "afk-cell"]);
    expect(r.copies).toBe("");
    expect(existsSync(r.builder)).toBe(false);
    expect(r.calls).not.toMatch(/get secret zot-builder -o|jsonpath=\{\.data/);
  });

  it("refuses a running cell whose Zot can't get the image, installing nothing and naming the hand copy", () => {
    const r = direct({ image: IMAGE, runs: true, held: [`${IMAGE.split("@")[0]} is not in the cell's Zot`] });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`runs the agent from ${IMAGE}`);
    expect(r.stderr).toContain("The agent's image, copied by hand");
    expect(upgrades(r.calls)).toEqual([]);
  });

  it("mints a new cell's builder password into the caller's file alone, copies the image in with it once the Zot is up, remakes the agent's pod, and deletes the file", () => {
    const r = direct({ image: IMAGE, file: true, held: ["missing", ""] });
    expect(r.status, r.stderr).toBe(0);
    const [args, authFile, auth, mode] = r.copies.trim().split("|");
    expect(mode).toBe("0o600");
    expect(args).toBe(`afk afk-cell-fixture afk/agent 25faba43cd76 kind afk/agent@sha256:${"c".repeat(64)}`);
    expect(authFile).toBe(r.builder);
    expect(auth).toMatch(/^builder:[A-Za-z0-9_-]{32}$/);
    const password = auth.slice("builder:".length);
    // Never on a command line: the Secret is applied from stdin, with Helm's marks so the chart's release takes it over.
    expect(r.calls).not.toContain(password);
    const secret = JSON.parse(r.applied);
    expect(Buffer.from(secret.data.password, "base64").toString()).toBe(password);
    expect(secret.metadata).toMatchObject({ name: "zot-builder", namespace: "afk-cell-fixture", labels: { "app.kubernetes.io/managed-by": "Helm" }, annotations: { "meta.helm.sh/release-name": "afk-cell" } });
    const calls = r.calls.split("\n");
    expect(calls.findIndex((c) => c.includes("apply -f -"))).toBeLessThan(calls.findIndex((c) => c.startsWith("helm upgrade")));
    expect(calls.findIndex((c) => c.includes("rollout status deploy/zot"))).toBeGreaterThan(calls.findIndex((c) => c.startsWith("helm upgrade --install afk-cell ")));
    expect(r.calls).toContain("-n afk-cell-fixture delete pod -l app=afk-cell-agent --wait=false");
    expect(existsSync(r.builder)).toBe(false);
  });

  it("deletes the minted file where the copy fails too, and leaves the agent's pod alone", () => {
    const r = direct({ image: IMAGE, file: true, held: ["missing"], copies: false });
    expect(r.status).not.toBe(0);
    expect(r.calls).not.toContain("delete pod");
    expect(existsSync(r.builder)).toBe(false);
  });

  it("deletes the minted file where the Secret's apply fails, before anything installs", () => {
    const r = direct({ image: IMAGE, file: true, applyFails: true, held: ["missing"] });
    expect(r.status).not.toBe(0);
    expect(upgrades(r.calls)).toEqual([]);
    expect(existsSync(r.builder)).toBe(false);
  });

  it("mints nothing where a new cell's Secret is already there, and refuses a new cell it can't copy into, after installing it, naming the hand copy", () => {
    for (const o of [{ file: true, secret: true }, { file: false }]) {
      const r = direct({ image: IMAGE, ...o, held: ["missing"] });
      expect(r.status).toBe(2);
      expect(r.applied).toBe("");
      expect(r.copies).toBe("");
      expect(upgrades(r.calls)).toEqual(["afk-cell-fence", "afk-cell"]);
      expect(r.stderr).toContain("the agent waits for it");
      expect(r.stderr).toContain("The agent's image, copied by hand");
    }
  });
});


describe("a rerun's direct install lands the cell's values after the agent's own upgrade (AFK-14622)", () => {
  const AT = "afk-cell-9.9.9";
  const cellUpgrades = (calls: string) => upgrades(calls).filter((r) => r === "afk-cell").length;

  it("installs a cell's first release at once, where afk-cell has none yet", () => {
    const r = direct({ image: IMAGE, file: true, history: ["none", `1 deployed ${AT}`], upgrade: ["1"], held: ["missing", ""] });
    expect(r.status, r.stderr).toBe(0);
    expect(cellUpgrades(r.calls)).toBe(1);
    expect(r.stdout).toContain("afk-cell revision 1, this run's, is the newest");
  });

  it("says where the agent upgraded itself first, and installs over it once", () => {
    const r = direct({ image: IMAGE, runs: true, agentValues: true, history: [`5 deployed ${AT}`, `6 deployed ${AT}`], upgrade: ["6"] });
    expect(r.status, r.stderr).toBe(0);
    expect(cellUpgrades(r.calls)).toBe(1);
    expect(r.stdout).toContain("the cell's agent upgraded afk-cell to 9.9.9 itself before this run's install (revision 5)");
  });

  it("says where its own last install is all there is, and installs again", () => {
    const r = direct({ image: IMAGE, runs: true, history: [`5 deployed ${AT}`, `6 deployed ${AT}`], upgrade: ["6"] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("afk-cell already runs 9.9.9 (revision 5, this script's last install)");
    expect(r.stdout).not.toContain("upgraded afk-cell to 9.9.9 itself");
  });

  it("waits while the agent's upgrade is still writing the release, then installs once", () => {
    const pending = `5 pending-upgrade ${AT}`;
    const r = direct({ image: IMAGE, runs: true, agentValues: true, history: [pending, pending, `5 deployed ${AT}`, `6 deployed ${AT}`], upgrade: ["6"] });
    expect(r.status, r.stderr).toBe(0);
    expect(cellUpgrades(r.calls)).toBe(1);
    expect(r.stdout.match(/is upgrading afk-cell itself \(revision 5, pending-upgrade\): waiting for it to settle/g)).toHaveLength(1);
    const calls = r.calls.split("\n");
    // Only once the third read finds revision 5 deployed.
    const reads = calls.flatMap((c, i) => (c.startsWith("helm history afk-cell") ? [i] : []));
    expect(calls.findIndex((c) => c.startsWith("helm upgrade --install afk-cell "))).toBeGreaterThan(reads[2]);
  });

  it("tries again where Helm says another operation is in progress", () => {
    const r = direct({ image: IMAGE, runs: true, history: ["4 deployed afk-cell-9.9.8", "4 deployed afk-cell-9.9.8", `6 deployed ${AT}`], upgrade: ["busy", "6"] });
    expect(r.status, r.stderr).toBe(0);
    expect(cellUpgrades(r.calls)).toBe(2);
    expect(r.stdout).toContain("helm says another operation on afk-cell is in progress, the cell's agent's own upgrade: waiting to try again");
  });

  it("installs again where the agent's upgrade lands after this run's", () => {
    const r = direct({ image: IMAGE, runs: true, history: ["4 deployed afk-cell-9.9.8", `6 deployed ${AT}`, `7 deployed ${AT}`], upgrade: ["5", "7"] });
    expect(r.status, r.stderr).toBe(0);
    expect(cellUpgrades(r.calls)).toBe(2);
    expect(r.stdout).toContain("the cell's agent upgraded afk-cell itself after this run's install (revision 6, over 5): installing again");
    expect(r.stdout).toContain("afk-cell revision 7, this run's, is the newest");
  });

  it("stops in words, installing nothing, where a revision stays pending past the bound", () => {
    const r = direct({ image: IMAGE, runs: true, history: ["4 pending-upgrade afk-cell-9.9.8"], bound: 0 });
    expect(r.status).toBe(2);
    expect(cellUpgrades(r.calls)).toBe(0);
    expect(r.stderr).toContain("the cell's release afk-cell still reads revision 4 pending-upgrade after 0 s");
    expect(r.stderr).toContain("helm --kube-context kind rollback afk-cell --namespace afk-cell-fixture");
  });

  it("installs once even where waiting spent the bound, and stops in words where afk-cell keeps changing after it", () => {
    const r = direct({ image: IMAGE, runs: true, history: ["4 deployed afk-cell-9.9.8", `6 deployed ${AT}`], upgrade: ["5"], bound: 0 });
    expect(r.status).toBe(2);
    expect(cellUpgrades(r.calls)).toBe(1);
    expect(r.stderr).toContain("afk-cell kept changing under this run for 0 s (the agent's upgrade landing after this run's install, or Helm saying another operation was in progress)");
  });

  it("stops in the same words where Helm still says another operation is in progress at the bound", () => {
    const r = direct({ image: IMAGE, runs: true, history: ["4 deployed afk-cell-9.9.8"], upgrade: ["busy"], bound: 0 });
    expect(r.status).toBe(2);
    expect(cellUpgrades(r.calls)).toBe(1);
    expect(r.stderr).toContain("afk-cell kept changing under this run for 0 s");
  });

  it("stops on any other helm failure without trying again", () => {
    const r = direct({ image: IMAGE, runs: true, history: ["4 deployed afk-cell-9.9.8"], upgrade: ["fail"] });
    expect(r.status).toBe(1);
    expect(cellUpgrades(r.calls)).toBe(1);
    expect(r.stderr).toContain("the API server refused it");
  });
});
