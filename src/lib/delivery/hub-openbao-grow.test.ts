import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { dangersOf, dataStoreRestarts } from "./gate";
import { changeText } from "./change-set";
import { changeItems, JOB_DEADLINE_S, parseInstallOutput } from "./helm";
import { KUBECTL_IN_PROCESS } from "./kubectl-in-process";
import { OPENBAO_RUNBOOK } from "../hub-pg-disk";
import { hubTree } from "./cluster-base-tree.fixture";

const HUB = path.join(__dirname, "../../../deploy/hub");

// A detach is a few hundred stand-in calls, and a timeout several hundred more.
const SLOW = 60_000;

// A kubectl that stands in for OpenBao's raft disk on AKS (AFK-9854): claim
// data-openbao-0 of StatefulSet openbao, its pod openbao-0. `DISK` says how
// Azure grows the disk once the claim's request is patched. "attached" grows it
// in place, a few reads later. "detached" grows the disk only once no
// VolumeAttachment holds it, and the claim reaches the size when the pod mounts
// it again. "blind" grows the disk while attached, as Azure did on 24 Oct 2026,
// but the node can't see it: the claim reaches the size only where the pod was
// made again after the attachment went. "lingering" grows it as "detached"
// does, as Kubernetes 1.32 on reads it: the claim keeps Resizing beside
// FileSystemResizePending, its allocatedResourceStatuses NodeResizePending.
// "stuck" never grows it. A stopped pod's
// attachment lingers for three reads. The StatefulSet makes its pod again while
// scaled to 1, ready a read later, with a new uid. Every call is logged.
const KUBECTL = String.raw`#!/usr/bin/env python3
import json, os, sys
d = os.environ["STAND_IN"]
state_file = os.path.join(d, "state.json")
s = json.load(open(state_file))
a = sys.argv[1:]
a = a[2:] if a[:1] == ["--context"] else a
a = a[1:] if a[:1] and a[0].startswith("--request-timeout=") else a
a = a[2:] if a[:1] == ["-n"] else a
open(os.path.join(d, "calls.log"), "a").write(" ".join(a) + "\n")
disk = os.environ["DISK"]
c, pod = s["claim"], s["pod"]
out, err, code = "", "", 0

def disks():
    if c["request"] == c["capacity"]:
        return
    if disk == "attached":
        c["reads"] = c.get("reads", 0) + 1
        if c["reads"] > 2:
            c["pvsize"] = c["capacity"] = c["request"]
    elif disk == "blind":
        c["pvsize"] = c["request"]
        c["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
    elif disk == "lingering":
        if c["pv"] not in s["va"]:
            c["pvsize"], c["allocated"] = c["request"], "NodeResizePending"
            c["conditions"] = [{"type": "Resizing"}, {"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
        else:
            c["conditions"] = [{"type": "Resizing"}]
    elif disk == "detached":
        if c["pv"] not in s["va"]:
            c["pvsize"] = c["request"]
            c["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
        else:
            c["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]
    else:
        c["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]

def statefulset():
    if s["replicas"] == 0 and pod["up"]:
        pod.update(up=False, ready=False)
    elif s["replicas"] == 1 and not pod["up"]:
        pod.update(up=True, ready=False, uid=pod["uid"] + 1)
        c["remadeDetached"] = c["pv"] not in s["va"]
        s["va"][c["pv"]] = 3
    elif pod["up"] and not pod["ready"] and not s.get("sick"):
        pod["ready"] = True
        if c["pvsize"] == c["request"] and (disk != "blind" or c.get("remadeDetached")):
            c["capacity"], c["conditions"] = c["pvsize"], []
            c.pop("allocated", None)

if a[:2] == ["get", "pvc"]:
    disks()
    if s.get("noClaim"):
        code, err = 1, 'Error from server (NotFound): persistentvolumeclaims "data-openbao-0" not found'
    else:
        out = json.dumps({"metadata": {"name": "data-openbao-0"}, "spec": {"volumeName": c["pv"], "resources": {"requests": {"storage": c["request"]}}},
                          "status": {"capacity": {"storage": c["capacity"]}, "conditions": c.get("conditions", []),
                                     **({"allocatedResourceStatuses": {"storage": c["allocated"]}} if c.get("allocated") else {})}})
elif a[:2] == ["get", "pod"]:
    statefulset()
    if not pod["up"]:
        code, err = 1, 'Error from server (NotFound): pods "openbao-0" not found'
    elif "name" in a:
        out = "pod/openbao-0"
    else:
        out = json.dumps({"metadata": {"name": "openbao-0", "uid": str(pod["uid"])}, "status": {"conditions": [{"type": "Ready", "status": "True" if pod["ready"] else "False"}]}})
elif a[:2] == ["get", "pv"]:
    out = c["pvsize"]
elif a[:2] == ["get", "volumeattachments"]:
    if os.environ.get("VA") == "refused":
        code, err = 1, "volumeattachments.storage.k8s.io is forbidden"
    else:
        for pv in list(s["va"]):
            if not pod["up"]:
                s["va"][pv] -= 1
                if s["va"][pv] <= 0:
                    del s["va"][pv]
        out = json.dumps({"items": [{"spec": {"nodeName": "aks-system-0", "source": {"persistentVolumeName": pv}}} for pv in sorted(s["va"])]
                          + [{"spec": {"nodeName": "aks-system-1", "source": {"persistentVolumeName": "pv-other"}}}]})
elif a[0] == "patch":
    c["request"] = json.loads(a[a.index("-p") + 1])["spec"]["resources"]["requests"]["storage"]
    s["events"].append("patch " + c["request"])
elif a[0] == "scale" and os.environ.get("SCALE") == "back-once" and a[2].endswith("=1") and not s.get("backFailed"):
    # The scale back's answer timed out before the server took it.
    s["backFailed"] = True
    s["events"].append("scale 1 timed out")
    code, err = 1, "Unable to connect to the server: context deadline exceeded"
elif a[0] == "scale":
    s["replicas"] = int(a[2].split("=")[1])
    s["events"].append(f"scale {s['replicas']}")
    statefulset()
    # The scale applied, and its answer timed out.
    if os.environ.get("SCALE") == "timeout" and s["replicas"] == 0:
        code, err = 1, "Unable to connect to the server: context deadline exceeded"
json.dump(s, open(state_file, "w"))
print(out, end="")
sys.stderr.write(err)
sys.exit(code)
`;

