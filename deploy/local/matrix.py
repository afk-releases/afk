"""The local sample's pressure proof (AFK-6901), as deploy/local/matrix.sh runs it.

On a sample just brought up, signed in through Dex as its one user (the
password on stdin), it puts client Personal on the local cell, probes the
cell's routes, resumes it, makes a product, and files and places one
scripted Do at a time whose `allocate` step grows its CLI past what its pod
asks. While each runs it samples the Do's pods every 15 seconds: requests,
limits, phase, how each container ended, the resize, and the cgroup's
memory.current, memory.high and full memory pressure as the kind node holds
them. Then it reads the session's transcript for afk's own word on what came
of it, and writes one record for the version: the capabilities the cell
reported, each Do's outcome, and the peak memory each of the sample's own
parts used, its base.
"""
import argparse
import http.cookiejar
import json
import re
import socket
import ssl
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from html import unescape

URL = "https://afk.localhost:9443"
NODE = "afk-local-control-plane"
# Each scripted Do, in turn: one that grows past its 4.5 GiB request and fits
# the node, one that takes the node past its soft eviction threshold, and one
# that asks the node's whole allocatable, its limit. Under `qos` a fourth goes
# a little past memory.high and holds there, for the way out (AFK-3602):
# wherever the cell reports throttling.
DOS = [
    {"name": "grows", "mib": 6144, "seconds": 300, "minutes": 12},
    {"name": "crowds", "mib": "room", "seconds": 300, "minutes": 15},
    {"name": "outgrows", "mib": "node", "seconds": 300, "minutes": 10},
]
QOS_DOS = [{"name": "freezes", "mib": "high", "seconds": 1500, "minutes": 35}]
MIB = 1 << 20
ROLES = ["product_manager", "ux_manager", "tech_lead", "ops_manager", "security_lead", "delivery_lead", "architect"]

_resolve = socket.getaddrinfo


def _local(host, *a, **k):
    # *.localhost is this machine's, as a browser and curl read it.
    if isinstance(host, str) and (host == "localhost" or host.endswith(".localhost")):
        host = "127.0.0.1"
    return _resolve(host, *a, **k)


socket.getaddrinfo = _local


class Board:
    """The sample's board over its door, signed in as its one user."""

    def __init__(self, ca):
        self.jar = http.cookiejar.CookieJar()
        tls = ssl.create_default_context(cafile=ca)
        self.web = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), urllib.request.HTTPSHandler(context=tls))

    def sign_in(self, password):
        page = self.web.open(URL + "/", timeout=60)
        for _ in range(3):
            html = page.read().decode("utf-8", "replace")
            if "/dex/" not in page.url:
                return
            form = re.search(r'<form[^>]*method="post"[^>]*action="([^"]+)"', html, re.I)
            if not form:
                raise SystemExit(f"✗ Dex answered {page.url} with no form to sign in on")
            fields = {"login": "admin@afk.localhost", "password": password} if 'name="password"' in html else {"approval": "approve", **dict(re.findall(r'<input[^>]*name="(req)"[^>]*value="([^"]*)"', html))}
            page = self.web.open(urllib.parse.urljoin(page.url, unescape(form[1])), urllib.parse.urlencode(fields).encode(), timeout=60)
        raise SystemExit("✗ the sign-in through Dex never came back to the board")

    def call(self, method, path, body=None):
        req = urllib.request.Request(URL + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"content-type": "application/json", "origin": URL, "accept": "application/json"})
        try:
            with self.web.open(req, timeout=60) as r:
                text = r.read().decode()
        except urllib.error.HTTPError as e:
            raise SystemExit(f"✗ {method} {path}: {e.code} {e.read().decode()[:400]}")
        return json.loads(text) if text else None


def kube(ctx, *args, check=True):
    r = subprocess.run(["kubectl", "--context", ctx, *args], capture_output=True, text=True)
    if check and r.returncode:
        raise SystemExit(f"✗ kubectl {' '.join(args[:4])}: {r.stderr.strip()[-400:]}")
    return r.stdout


