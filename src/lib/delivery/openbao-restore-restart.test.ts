import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const RESTORE = path.join(__dirname, "../../../deploy/hub/openbao/restore.py");

// A stand-in kubectl for openbao-0's restart (AFK-3430). Its pod comes back
// Running at once, under a new uid. The first port-forward made after the
// delete exits on its first connection, as kubectl's does on one the pod
// refuses; later ones close the first `refused` connections after the
// delete unanswered, counting them in the state's `unanswered`, then serve
// sys/seal-status from the state's `after`. A count rather than a time, so
// the case meets that phase however slow its pod (AFK-3620). A migrating
// unseal moves `after` onto the M5's key alone.
const KUBECTL = String.raw`#!/usr/bin/env python3
import http.server, json, os, sys, time
STATE = os.environ["STAND_IN_STATE"]
def load():
    with open(STATE) as f: return json.load(f)
def save(s):
    with open(STATE + ".tmp", "w") as f: json.dump(s, f)
    os.replace(STATE + ".tmp", STATE)
a = sys.argv[1:]
while a and a[0] in ("--context", "-n", "--namespace"): a = a[2:]
s = load()
if a[:2] == ["get", "pod"]:
    print(s["uid"] + (" Running" if "phase" in a[-1] else ""), end="")
elif a[:2] == ["delete", "pod"]:
    s.update(uid=s["uid"] + "x", deleted_at=time.time(), dying=True); save(s)
elif a[0] == "port-forward":
    port = int(a[-1].split(":")[0])
    dies = s.get("dying", False)
    if dies:
        s["dying"] = False; save(s)
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *x): pass
        def answer(self):
            s = load()
            if dies:
                s["exits"] = s.get("exits", 0) + 1; save(s); os._exit(1)
            if "deleted_at" in s and s.get("unanswered", 0) < s["refused"]:
                s["unanswered"] = s.get("unanswered", 0) + 1; save(s)
                self.close_connection = True; return
            seal = s["after"] if "deleted_at" in s else s["before"]
            if self.command == "PUT" and self.path == "/v1/sys/unseal":
                seal.update(sealed=False, migration=False, n=1, t=1); save(s)
            body = json.dumps(seal).encode()
            self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body)
        do_GET = do_PUT = do_POST = answer
    http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
`;

// restore.py's main(), its kubectl the stand-in on PATH. Only its waits are
// shortened, the M5's unseal key given, and rekey.py's rotation done to the
// stand-in's state, since those are AFK-2574's and not this restart's.
const HARNESS = String.raw`import importlib.util, json, os, sys, time
path, extra, deadline = sys.argv[1], json.loads(sys.argv[2]), int(sys.argv[3])
sys.argv = [path, "--context", "afk-example", *extra]
spec = importlib.util.spec_from_file_location("restore", path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
sleep = time.sleep
m.time.sleep = lambda s: sleep(s / 10)
m.RESTART_DEADLINE = deadline
m.unseal_key = lambda: "the-m5s-key"
def rekey(addr, keys, before):
    with open(os.environ["STAND_IN_STATE"]) as f: s = json.load(f)
    s["after"].update(n=3, t=2)
    with open(os.environ["STAND_IN_STATE"], "w") as f: json.dump(s, f)
m.rekey.rekey = rekey
m.main()`;

const SEAL = { type: "azurekeyvault", initialized: true, recovery_seal: true };
const SEALED = { ...SEAL, sealed: true, migration: false, n: 3, t: 2 };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function restore(after: object, { before = SEALED as object, refused = 2, deadline = 20, extra = [] as string[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "restore-restart-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "kubectl"), KUBECTL);
  chmodSync(path.join(dir, "kubectl"), 0o755);
  const state = path.join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ uid: "u1", refused, before, after }));
  const r = spawnSync("python3", ["-I", "-c", HARNESS, RESTORE, JSON.stringify(extra), String(deadline)], {
    encoding: "utf8",
    cwd: dir,
    timeout: 60_000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_IN_STATE: state },
  });
  const lines = `${r.stdout}${r.stderr}`.trim().split("\n");
  return { status: r.status, last: lines.at(-1)!, out: r.stdout, state: JSON.parse(spawnSync("cat", [state], { cwd: tmpdir(), encoding: "utf8" }).stdout) };
}

describe("restore.py keeps its port-forward across openbao-0's restart (AFK-3430)", () => {
  it("on the forward path, re-makes the forward that died and goes on to the migration, the rekey and its result line", () => {
    const out = restore({ ...SEAL, sealed: true, migration: true, n: 1, t: 1 });
    expect(out.state.exits).toBe(1);
    expect(out.state.unanswered).toBe(2);
    expect(out.out).toContain("✓ the seal migrated from the M5's Shamir key to this hub's Key Vault");
    expect(out.last).toBe("✓ restore finished: seal migrated to azurekeyvault, rekey verified; unsealed, not migrating, recovery 3 share(s), threshold 2");
    expect(out.status).toBe(0);
  }, 60_000);

  it("on the rollback path, ends on the closing status once OpenBao has unsealed itself", () => {
    const out = restore({ ...SEAL, sealed: false, migration: false, n: 3, t: 2 });
    expect(out.state.exits).toBe(1);
    expect(out.state.unanswered).toBe(2);
    expect(out.last).toBe("✓ restore finished: on its own azurekeyvault seal, no migration, no rekey; unsealed, not migrating, recovery 3 share(s), threshold 2");
    expect(out.status).toBe(0);
  }, 60_000);

  it("past the deadline, says what went in and names the --resume that picks up", () => {
    const out = restore({ ...SEAL, sealed: true, migration: true, n: 1, t: 1 }, { refused: 1e9, deadline: 1 });
    expect(out.status).not.toBe(0);
    expect(out.last).toBe(
      "✗ nothing was restored by this run (it found OpenBao sealed, as a restore leaves it), but openbao-0 didn't answer sys/seal-status " +
        "through a port-forward within 1 s of its restart. Once `kubectl --context afk-example -n openbao get pod openbao-0` shows it " +
        "Running, pick up with: python3 deploy/hub/openbao/restore.py --context afk-example --resume",
    );
  }, 60_000);

  it("--resume over an unsealed store restores nothing and only reads where it is", () => {
    const out = restore({}, { before: { ...SEAL, sealed: false, migration: false, n: 3, t: 2 }, extra: ["--resume"] });
    expect(out.state.uid).toBe("u1");
    expect(out.out).toContain("--resume restores nothing");
    expect(out.last).toBe("✓ restore finished: on its own azurekeyvault seal, no migration, no rekey; unsealed, not migrating, recovery 3 share(s), threshold 2");
    expect(out.status).toBe(0);
  }, 60_000);
});
