import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

const HUB = path.join(__dirname, "../../../deploy/hub");

// A kubectl that stands in for `port-forward svc/zot` while the hub's Zot rolls
// with Recreate (AFK-6904): each forward is a process of its own, numbered from 1.
// One numbered below ANSWERS_FROM runs and never answers, as a forward begun in
// the gap does; from ANSWERS_FROM on, it serves /v2/ on the local port it was
// given. ANSWERS_FROM=0 never answers. Every call is logged, one line each.
// Each forward answers its first GATE_502 GETs of /v2/ with 502, as the hub's
// gate does until Zot listens behind it (AFK-8519), then V2 (200 unless set);
// a HEAD of a manifest answers MANIFEST, with DIGEST where that is 200. Each
// GET's Authorization header, or -, is logged too. Any
// call but a port-forward (`get service zot`) succeeds and serves nothing.
const KUBECTL = String.raw`#!/usr/bin/env python3
import http.server, os, sys, time
d = os.environ["STAND_IN"]
log = os.path.join(d, "calls.log")
n = sum(1 for _ in open(log)) + 1 if os.path.exists(log) else 1
open(log, "a").write(" ".join(sys.argv[1:]) + "\n")
if "port-forward" not in sys.argv:
    sys.exit(0)
port = int(sys.argv[-1].split(":")[0])
first = int(os.environ["ANSWERS_FROM"])
if not first or n < first:
    time.sleep(3600)
gate = [int(os.environ.get("GATE_502", "0"))]
class Zot(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/v2/" and gate[0] > 0:
            gate[0] -= 1; status = 502
        else:
            status = int(os.environ.get("V2", "200")) if self.path == "/v2/" else 404
        open(os.path.join(d, "answers.log"), "a").write(f"{status}\n")
        open(os.path.join(d, "auth.log"), "a").write(f"{self.headers.get('Authorization') or '-'}\n")
        self.send_response(status); self.end_headers()
    def do_HEAD(self):
        status = int(os.environ.get("MANIFEST", "404"))
        self.send_response(status)
        if status == 200: self.send_header("Docker-Content-Digest", os.environ["DIGEST"])
        self.end_headers()
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", port), Zot).serve_forever()
`;

/**
 * How much faster than real time the scripts' sleeps run (AFK-9050): each
 * sleeps a tenth of what it asks, so their one-second polls and their bounds
 * pass in a tenth of the time. Their clock starts at 0 and moves only by
 * those sleeps (AFK-12594), so a stall of a loaded host never carries it past
 * a bound, while each window the stand-in's own start must fit in, where a
 * case expects that start to answer, stays at 2 s or more of real time.
 */
const FAST = 10;

/** What a loaded host may add to a bound, in real seconds: a guard against a hang, since each bound is held on the script's own clock. */
const MARGIN_S = 10;