def sql(ctx, query):
    """Rows of the hub's store, read in afk-pg's primary on its local socket."""
    pod = kube(ctx, "-n", "afk", "get", "pod", "-l", "cnpg.io/cluster=afk-pg,cnpg.io/instanceRole=primary", "-o", "jsonpath={.items[0].metadata.name}")
    out = kube(ctx, "-n", "afk", "exec", pod, "-c", "postgres", "--", "psql", "-d", "afk", "-AtX", "-c", query)
    return [json.loads(line) for line in out.splitlines() if line.startswith(("{", "["))]


def on_node(path):
    r = subprocess.run(["docker", "exec", NODE, "cat", path], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def node_working_set():
    """The kind node's memory in use, in MiB, less what the kernel can drop, as the kubelet counts it."""
    current = int(on_node("/sys/fs/cgroup/memory.current") or 0)
    inactive = int(re.search(r"^inactive_file (\d+)", on_node("/sys/fs/cgroup/memory.stat") or "", re.M)[1])
    return mib(current - inactive)


def pod_cgroup(pod):
    """The pod's cgroup directory in the node, by its QoS class and uid, as
    the systemd driver names it under kind's cgroup root, /kubelet."""
    qos = pod["status"].get("qosClass", "BestEffort").lower()
    uid = pod["metadata"]["uid"].replace("-", "_")
    base = "/sys/fs/cgroup/kubelet.slice/kubelet-kubepods.slice"
    return f"{base}/kubelet-kubepods-pod{uid}.slice" if qos == "guaranteed" else f"{base}/kubelet-kubepods-{qos}.slice/kubelet-kubepods-{qos}-pod{uid}.slice"


def container_high(cg):
    """The lowest memory.high among the pod's containers, in MiB: Memory QoS sets
    it on each container's scope, never the pod's. None where none is set."""
    r = subprocess.run(["docker", "exec", NODE, "sh", "-c", f"cat {cg}/*/memory.high"], capture_output=True, text=True)
    highs = [int(v) for v in r.stdout.split() if v.isdigit()]
    return mib(min(highs)) if highs else None


def full_pressure(text):
    m = re.search(r"^full avg10=([\d.]+) avg60=([\d.]+)", text or "", re.M)
    return {"avg10": float(m[1]), "avg60": float(m[2])} if m else None


def mib(v):
    return None if v is None else round(v / MIB)


def bytes_of(q):
    if q is None:
        return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|k|M|G)?", str(q))
    if not m:
        return None
    return int(float(m[1]) * {"Ki": 1 << 10, "Mi": 1 << 20, "Gi": 1 << 30, "Ti": 1 << 40, "k": 1e3, "M": 1e6, "G": 1e9}.get(m[2], 1))


def sample(ctx, session):
    """The Do's pods as the cluster and the node hold them now."""
    pods = json.loads(kube(ctx, "get", "pods", "-A", "-l", "app=afk-session", "-o", "json"))["items"]
    out = []
    for p in pods:
        if session not in json.dumps(p["metadata"].get("labels", {})) + json.dumps(p["metadata"].get("annotations", {})) + p["metadata"]["name"]:
            continue
        c = next((c for c in p["spec"]["containers"] if c["name"] in ("session", "afk", "runner")), p["spec"]["containers"][0])
        st = next((s for s in p["status"].get("containerStatuses", []) if s["name"] == c["name"]), {})
        ended = (st.get("state", {}).get("terminated") or st.get("lastState", {}).get("terminated") or {})
        cg = pod_cgroup(p) if p["status"].get("phase") == "Running" else None
        out.append({
            "pod": p["metadata"]["name"], "uid": p["metadata"]["uid"], "phase": p["status"].get("phase"),
            "reason": p["status"].get("reason"), "node": p["spec"].get("nodeName"),
            "request": mib(bytes_of(c.get("resources", {}).get("requests", {}).get("memory"))),
            "limit": mib(bytes_of(c.get("resources", {}).get("limits", {}).get("memory"))),
            "applied": mib(bytes_of((st.get("resources") or {}).get("requests", {}).get("memory"))),
            "resize": [x.get("type") + ":" + (x.get("reason") or "") for x in p["status"].get("conditions", []) if x.get("type", "").startswith("PodResize")],
            "ended": ended.get("reason"), "restarts": st.get("restartCount"),
            "current": mib(int(v)) if cg and (v := on_node(f"{cg}/memory.current")) and v.isdigit() else None,
            "high": container_high(cg) if cg else None,
            "pressure": full_pressure(on_node(f"{cg}/memory.pressure")) if cg else None,
        })
    return out


