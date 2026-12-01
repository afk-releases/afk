"""Replayed Dos on the local sample (AFK-2629), as deploy/local/replay.sh runs it.

On a sample already up, signed in through Dex as its one user (the password
on stdin), it puts client Personal on the local cell, resumes it, makes a
product with no roles on, and starts one scripted session for each profile
in replay-profiles.json: six Dos, each a todo placed with a `replay` step,
and one exploration, whose first message carries its replay. Each plays back
a real session's life as resource_samples kept it (memory, page cache and
CPU, 10 s at a time), so the node is loaded as those sessions loaded theirs,
with no model and no key. With --align, each waits until its peak falls at
the same moment as the others'. With --learned (AFK-11422), each profile's
session goes in a product of its own, `replay <profile>`, kept across runs,
so a run asks what that profile's earlier lives taught its product; with
--short N, each plays only the N samples about its peak, a short life to
learn from.

Every 15 seconds it reads each session's pods (phase, request, limit, how
each ended, the cgroup's memory.current, memory.high and memory.pressure's
totals), the node's working set and what it has left before eviction, and
each of the sample's own parts' working set. Then it writes one record:
how many ran at once, each move and its reason, each session's time against
its profile's, the time each spent stalled on memory beside the node's free
memory then, the node's peak, and the base's own memory beside its limits.
"""
import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import matrix  # noqa: E402
from matrix import Board, bytes_of, kube, mib, on_node, platform_use, pod_cgroup, sql  # noqa: E402

PROFILES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "replay-profiles.json")


def profile_seconds(p):
    return sum(s[0] for s in p["samples"])