interface Opts {
  /** The claim's request and capacity, where they aren't 2Gi. */
  request?: string;
  capacity?: string;
  noClaim?: boolean;
  /** openbao-0 never reads ready again once made, as a pod that won't unseal. */
  sick?: boolean;
  env?: Record<string, string>;
  /** Runs the stand-in as a process on PATH, a process a call, rather than inside the script. */
  onPath?: boolean;
}

const run = (disk: "attached" | "detached" | "blind" | "lingering" | "stuck", call: string, o: Opts = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-openbao-grow-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "kubectl"), KUBECTL);
  chmodSync(path.join(dir, "kubectl"), 0o755);
  const request = o.request ?? "2Gi";
  const state = {
    claim: { request, capacity: o.capacity ?? request, pvsize: o.capacity ?? request, pv: "pv-openbao", conditions: [] as unknown[] },
    pod: { up: true, ready: true, uid: 1 },
    replicas: 1,
    va: { "pv-openbao": 3 } as Record<string, number>,
    events: [] as string[],
    noClaim: !!o.noClaim,
    sick: !!o.sick,
  };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  // Its polls don't sleep: a sleep moves a clock of the test's own, which bounds each wait, and each poll's
  // stand-in runs in the script's process unless onPath asks.
  const script = [
    ...(o.onPath ? [] : [KUBECTL_IN_PROCESS]),
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(HUB)})`,
    "sys.dont_write_bytecode = True",
    "import openbao_grow",
    "clock = [0.0]",
    "import volume_detach",
    // A loaded machine's stand-in is never killed as a hung kubectl would be.
    "volume_detach.CALL_S = 300",
    // A clock of volume_detach's own: patching the time module would move it inside subprocess's own waits too.
    "import types",
    "volume_detach.time = types.SimpleNamespace(sleep=lambda s: clock.__setitem__(0, clock[0] + s), monotonic=lambda: clock[0])",
    call,
  ].join("\n");
  const r = spawnSync("python3", ["-I", "-c", script], {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_IN: dir, DISK: disk, ...o.env },
    encoding: "utf8",
  });
  const log = path.join(dir, "calls.log");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...r, calls, state: JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")) as typeof state };
};

const GIB = 2 ** 30;
const apply = (disk: Parameters<typeof run>[0], o: Opts & { want?: string; force?: boolean } = {}) =>
  run(disk, `openbao_grow.apply("hub", ${(Number.parseInt(o.want ?? "4Gi") * GIB).toString()}, "${o.want ?? "4Gi"}", print, force=${o.force ? "True" : "False"})`, o);

// The minutes in what a script's change set shows, and in a runbook that quotes them.
const minutesIn = (text: string) => [...text.matchAll(/at most (\d+) minutes/g)].map((m) => Number(m[1]));

describe("OpenBao's raft disk grown by a hub delivery (AFK-9854)", () => {
  // The one case whose kubectl is the stand-in on PATH, a process a call, as the script meets a real one.
  it("patches the claim and waits for it alone where the disk grows attached, and stops nothing", () => {
    const r = apply("attached", { onPath: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 4Gi"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true, uid: 1 });
    expect(r.stdout).toContain("✓ data-openbao-0 reads 4.0 GB, grown attached");
  });

  it("stops OpenBao until no VolumeAttachment holds the disk where it grows only detached, then brings it back ready at the size", () => {
    const r = apply("detached");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 4Gi", "scale 0", "scale 1"]);
    expect(r.state.claim.capacity).toBe("4Gi");
    expect(r.state.pod).toMatchObject({ up: true, ready: true, uid: 2 });
    expect(r.stdout).toContain("session starts wait meanwhile");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("✓ openbao-0 is back, unsealed, and data-openbao-0 reads 4.0 GB");
  }, SLOW);

  it("starts OpenBao again only once no VolumeAttachment holds the disk, where it grew attached but the node couldn't see it", () => {
    const r = apply("blind");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.claim.capacity).toBe("4Gi");
    const down = r.calls.indexOf("scale statefulset/openbao --replicas=0");
    const up = r.calls.indexOf("scale statefulset/openbao --replicas=1");
    expect(r.calls.slice(down, up).filter((c) => c === "get volumeattachments -o json").length).toBeGreaterThanOrEqual(3);
  }, SLOW);

  it("reads a disk grown detached as grown, though its claim keeps Resizing beside FileSystemResizePending", () => {
    const r = apply("lingering");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 4Gi", "scale 0", "scale 1"]);
    expect(r.state.claim.capacity).toBe("4Gi");
  }, SLOW);

  it("gives up where the disk never grows, bringing OpenBao back and saying what the claim and the attachment read", () => {
    const r = apply("stuck");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(
      "data-openbao-0's disk didn't detach and grow in 300 s: no VolumeAttachment held it; data-openbao-0 reads 2.0 GB of 4.0 GB (Resizing: disk must be detached to be resized). OpenBao was started again.",
    );
    expect(r.state.events).toEqual(["patch 4Gi", "scale 0", "scale 1"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true });
  }, SLOW);

  it("brings OpenBao back where the scale to 0 was applied though its answer timed out (AFK-11237)", () => {
    const r = apply("detached", { env: { SCALE: "timeout" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/StatefulSet openbao couldn't be scaled to 0, so its disk wasn't grown: .* OpenBao was started again\./);
    expect(r.state).toMatchObject({ events: ["patch 4Gi", "scale 0", "scale 1"], replicas: 1, pod: { up: true, ready: true } });
  }, SLOW);

  it("tries the scale back again where its answer timed out, so OpenBao comes back (AFK-11237)", () => {
    const r = apply("detached", { env: { SCALE: "back-once" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toMatchObject({ events: ["patch 4Gi", "scale 0", "scale 1 timed out", "scale 1"], replicas: 1, pod: { up: true, ready: true } });
  }, SLOW);

  it("fails, naming the claim, where OpenBao doesn't come back ready, as one that won't unseal", () => {
    const r = apply("detached", { sick: true });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("openbao-0 didn't come back ready with its claim at the size in 300 s: data-openbao-0 reads 2.0 GB of 4.0 GB");
    expect(r.state.replicas).toBe(1);
  }, SLOW);

  it("stops nothing where it can't read VolumeAttachments, saying the cluster-base bundle gives that read", () => {
    const r = apply("detached", { env: { VA: "refused" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("VolumeAttachments can't be read, so OpenBao wasn't stopped");
    expect(r.stderr).toContain("hub-bundle");
    expect(r.state.events).toEqual(["patch 4Gi"]);
  }, SLOW);

  it("refuses a size below the claim's before anything changes", () => {
    const r = apply("attached", { request: "8Gi" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("OpenBao's raft disk is 8.0 GB (data-openbao-0), and the release renders 4.0 GB: a claim never shrinks, so nothing was changed");
    expect(r.state.events).toEqual([]);
    expect(run("attached", 'openbao_grow.check("hub", 4 * 2**30)', { request: "8Gi" }).status).not.toBe(0);
    expect(run("attached", 'openbao_grow.check("hub", 4 * 2**30)', { request: "4Gi" }).status).toBe(0);
  });

  it("finishes a grow an earlier run left short, and does nothing where the claim is at the size", () => {
    const r = apply("detached", { request: "4Gi", capacity: "2Gi" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["scale 0", "scale 1"]);
    expect(r.state.claim.capacity).toBe("4Gi");
    const held = apply("detached", { request: "4Gi" });
    expect(held.status, held.stderr).toBe(0);
    expect(held.state.events).toEqual([]);
  }, SLOW);

  it("detaches where AFK_OPENBAO_GROW_DETACH=always asks, though the disk grew attached, for a proof", () => {
    const r = apply("attached", { force: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 4Gi", "scale 0", "scale 1"]);
    expect(r.state.pod.uid).toBe(2);
  }, SLOW);

  it("does nothing before the chart has made the claim", () => {
    const r = apply("attached", { noClaim: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["get pvc data-openbao-0 -o json"]);
  });

  it("gives the ops manager's runbook for OpenBao's raft disk the minutes its change set shows (AFK-9945)", () => {
    const r = spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(HUB)}); sys.dont_write_bytecode = True; import openbao_grow; print(openbao_grow.STOPS)`], { encoding: "utf8", cwd: tmpdir() });
    expect(minutesIn(r.stdout)).toHaveLength(1);
    expect(minutesIn(OPENBAO_RUNBOOK)).toEqual(minutesIn(r.stdout));
  });

  it("fits every wait at its bound inside the delivery Job's deadline with 20 minutes for the install's other steps, but not beside afk-pg's grow", () => {
    const r = spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(HUB)}); sys.dont_write_bytecode = True; import openbao_grow, pg_grow; print(openbao_grow.worst(), pg_grow.worst(2))`], { encoding: "utf8", cwd: tmpdir() });
    const [openbao, pg] = r.stdout.trim().split(" ").map(Number);
    expect(openbao + 20 * 60).toBeLessThanOrEqual(JOB_DEADLINE_S);
    // So install.sh refuses a run that grows both.
    expect(openbao + pg + 20 * 60).toBeGreaterThan(JOB_DEADLINE_S);
  });
});

describe("a hub evaluation's change set for OpenBao's raft disk (AFK-9854)", () => {
  const diff = (o: Opts & { template?: string } = {}) => run("attached", `openbao_grow.diff("hub", 4 * 2**30, "${o.template ?? "2Gi"}", print)`, o);
  const block = ["### afk-release openbao openbao openbao/openbao 0.30.3", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x", ""];
  const nothingRead = (() => {
    throw new Error("no block, so nothing reads the cluster");
  }) as never;

  it("shows a grow as a line of its own, which alone makes the run apply, with the restart beside it", async () => {
    const r = diff();
    expect(r.stdout.trim().split("\n")).toEqual([
      "### afk-grow openbao StatefulSet/openbao data-openbao-0 grows from 2.0 GB to 4.0 GB; OpenBao's raft disk grows, and its StatefulSet is made again around its running pod to carry the size",
      "### afk-restart openbao StatefulSet/openbao OpenBao: its raft disk grows from 2.0 GB to 4.0 GB; where it doesn't grow attached, OpenBao stops for at most 15 minutes while its disk detaches, and comes back unsealed; session starts wait meanwhile",
    ]);
    const read = parseInstallOutput([...block, r.stdout].join("\n"));
    expect(read.grows).toEqual([
      {
        namespace: "openbao",
        what: "StatefulSet/openbao",
        detail: "data-openbao-0 grows from 2.0 GB to 4.0 GB",
        why: "OpenBao's raft disk grows, and its StatefulSet is made again around its running pod to carry the size",
      },
    ]);
    const items = await changeItems({ ...parseInstallOutput(r.stdout), blocks: [] }, nothingRead, nothingRead);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ what: "StatefulSet/openbao", where: "openbao", from: "running", detail: ["data-openbao-0 grows from 2.0 GB to 4.0 GB"] });
    expect(changeText(items)).toMatch(/^\[workload\] StatefulSet\/openbao in openbao: running → grows \(OpenBao's raft disk grows/);
    // A data store's restart, which the user approves on production, and no Delivery danger.
    expect(dataStoreRestarts(items)).toEqual(["StatefulSet/openbao in openbao restarts a data store", "StatefulSet/openbao in openbao restarts a data store"]);
    expect(items.flatMap(dangersOf)).toEqual([]);
  });

  it("shows a grow an earlier run left short as unfinished, never as a fresh grow", async () => {
    const r = diff({ request: "4Gi", capacity: "2Gi" });
    expect(r.stdout.trim().split("\n")).toEqual([
      "### afk-unfinished openbao StatefulSet/openbao data-openbao-0 reads 2.0 GB of 4.0 GB, which an earlier run left short: the run grows it, and where it doesn't grow attached, OpenBao stops for at most 15 minutes while its disk detaches, and comes back unsealed; session starts wait meanwhile",
    ]);
    const items = await changeItems(parseInstallOutput(r.stdout), nothingRead, nothingRead);
    expect(changeText(items)).toMatch(/^\[workload\] StatefulSet\/openbao in openbao: running → finishes \(data-openbao-0 reads 2\.0 GB of 4\.0 GB/);
  });

  it("shows a claim template an earlier run left at the old size as unfinished, so the run makes the StatefulSet again", () => {
    expect(diff({ request: "4Gi" }).stdout.trim()).toBe(
      "### afk-unfinished openbao StatefulSet/openbao its claim template reads 2Gi, which an earlier run left: the run makes the StatefulSet again around its running pod at the claim's size",
    );
  });

  it("says nothing where the sizes hold, so an unchanged hub reads empty, and nothing before the claim is made", async () => {
    const r = diff({ request: "4Gi", template: "4Gi" });
    expect(r.stdout).toBe("");
    expect(await changeItems(parseInstallOutput(r.stdout), nothingRead, nothingRead)).toEqual([]);
    expect(diff({ noClaim: true }).stdout).toBe("");
  });
});

describe("deploy/hub/install.sh's OpenBao grow (AFK-9854)", () => {
  // A helm that renders OpenBao's StatefulSet at the size the last --set names, else the values' 2Gi, and
  // afk-pg's Cluster at the size PG names; a kubectl whose live claim and template read 2Gi and afk-pg 64Gi.
  // afk-pg reads healthy, so pg-settled.sh's wait after the release (AFK-13985) reads it once and sleeps none.
  const HELM = String.raw`#!/usr/bin/env bash