def ran(ctx, session):
    """Whether the session's runner ever said hello: its first turn ran."""
    return bool(sql(ctx, f"select row_to_json(e) from (select seq from session_events where session_id = '{session}' and type = 'status' and payload->>'status' = 'running' limit 1) e"))


def outcome(samples, transcript):
    """What came of a Do, in the matrix's words, from its samples and afk's own lines."""
    text = "\n".join(transcript)
    never = next((s["never"] for s in samples if s.get("never")), None)
    if never is not None:
        return {"how": f"never ran: its runner never said hello ({never or 'no word'})", "pods": len({p["uid"] for s in samples for p in s["pods"]}), "asked": None,
                "grownTo": None, "backAsking": [], "fullPressureMax": 0, "lines": transcript[-6:]}
    pods = []
    for s in samples:
        for p in s["pods"]:
            if p["uid"] not in [q["uid"] for q in pods]:
                pods.append(p)
    first = next((p["request"] for s in samples for p in s["pods"] if p["request"]), None)
    grown = max((p["applied"] or 0 for s in samples for p in s["pods"] if p["uid"] == (pods[0]["uid"] if pods else None)), default=0)
    stalled = re.search(r"stalled under memory pressure[^\n]*", text)
    evicted = any(p["reason"] == "Evicted" for s in samples for p in s["pods"]) or "evicted" in text.lower()
    oom = any(p["ended"] == "OOMKilled" for s in samples for p in s["pods"]) or "OOM" in text
    slowed = max(((p["pressure"] or {}).get("avg10", 0) for s in samples for p in s["pods"]), default=0)
    back = [p["request"] for p in pods[1:] if p["request"]]
    resize = next((r.split(":")[1] for s in samples for p in s["pods"] for r in p["resize"] if r.split(":")[1] in ("Deferred", "Infeasible")), None)
    how = ("moved, stalled under memory pressure" if stalled else "moved, evicted" if evicted else "moved, OOM-killed" if oom
           else "grown in place" if first and grown > first else "slowed" if slowed >= 10
           else f"held where it was, its resize {resize.lower()}" if resize else "held where it was")
    if how.startswith("moved") and not back:
        how += ", and never came back"
    return {"how": how, "pods": len(pods), "asked": first, "grownTo": grown or None, "backAsking": back,
            "fullPressureMax": slowed, "lines": [line for line in transcript if re.search(r"moved|resiz|grew|stalled|evict|OOM|memory|waiting", line, re.I)][-12:]}


def quiet(board, ctx, minutes=10):
    """Ends every live session (the roles a new product wakes, whose pods
    would preempt the Do being measured, and an earlier Do still going) and
    waits until no session pod is left, so each Do has the node to itself."""
    end = time.time() + minutes * 60
    while time.time() < end:
        live = sql(ctx, "select row_to_json(s) from (select id from sessions where status not in ('error', 'ended', 'done')) s")
        for s in live:
            try:
                board.call("POST", f"/api/sessions/{s['id']}/end", {})
            except SystemExit:
                pass
        pods = json.loads(kube(ctx, "get", "pods", "-A", "-l", "app=afk-session", "-o", "json"))["items"]
        if not live and not pods:
            return
        time.sleep(10)
    print("  sessions were still live when the quiet ended: the next Do shares the node")


def capabilities(ctx, minutes=10):
    """What the cell reported its cluster can do, once its probe pod has read the cgroups."""
    end = time.time() + minutes * 60
    while True:
        rows = sql(ctx, "select row_to_json(c) from (select capabilities from cells where capabilities is not null) c")
        report = rows[0]["capabilities"] if rows else None
        if isinstance(report, str):
            report = json.loads(report)
        if report and report.get("resize") is not None or time.time() >= end:
            return report
        time.sleep(15)