/** Python run with the stand-in kubectl first on PATH and `env` beside it: what it printed, every kubectl call, and each /v2/ answer. */
const standIn = (lines: string[], env: Record<string, string>, args: string[] = []) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-zot-forward-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "kubectl"), KUBECTL);
  chmodSync(path.join(dir, "kubectl"), 0o755);
  // The stand-in speaks plain HTTP: the TLS Zot answers on is the only thing left out.
  // The scripts' clock starts at 0 and moves only by their own sleeps, each a
  // FAST-th of real time, set before any is imported (AFK-9050, AFK-12594); the
  // stand-in kubectl is a process of its own, on real time.
  const script = [
    "import http.client, sys, time",
    "sys.dont_write_bytecode = True",
    `FAST = ${FAST}`,
    "real_sleep, clock = time.sleep, [0]",
    "def sleep(s):\n    real_sleep(s / FAST); clock[0] += s",
    "time.sleep = sleep",
    "time.monotonic = lambda: clock[0]",
    "plain = http.client.HTTPConnection",
    "http.client.HTTPSConnection = lambda host, port, context=None, timeout=None: plain(host, port, timeout=timeout)",
    ...lines,
  ].join("\n");
  const started = Date.now();
  const run = spawnSync("python3", ["-I", "-c", script, ...args], {
    cwd: tmpdir(),
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_IN: dir, ANSWERS_FROM: "1", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  const read = (f: string) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf8").trim().split("\n") : []);
  return { ...run, dir, calls: read("calls.log"), answers: read("answers.log"), auths: read("auth.log"), seconds: (Date.now() - started) / 1000 };
};

/** zot_forward.open against the stand-in, at a bound of `bound` seconds and `quiet` before each fresh forward, with the seconds its clock read where open() ended. */
const forward = (answersFrom: number, bound: number, quiet: number, env: Record<string, string> = {}) => {
  const r = standIn(
    [
      `sys.path.insert(0, ${JSON.stringify(HUB)})`,
      "import zot_forward",
      "try:",
      `    proc, port = zot_forward.open("hub", "afk", "the hub's Zot", bound=${bound}, quiet=${quiet})`,
      "finally:",
      '    print(f"clock {time.monotonic()}", file=sys.stderr)',
      'print(f"answered on {port}")',
      "proc.terminate(); proc.wait()",
    ],
    { ANSWERS_FROM: String(answersFrom), ...env },
  );
  return { ...r, clock: Number(r.stderr.match(/^clock (\S+)$/m)?.[1]) };
};

describe("a forward to the hub's Zot across its Recreate rollout (AFK-6904)", () => {
  it("starts a fresh forward when the first never answers, and returns the one that does", () => {
    // A quiet of 20 s is 2 s of real time for the second forward's start to answer in.
    const r = forward(2, 60, 20);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^answered on \d+$/m);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[0]).toMatch(/^--context hub -n afk port-forward svc\/zot \d+:443$/);
  }, 60_000);

  it("fails within its bound where Zot never answers, saying Zot didn't come back", () => {
    const r = forward(0, 5, 2);
    expect(r.status).not.toBe(0);
    // A silent forward is given up after 2 seconds, so the 5 start three, at 0, 2 and 4, as the script counts them:
    // a stand-in killed before it logs its call isn't in calls.log.
    expect(r.stderr).toMatch(/the hub's Zot didn't answer within 5 seconds, through 3 port-forwards: it hasn't come back since it last restarted/);
    // It waited out its bound on its own clock, and gave up then.
    expect(r.clock).toBe(5);
    expect(r.seconds).toBeGreaterThanOrEqual(5 / FAST);
    expect(r.seconds).toBeLessThan(5 / FAST + MARGIN_S);
  }, 60_000);
});