while [ "$1" = --kube-context ]; do shift 2; done
echo "$*" >> "$STAND_IN/helm.log"
size=2Gi
for a in "$@"; do case "$a" in server.dataStorage.size=*) size=${"${a#*=}"} ;; esac; done
case "$*" in
  "template openbao"*) printf 'apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: openbao\nspec:\n  template:\n    spec:\n      containers:\n        - name: openbao\n  volumeClaimTemplates:\n    - metadata:\n        name: data\n      spec:\n        resources:\n          requests:\n            storage: %s\n' "$size" ;;
  *templates/postgres.yaml*) printf 'apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\nmetadata:\n  name: afk-pg\nspec:\n  instances: 2\n  storage:\n    size: %s\n  walStorage:\n    size: 16Gi\n' "$PG" ;;
  template*) printf 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: %s\n' "$2" ;;
  upgrade*) ;;
esac
exit 0
`;
  const KUBE = String.raw`#!/usr/bin/env bash
echo "$*" >> "$STAND_IN/kubectl.log"
case "$*" in
  *"get secret afk-internal-ca"*) printf '%s' "$(printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' | base64 | tr -d '\n')" ;;
  *"get statefulset openbao"*) printf '2Gi' ;;
  *"get pvc data-openbao-0 -o json"*) echo '{"spec":{"volumeName":"pv-openbao","resources":{"requests":{"storage":"2Gi"}}},"status":{"capacity":{"storage":"2Gi"}}}' ;;
  *"get cluster afk-pg -o jsonpath={.status.phase}"*) printf 'Cluster in healthy state|2|2' ;;
  *"get cluster afk-pg -o json"*) echo '{"metadata":{"name":"afk-pg"},"spec":{"instances":2,"storage":{"size":"64Gi"},"walStorage":{"size":"16Gi"}},"status":{"currentPrimary":"afk-pg-1"}}' ;;
  *"get pvc -l cnpg.io/cluster=afk-pg -o json"*) echo '{"items":[]}' ;;
