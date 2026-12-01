"""
A port-forward to a Zot, for publish-release.py, kept apart so a test can
drive it against a stand-in kubectl (AFK-6904).

`kubectl port-forward svc/zot` picks a pod as it starts, and never moves to
another. The hub's Zot rolls with `strategy: Recreate`, so a forward begun
in the gap after a chart upgrade that restarts it never answers: the diff a
delivery runs straight after its apply failed so on 13 Nov. open() starts a
fresh forward whenever one exits or stays silent for `quiet` seconds, until
Zot answers GET /v2/ (answers()) or `bound` seconds pass, and only then gives up, saying
that Zot didn't come back.

Standard library only.
"""
import http.client, socket, ssl, subprocess, time


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def connect(port, timeout):
    """A connection to the forward: Zot answers TLS on its own certificate, which nothing here verifies."""
    return http.client.HTTPSConnection("127.0.0.1", port, context=ssl._create_unverified_context(), timeout=timeout)


def answers(port):
    """Zot itself answering GET /v2/: 200, or 401 behind htpasswd. The hub's gate answers 502 until Zot listens behind it
    (zot.yaml), so an answer of 500 or more is no answer (AFK-8519)."""
    try:
        c = connect(port, 10); c.request("GET", "/v2/"); r = c.getresponse(); r.read(); c.close()
        return r.status < 500
    except (OSError, http.client.HTTPException):
        return False


def minutes(s):
    return f"{s // 60} minutes" if s >= 120 and s % 60 == 0 else f"{s} seconds"


def open(ctx, ns, who, bound=300, quiet=15):
    """A forward to svc/zot in `ns` that answers, as (process, local port); SystemExit once `bound` seconds pass without one."""
    deadline = time.monotonic() + bound
    tries = 0
    while True:
        port = free_port(); tries += 1
        proc = subprocess.Popen(["kubectl", "--context", ctx, "-n", ns, "port-forward", "svc/zot", f"{port}:443"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        give_up = min(time.monotonic() + quiet, deadline)
        while True:
            if answers(port):
                return proc, port
            if proc.poll() is not None or time.monotonic() >= give_up:
                break
            time.sleep(1)
        proc.terminate(); proc.wait()
        if time.monotonic() >= deadline:
            raise SystemExit(f"{who} didn't answer within {minutes(bound)}, through {tries} port-forward{'s' if tries != 1 else ''}: "
                             "it hasn't come back since it last restarted")