def platform_use(ctx, peaks):
    """Each of the sample's own parts' memory in use now, less what the kernel
    can drop (its working set, as the kubelet counts it), kept in `peaks` at
    its highest: memory.peak would count the page cache the Zots fill."""
    pods = [p for p in json.loads(kube(ctx, "get", "pods", "-A", "-o", "json"))["items"]
            if (p["spec"].get("priorityClassName") or "").endswith("platform") and p["status"].get("phase") == "Running"]
    paths = " ".join(pod_cgroup(p) for p in pods)
    out = subprocess.run(["docker", "exec", NODE, "sh", "-c", f'for d in {paths}; do echo "$(cat $d/memory.current 2>/dev/null || echo 0) $(sed -n "s/^inactive_file //p" $d/memory.stat 2>/dev/null || echo 0)"; done'],
                         capture_output=True, text=True).stdout.split("\n")
    for p, line in zip(pods, out):
        cur, inactive = (int(x) for x in (line.split() + ["0", "0"])[:2])
        key = f"{p['metadata']['namespace']}/{p['metadata']['labels'].get('app.kubernetes.io/name') or p['metadata'].get('generateName') or p['metadata']['name']}"
        limit = sum(bytes_of(c.get("resources", {}).get("limits", {}).get("memory")) or 0 for c in p["spec"]["containers"])
        request = sum(bytes_of(c.get("resources", {}).get("requests", {}).get("memory")) or 0 for c in p["spec"]["containers"])
        was = peaks.get(key, {"peak": 0})
        peaks[key] = {"peak": max(was["peak"], mib(cur - inactive)), "request": mib(request), "limit": mib(limit)}


def script(mib, seconds):
    """The same turn three times over: a Do moved mid-turn comes back on its
    next, so it allocates again at the size it came back asking, and closes."""
    turn = [
        {"allocate": {"mib": mib, "seconds": seconds}},
        {"shell": 'printf %s "$AFK_SCRIPTED_REF"'},
        {"tool": "close_todo", "input": {"todo_id": "{{step:1:stdout}}", "outcome": "wont_do"}},
    ]
    return {"turns": [turn, turn, turn]}