esac
exit 0
`;
  // The script's own sleeps, logged and not slept (AFK-11633), as deploy/local/up-board.test.ts stands one in.
  const SLEEP = String.raw`#!/usr/bin/env bash
echo "$*" >> "$STAND_IN/sleep.log"
`;
  const install = (storage: string | null, pg = "64Gi", mode = "diff") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-openbao-grow-install-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, "bin");
    const inst = path.join(dir, "hub");
    mkdirSync(bin);
    mkdirSync(inst);
    writeFileSync(path.join(bin, "helm"), HELM);
    writeFileSync(path.join(bin, "kubectl"), KUBE);
    writeFileSync(path.join(bin, "sleep"), SLEEP);
    for (const f of ["helm", "kubectl", "sleep"]) chmodSync(path.join(bin, f), 0o755);
    writeFileSync(path.join(inst, "values.yaml"), "name: x\n");
    writeFileSync(path.join(inst, "openbao.yaml"), "server: {}\n");
    writeFileSync(
      path.join(inst, "hub.env"),
      `AFK_KUBE_CONTEXT=hub\nAFK_HUB_VALUES=values.yaml\nAFK_OPENBAO_VALUES=openbao.yaml\n${storage ? `AFK_OPENBAO_STORAGE=${storage}\n` : ""}`,
    );
    // A tree of install.sh's own, whose sources list names a fixture OpenBao chart (AFK-14803).
    const hub = hubTree(dir);
    const r = spawnSync("bash", [hub.install, inst], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...hub.env, STAND_IN: dir, PG: pg, AFK_DELIVERY_MODE: mode, ...(mode === "apply" ? { AFK_DELIVERY_ID: "hub@test" } : {}) },
    });
    const read = (f: string) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf8") : "");
    return { ...r, helm: read("helm.log"), kubectl: read("kubectl.log"), slept: read("sleep.log") };
  };

  it("passes hub.env's size to OpenBao's release, renders its block at the live template, and prints the grow after it", () => {
    const r = install("4Gi");
    expect(r.status, r.stderr).toBe(0);
    const read = parseInstallOutput(r.stdout);
    const openbao = read.blocks.find((b) => b.release?.name === "openbao")!;
    expect(openbao.stream).toContain("storage: 2Gi");
    expect(r.helm).toMatch(/^template openbao .*server\.dataStorage\.size=4Gi --set server\.dataStorage\.size=2Gi$/m);
    expect(read.grows.map((g) => g.detail)).toEqual(["data-openbao-0 grows from 2.0 GB to 4.0 GB"]);
    expect(read.restarts.map((x) => x.what)).toEqual(["StatefulSet/openbao"]);
    // Nothing is deleted in diff mode, and nothing is removed.
    expect(r.kubectl).not.toMatch(/delete/);
    expect(read.removals).toEqual([]);
  });

  it("leaves the size to the values file, and prints nothing of a grow, where hub.env names none", () => {
    const r = install(null);
    expect(r.status, r.stderr).toBe(0);
    const read = parseInstallOutput(r.stdout);
    expect(read.grows).toEqual([]);
    expect(r.helm).not.toMatch(/dataStorage/);
  });

  it("reads a size written another way as the live template's, so it neither renders the live template nor remakes the StatefulSet (AFK-9944)", () => {
    const diff = install("2048Mi");
    expect(diff.status, diff.stderr).toBe(0);
    expect(diff.helm).toMatch(/^template openbao .*server\.dataStorage\.size=2048Mi$/m);
    expect(parseInstallOutput(diff.stdout).grows).toEqual([]);
    const applied = install("2048Mi", "64Gi", "apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.kubectl).toContain("get statefulset openbao");
    expect(applied.kubectl).not.toMatch(/delete statefulset openbao/);
    // The nudge to a new afk-pg's reconcile still waits 5 s first, which the stand-in only logs.
    expect(applied.slept).toBe("5\n");
  });

  it("refuses a size below the claim's, and a run that grows afk-pg's disks too, before anything changes", () => {
    const small = install("1Gi");
    expect(small.status).not.toBe(0);
    expect(small.stderr).toContain("a claim never shrinks, so nothing was changed");
    const both = install("4Gi", "128Gi");
    expect(both.status).not.toBe(0);
    expect(both.stderr).toContain("This run would grow OpenBao's raft disk and afk-pg's disks together");
    for (const r of [small, both]) {
      expect(parseInstallOutput(r.stdout).blocks).toEqual([]);
      expect(r.kubectl).not.toMatch(/apply|patch|scale|delete/);
    }
  });
});