describe("waiting for a hub's Zot behind its gate (AFK-8519)", () => {
  it("takes the gate's 502s, before Zot listens behind it, for no answer, and returns once Zot answers", () => {
    const r = forward(1, 60, 20, { GATE_502: "3" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.answers).toEqual(["502", "502", "502", "200"]);
    expect(r.calls).toHaveLength(1);
  }, 60_000);

  it("counts a Zot behind htpasswd answering 401 as Zot", () => {
    const r = forward(1, 60, 20, { V2: "401" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.answers).toEqual(["401"]);
  }, 60_000);

  it("fails within its bound where only the gate ever answers", () => {
    // A bound of 20 s is 2 s of real time for the one forward's start to answer in.
    const r = forward(1, 20, 20, { GATE_502: "1000" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/the hub's Zot didn't answer within 20 seconds/);
    expect(r.clock).toBe(20);
    expect(r.seconds).toBeGreaterThanOrEqual(20 / FAST);
    expect(r.seconds).toBeLessThan(20 / FAST + MARGIN_S);
    expect(r.answers.length).toBeGreaterThanOrEqual(1);
    expect(r.answers.every((a) => a === "502")).toBe(true);
  }, 60_000);

  // zot-copy.py's port-forwards, as publish-release.py's apply pushes through them: its Fwd class alone, before the copy starts.
  const fwdUp = (env: Record<string, string>) =>
    standIn(
      [
        `src = open(${JSON.stringify(path.join(HUB, "../cell/zot-copy.py"))}).read().split("\\nLAYOUT = ")[0]`,
        "ns = {'__name__': 'zot_copy'}",
        "exec(compile(src, 'zot-copy.py', 'exec'), ns)",
        "f = ns['Fwd']('afk'); f.up()",
        "print('up')",
        "f.down()",
      ],
      env,
      ["afk-cell-x", "afk", "afk/hub", "abc1234", "hub"],
    );

  it("has zot-copy.py's forward wait out the gate's 502s, and count 401 as Zot", () => {
    const r = fwdUp({ GATE_502: "2" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("up\n");
    expect(r.answers).toEqual(["502", "502", "200"]);
    const u = fwdUp({ V2: "401" });
    expect(u.status, u.stderr).toBe(0);
    expect(u.answers).toEqual(["401"]);
  }, 60_000);

  // zot-copy.py's target, as a full copy's install pushes the agent's image into its cell's Zot (AFK-3161): signed in from a file alone.
  const signedIn = (env: Record<string, string>) =>
    standIn(
      [
        `src = open(${JSON.stringify(path.join(HUB, "../cell/zot-copy.py"))}).read().split("\\nLAYOUT = ")[0]`,
        "ns = {'__name__': 'zot_copy'}",
        "exec(compile(src, 'zot-copy.py', 'exec'), ns)",
        "src_f, dst_f = ns['Fwd']('afk'), ns['Fwd']('afk-cell-copy', ns['TO_AUTH'])",
        "for f in (src_f, dst_f):",
        "    f.up(); c = f.conn(); c.request('GET', '/v2/', headers={'Accept': '*/*'}); c.getresponse().read(); f.down()",
        "print('up')",
      ],
      env,
      ["afk", "afk-cell-copy", "afk/agent", "abc1234", "copy"],
    );

  it("has zot-copy.py sign in to its target alone, from ZOT_COPY_TO_AUTH_FILE, and to neither without it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-zot-auth-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, "zot-builder"), "builder:s3cret");
    const r = signedIn({ ZOT_COPY_TO_AUTH_FILE: path.join(dir, "zot-builder") });
    expect(r.status, r.stderr).toBe(0);
    // Each forward's wait, then its request: the source's two unsigned, the target's two signed.
    const basic = `Basic ${Buffer.from("builder:s3cret").toString("base64")}`;
    expect(r.auths).toEqual(["-", "-", basic, basic]);
    expect(r.calls.join("\n")).not.toContain("s3cret");
    const none = signedIn({});
    expect(none.status, none.stderr).toBe(0);
    expect(none.auths).toEqual(["-", "-", "-", "-"]);
  }, 60_000);

  // publish-release.py's diff against the stand-in, for a release of one image: what held() makes of Zot's answer to its HEAD.
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const diff = (env: Record<string, string>) => {
    const inst = mkdtempSync(path.join(tmpdir(), "afk-publish-"));
    onTestFinished(() => rmSync(inst, { recursive: true, force: true }));
    writeFileSync(path.join(inst, "hub.env"), "AFK_KUBE_CONTEXT=hub\n");
    writeFileSync(path.join(inst, "release.json"), JSON.stringify({ commit: "b".repeat(40), cell: "x", images: [{ from: "release/hub", digest: DIGEST, to: "afk/hub", tag: "abc1234" }] }));
    return standIn(
      [`sys.argv = ["publish-release.py", ${JSON.stringify(inst)}, "diff"]`, "import runpy", `runpy.run_path(${JSON.stringify(path.join(HUB, "publish-release.py"))}, run_name="__main__")`],
      // Copied by afk, so the diff weighs no fit and reaches no disk sidecar.
      { AFK_RELEASE_FROM: "hub", DIGEST, ...env },
    );
  };

  it("has publish-release.py's held() read 200 as held and 404 as not, and stop on anything else, naming it", () => {
    const held = diff({ MANIFEST: "200" });
    expect(held.status, held.stderr).toBe(0);
    expect(held.stdout).not.toMatch(/### afk-publish/);
    const lacking = diff({ MANIFEST: "404" });
    expect(lacking.status, lacking.stderr).toBe(0);
    expect(lacking.stdout).toContain(`### afk-publish afk/hub:abc1234 ${DIGEST} -`);
    const dropped = diff({ MANIFEST: "502" });
    expect(dropped.status).not.toBe(0);
    expect(dropped.stderr).toMatch(/the hub's Zot answered 502 for afk\/hub:abc1234: it isn't answering/);
    expect(dropped.stdout).not.toMatch(/### afk-publish/);
  }, 60_000);
});