def main():
    a = argparse.ArgumentParser()
    for f in ("root", "context", "ca", "image", "profile", "throttle", "out", "dos"):
        a.add_argument("--" + f, default="")
    args = a.parse_args()
    ctx, version = args.context, re.search(r":(v[\d.]+)", args.image)[1]
    password = sys.stdin.read().strip()
    board = Board(args.ca)
    for _ in range(30):
        try:
            board.sign_in(password)
            break
        except (urllib.error.URLError, ConnectionError, TimeoutError) as e:
            time.sleep(10)
    else:
        raise SystemExit("✗ the board never answered at " + URL)
    print("✓ signed in as admin@afk.localhost")

    cells = board.call("GET", "/api/cells")
    cell = next(c for c in cells["cells"] if c.get("name") in ("local", "Local cell") or c.get("displayName") == "Local cell")
    board.call("PATCH", "/api/clients/personal", {"cellId": cell["id"]})
    # The cell makes the client's sessions namespace a moment after it is assigned.
    for _ in range(12):
        probe = subprocess.run([f"{args.root}/deploy/cell/check.sh", f"{args.root}/deploy/local/cells/local", "routes"], capture_output=True, text=True)
        probe_line = ((probe.stdout + probe.stderr).strip().splitlines() or ["(nothing)"])[-1]
        if "no sessions namespace" not in probe_line:
            break
        time.sleep(10)
    print(f"  the routes probe ended: {probe_line}")
    board.call("PATCH", f"/api/cells/{cell['id']}", {"pause": None})
    print(f"✓ Personal on {cell['id']}, resumed")
    name = f"matrix {version}".replace(".", "-")
    made = next((p for p in board.call("GET", "/api/products")["products"] if p.get("name") == name), None)
    if not made:
        made = board.call("POST", "/api/products", {"name": name, "ask": "afk's version matrix: scripted Dos that grow past their requests (AFK-6901)."})
        made = made.get("product") or made
    pid = made["id"]
    # No role wakes on it: a pass's pod would preempt the Do being measured.
    for role in ROLES:
        try:
            board.call("PATCH", f"/api/products/{pid}/roles", {"role": role, "on": False})
        except SystemExit:
            pass

    report = capabilities(ctx)
    node = json.loads(kube(ctx, "get", "node", NODE, "-o", "json"))
    alloc = bytes_of(node["status"]["allocatable"]["memory"])

    dos = json.loads(args.dos) if args.dos else DOS + (QOS_DOS if (report or {}).get("throttling") else [])
    results, base = [], {}
    for d in dos:
        want = d["mib"]
        if want == "node":
            want = mib(alloc)
        elif want == "room":
            # Past what the node has left before its soft eviction threshold
            # (512 MiB above its allocatable's floor), within the Do's limit.
            want = mib(alloc) - node_working_set() + 512
        elif want == "high":
            # Past the memory.high an earlier Do's pod was given, else the
            # kubelet's own sum: the request and the factor of the rest.
            seen = max((p["high"] or 0 for r in results for s in r["samples"] for p in s["pods"]), default=0)
            want = (seen or round(4608 + float(args.throttle or 0.9) * (mib(alloc) - 4608))) + 512
        held = want
        body = f"afk's version matrix (AFK-6901): a scripted Do that allocates {held} MiB for {d['seconds']} s. Nothing here needs a person."
        quiet(board, ctx)
        todo = board.call("POST", f"/api/products/{pid}/todos", {"title": f"Matrix {version}: {d['name']}", "body": body + "\n\n```afk-script\n" + json.dumps(script(held, d["seconds"])) + "\n```\n"})["todo"]
        board.call("POST", f"/api/todos/{todo['id']}/place", {})
        print(f"  {todo['ref']} ({d['name']}, {held} MiB for {d['seconds']} s) placed")
        samples, session, end = [], None, time.time() + d.get("minutes", 15) * 60
        while time.time() < end:
            if not session:
                rows = sql(ctx, f"select row_to_json(s) from (select id from sessions where attach_id = '{todo['id']}' and mode = 'do' order by created_at limit 1) s")
                session = rows[0]["id"] if rows else None
            if session:
                samples.append({"at": time.strftime("%H:%M:%S", time.gmtime()), "pods": sample(ctx, session)})
            platform_use(ctx, base)
            if board.call("GET", f"/api/todos/{todo['id']}").get("todo", {}).get("state") == "closed":
                break
            # A pod running three minutes whose runner never said hello never will:
            # its session container's last words say why.
            if session and not ran(ctx, session) and any(p["phase"] == "Running" for s in samples[-13:] for p in s["pods"]) and len(samples) > 12:
                pod = samples[-1]["pods"][0]["pod"] if samples[-1]["pods"] else None
                if pod:
                    ns = kube(ctx, "get", "pods", "-A", "-l", "app=afk-session", "--field-selector", f"metadata.name={pod}", "-o", "jsonpath={.items[0].metadata.namespace}", check=False)
                    words = kube(ctx, "-n", ns, "logs", pod, "-c", "session", "--tail=3", check=False).strip()
                    samples[-1]["never"] = words[-300:]
                break
            # A Do resting with no pod, its turns spent, has nothing more to show.
            if session and not samples[-1]["pods"] and len(samples) > 4 and sql(ctx, f"select row_to_json(s) from (select status from sessions where id = '{session}') s")[0]["status"] in ("idle", "error", "ended"):
                break
            time.sleep(15)
        transcript = []
        if session:
            for r in sql(ctx, f"select row_to_json(e) from (select type, payload from session_events where session_id = '{session}' order by seq) e"):
                transcript.append(f"{r['type']}: {json.dumps(r['payload'])[:300]}")
        closed = board.call("GET", f"/api/todos/{todo['id']}").get("todo", {}).get("state") == "closed"
        o = {"do": d["name"], "ref": todo["ref"], "mib": held, "closed": closed, **outcome(samples, transcript), "samples": samples}
        print(f"  {todo['ref']} {d['name']}: {o['how']}{'' if closed else ' (still open when the watch ended)'}")
        results.append(o)

    record = {"version": version, "image": args.image, "profile": args.profile, "throttle": args.throttle or None,
              "allocatable": mib(alloc), "capabilities": report, "routesProbe": probe_line, "dos": results, "base": base, "capabilitiesAfter": capabilities(ctx, 0),
              "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    with open(f"{args.out}/{version}-{args.profile}.json", "w") as f:
        json.dump(record, f, indent=1)
    line = f"| {version} | {args.profile} | " + " · ".join(f"{r['do']}: {r['how']}" for r in results) + " |"
    with open(f"{args.out}/results.md", "a") as f:
        f.write(line + "\n")
    print(line)


if __name__ == "__main__":
    main()