def shortened(p, n):
    """A profile cut to the `n` samples about its peak, its peak where it
    now falls: a short life that still holds what the whole one held most."""
    at, peak = 0, 0
    for i, s in enumerate(p["samples"]):
        if at <= p["peakAt"]:
            peak = i
        at += s[0]
    first = max(0, min(peak - n // 2, len(p["samples"]) - n))
    samples = p["samples"][first:first + n]
    return {**p, "samples": samples, "peakAt": p["peakAt"] - sum(s[0] for s in p["samples"][:first])}


def replay_step(p, align_to=None):
    """A profile's replay step: its samples, after the delay that puts its
    peak at `align_to` seconds from the start, where one is named."""
    return {"replay": {"delay": max(0, align_to - p["peakAt"]) if align_to is not None else 0, "samples": p["samples"]}}


def script(p, align_to=None):
    """A Do replays, then closes its own todo, on each turn a move brings it
    back for; an exploration replays and rests finished, so afk ends it."""
    if p["job"] == "exploration":
        return [replay_step(p, align_to), {"rest": {"state": "finished", "line": "Replayed its profile"}}]
    turn = [replay_step(p, align_to), {"shell": 'printf %s "$AFK_SCRIPTED_REF"'}, {"tool": "close_todo", "input": {"todo_id": "{{step:1:stdout}}", "outcome": "done"}}]
    return {"turns": [turn, turn, turn]}


def pressure_totals(text):
    """memory.pressure's `some` and `full` totals, in seconds stalled."""
    out = {}
    for kind in ("some", "full"):
        m = re.search(rf"^{kind} .*total=(\d+)", text or "", re.M)
        out[kind] = int(m[1]) / 1e6 if m else None
    return out


def node_room(ctx):
    """The node's working set and what it has left before the kubelet's hard
    eviction threshold, in MiB."""
    node = json.loads(kube(ctx, "get", "node", matrix.NODE, "-o", "json"))
    alloc = mib(bytes_of(node["status"]["allocatable"]["memory"]))
    used = matrix.node_working_set()
    return {"workingSet": used, "allocatable": alloc, "free": alloc - used}


def pod_reading(p):
    """One session pod as the cluster and the node hold it now."""
    c = next((c for c in p["spec"]["containers"] if c["name"] in ("session", "afk", "runner")), p["spec"]["containers"][0])
    st = next((s for s in p["status"].get("containerStatuses", []) if s["name"] == c["name"]), {})
    ended = st.get("state", {}).get("terminated") or st.get("lastState", {}).get("terminated") or {}
    cg = pod_cgroup(p) if p["status"].get("phase") == "Running" else None
    cur = (on_node(f"{cg}/memory.current") or "") if cg else ""
    resources = c.get("resources", {})
    return {
        "pod": p["metadata"]["name"], "uid": p["metadata"]["uid"], "phase": p["status"].get("phase"), "reason": p["status"].get("reason"),
        "request": mib(bytes_of(resources.get("requests", {}).get("memory"))),
        "limit": mib(bytes_of(resources.get("limits", {}).get("memory"))),
        "ended": ended.get("reason"), "restarts": st.get("restartCount"),
        "current": mib(int(cur)) if cur.isdigit() else None,
        "high": matrix.container_high(cg) if cg else None,
        "stalled": pressure_totals(on_node(f"{cg}/memory.pressure")) if cg else None,
    }


def session_pods(ctx, sessions):
    """Every session pod of the run, by session."""
    pods = json.loads(kube(ctx, "get", "pods", "-A", "-l", "app=afk-session", "-o", "json"))["items"]
    out = {}
    for p in pods:
        text = json.dumps(p["metadata"].get("labels", {})) + json.dumps(p["metadata"].get("annotations", {})) + p["metadata"]["name"]
        sid = next((s for s in sessions if s in text), None)
        if sid:
            out.setdefault(sid, []).append(pod_reading(p))
    return out


def running_in(tick):
    """How many of the run's sessions had a pod running at a tick."""
    return sum(1 for pods in tick["pods"].values() if any(p["phase"] == "Running" for p in pods))


def moves_of(seen, uids):
    """Each pod a session lost, by the reason Kubernetes gave, or `replaced`."""
    moves = []
    for uid in uids[:-1]:
        last = [p for _, p in seen if p["uid"] == uid][-1]
        moves.append(last["reason"] or last["ended"] or "replaced")
    if len(uids) == 1:
        last = seen[-1][1]
        moves += [why for why in [last["reason"] or last["ended"]] if why]
    return moves


def stalls_of(seen, uids):
    """Seconds stalled on memory (the growth of memory.pressure's `full`
    across each pod's ticks), and the tick at the worst of it with the
    node's free memory then."""
    stalled, worst = 0.0, None
    for uid in uids:
        pts = [(t, p) for t, p in seen if p["uid"] == uid and (p["stalled"] or {}).get("full") is not None]
        for (_, a), (t1, b) in zip(pts, pts[1:]):
            d = max(0, b["stalled"]["full"] - a["stalled"]["full"])
            stalled += d
            if d > (worst or {}).get("stalledS", 0):
                worst = {"at": t1["at"], "stalledS": round(d, 1), "nodeFree": t1["node"]["free"], "current": b["current"], "high": b["high"], "limit": b["limit"]}
    return round(stalled, 1), worst


def first_of(seen, key):
    return next((p[key] for _, p in seen if p[key]), None)


def session_summary(run, name, sid):
    """What the ticks show of one session."""
    seen = [(t, p) for t in run.ticks for p in t["pods"].get(sid, [])]
    uids = list(dict.fromkeys(p["uid"] for _, p in seen))
    first = next((t["at"] for t, p in seen if p["phase"] == "Running"), None)
    end = run.closed.get(name)
    stalled, worst = stalls_of(seen, uids)
    return {
        "session": sid, "pods": len(uids), "asked": first_of(seen, "request"), "limit": first_of(seen, "limit"),
        "waitedS": round(first - run.started) if first else None,
        "ranS": round(end - first) if end and first else None, "profileS": round(profile_seconds(run.profiles[name])),
        "peakCurrent": max((p["current"] or 0 for _, p in seen), default=0), "moves": moves_of(seen, uids) if seen else [],
        "stalledFullS": stalled, "worstStall": worst, "done": end is not None,
    }


def summary(run):
    """What the ticks show, by session and for the node."""
    return {"peakRunning": max((running_in(t) for t in run.ticks), default=0),
            "nodePeakWorkingSet": max((t["node"]["workingSet"] for t in run.ticks), default=None),
            "nodeLeastFree": min((t["node"]["free"] for t in run.ticks), default=None),
            "sessions": {name: session_summary(run, name, sid) for name, sid in run.sessions.items()}}


class Run:
    """One replay: the board, its sessions and what each tick read."""

    def __init__(self, args, board, profiles):
        self.args, self.board, self.profiles = args, board, profiles
        self.ctx = args.context
        self.started = time.time()
        self.todos, self.sessions, self.closed = {}, {}, {}
        self.ticks, self.base, self.transcripts = [], {}, {}

    def write(self):
        """The run's record as it stands, in --out: replay-<label>.json."""
        record = {"label": self.args.label, "align": self.args.align, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                  **summary(self), "base": self.base, "transcripts": self.transcripts, "ticks": self.ticks}
        with open(f"{self.args.out}/replay-{self.args.label or 'run'}.json", "w") as f:
            json.dump(record, f, indent=1)
        return record

    def start(self, pids):
        """Every profile's session, in its product: a placed todo for a Do, an exploration's first message for one."""
        align_to = max(p["peakAt"] for p in self.profiles.values()) if self.args.align else None
        for n, p in self.profiles.items():
            pid = pids[n]
            body = f"A replayed {p['job']} (AFK-2629): profile {n}, {round(profile_seconds(p) / 60)} min. Nothing here needs a person."
            block = "\n\n```afk-script\n" + json.dumps(script(p, align_to)) + "\n```\n"
            if p["job"] == "exploration":
                s = self.board.call("POST", "/api/explorations", {"altitude": "product", "attachId": pid, "prompt": body + block})
                self.sessions[n] = (s.get("session") or s).get("id")
            else:
                self.todos[n] = self.board.call("POST", f"/api/products/{pid}/todos", {"title": f"Replay {n}", "body": body + block})["todo"]
                self.board.call("POST", f"/api/todos/{self.todos[n]['id']}/place", {})
            print(f"  {n} started")

    def note_ends(self):
        """Each Do's session once it has one, and each session's end: a Do's todo closed, an exploration ended."""
        for n, t in self.todos.items():
            rows = [] if n in self.sessions else sql(self.ctx, f"select row_to_json(s) from (select id from sessions where attach_id = '{t['id']}' and mode = 'do' order by created_at limit 1) s")
            if rows:
                self.sessions[n] = rows[0]["id"]
            if n not in self.closed and self.board.call("GET", f"/api/todos/{t['id']}").get("todo", {}).get("state") == "closed":
                self.ended(n, "closed")
        for n, sid in self.sessions.items():
            if n in self.todos or n in self.closed:
                continue
            st = sql(self.ctx, f"select row_to_json(s) from (select status from sessions where id = '{sid}') s")
            if st and st[0]["status"] in ("ended", "error"):
                self.ended(n, "ended")

    def ended(self, name, how):
        self.closed[name] = time.time()
        print(f"  {name} {how} after {round((self.closed[name] - self.started) / 60)} min")

    def tick(self):
        tick = {"at": time.time(), "node": node_room(self.ctx), "pods": session_pods(self.ctx, list(self.sessions.values()))}
        self.ticks.append(tick)
        platform_use(self.ctx, self.base)
        print(f"  {time.strftime('%H:%M:%S', time.gmtime())} running {running_in(tick)}, node {tick['node']['workingSet']} MiB, free {tick['node']['free']} MiB", flush=True)

    def watch(self):
        """Ticks every 15 s until every session has ended or --hours run out,
        the record written every five minutes so a run cut short still leaves what it saw."""
        end = self.started + self.args.hours * 3600
        while time.time() < end:
            self.note_ends()
            self.tick()
            if len(self.closed) == len(self.profiles):
                return
            if len(self.ticks) % 20 == 0:
                self.write()
            time.sleep(15)

    def read_transcripts(self):
        """Each session's own lines on moves, stalls and its replay."""
        for n, sid in self.sessions.items():
            rows = sql(self.ctx, f"select row_to_json(e) from (select type, payload from session_events where session_id = '{sid}' order by seq) e")
            lines = [f"{r['type']}: {json.dumps(r['payload'])[:300]}" for r in rows]
            self.transcripts[n] = [line for line in lines if re.search(r"moved|resiz|stalled|evict|OOM|replayed|waiting", line, re.I)][-12:]


def signed_in(args):
    """The board, signed in through Dex with the password on stdin."""
    password = sys.stdin.read().strip()
    board = Board(args.ca)
    for _ in range(30):
        try:
            board.sign_in(password)
            print("✓ signed in as admin@afk.localhost")
            return board
        except (matrix.urllib.error.URLError, ConnectionError, TimeoutError):
            time.sleep(10)
    raise SystemExit("✗ the board never answered at " + matrix.URL)


def products_for(board, args, names):
    """Personal on the local cell, resumed, and each profile's product with
    no role on: the run's own, or, with --learned, the profile's."""
    cell = next(c for c in board.call("GET", "/api/cells")["cells"] if c.get("name") in ("local", "Local cell") or c.get("displayName") == "Local cell")
    board.call("PATCH", "/api/clients/personal", {"cellId": cell["id"]})
    board.call("PATCH", f"/api/cells/{cell['id']}", {"pause": None})
    print(f"✓ Personal on {cell['id']}, resumed")
    if args.learned:
        return {n: product_named(board, f"replay {n}") for n in names}
    pid = product_named(board, f"replay {args.label}".strip())
    return {n: pid for n in names}


def product_named(board, name):
    """A product of that name, made where there is none, with no role on."""
    made = next((p for p in board.call("GET", "/api/products")["products"] if p.get("name") == name), None)
    made = made or board.call("POST", "/api/products", {"name": name, "ask": "Replayed sessions on the local sample (AFK-2629)."})
    pid = (made.get("product") or made)["id"]
    for role in matrix.ROLES:
        try:
            board.call("PATCH", f"/api/products/{pid}/roles", {"role": role, "on": False})
        except SystemExit:
            pass
    return pid


def main():
    a = argparse.ArgumentParser()
    for f in ("root", "context", "ca", "out", "label", "only"):
        a.add_argument("--" + f, default="")
    a.add_argument("--align", action="store_true")
    a.add_argument("--hours", type=float, default=8)
    a.add_argument("--learned", action="store_true")
    a.add_argument("--short", type=int, default=0)
    args = a.parse_args()
    board = signed_in(args)
    profiles = {p["name"]: shortened(p, args.short) if args.short else p
                for p in json.load(open(PROFILES))["profiles"] if not args.only or p["name"] in args.only.split(",")}
    pids = products_for(board, args, list(profiles))
    matrix.quiet(board, args.context)
    run = Run(args, board, profiles)
    run.start(pids)
    run.watch()
    run.read_transcripts()
    record = run.write()
    print(json.dumps({k: record[k] for k in ("peakRunning", "nodePeakWorkingSet", "nodeLeastFree", "sessions")}, indent=1))
    print("base:", json.dumps(run.base))


if __name__ == "__main__":
    main()
