import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dropDetail } from "./helm";
import { deliveryDangers } from "./gate";
import { SIGNATURE_ANNOTATION, SIMPLE_SIGNING, signatureTag } from "../../../cell-agent/release-verify.mts";
import { signingPayload } from "../release-signing";

/**
 * deploy/cell/install.sh's release_key in a fence delivery (AFK-6787): where
 * the commit's hub/release.json names another runner than the live hub's, the
 * fence keeps the key only where the live runner carries a signature by it in
 * the hub's Zot, and a lookup that can't answer stops the run. The real
 * script runs against stand-ins for kubectl and helm, and a Zot of the test's
 * own behind kubectl port-forward's stand-in, read by the real
 * deploy/cell/live-release-key.mts.
 */
const has = (cmd: string, ...args: string[]) => {
  try {
    execFileSync(cmd, args, { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cell/install.sh");
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const pem = (k: ReturnType<typeof generateKeyPairSync>["publicKey"]) => k.export({ type: "spki", format: "pem" }).toString();
const release = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("ec", { namedCurve: "P-256" });

/** The hub's Zot: manifests by repository and reference, blobs by digest, and a status to answer every read with where set. */
const manifests = new Map<string, Buffer>();
const blobs = new Map<string, Buffer>();
let failWith = 0;
const OLD = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [], n: "old" }));
const NEW = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [], n: "new" }));

/** Sign the runner at `tag` with `key`, as the hub's Zot holds a signed release's runner (deploy/hub/publish-release.py). */
function signRunner(index: Buffer, key: typeof release.privateKey) {
  const digest = sha(index);
  const body = signingPayload("zot/afk/runner", digest, "0".repeat(40));
  blobs.set(sha(body), body);
  const signature = sign("sha256", body, { key, dsaEncoding: "der" }).toString("base64");
  manifests.set(
    `afk/runner:${signatureTag(digest)}`,
    Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [{ mediaType: SIMPLE_SIGNING, size: body.length, digest: sha(body), annotations: { [SIGNATURE_ANNOTATION]: signature } }] })),
  );
}

const dir = mkdtempSync(path.join(tmpdir(), "cell-release-key-"));
const bin = path.join(dir, "bin");
let zot: Server;
let zotPort = 0;
const openssl = has("openssl", "version");

/** port-forward's stand-in: the local port, the Zot's, and `once` for a forward that answers once. */
const FORWARD = `import net from "node:net";
import { appendFileSync } from "node:fs";
const [, , from, to, once] = process.argv;
appendFileSync(process.env.FAKE_FORWARD_PIDS, process.pid + "\\n");
const server = net.createServer((c) => {
  // once: the forward answers its first connection and then refuses, as one to a Zot whose pod has gone.
  if (once) { server.close(); c.on("close", () => process.exit(0)); }
  const u = net.connect(Number(to), "127.0.0.1"); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy());
}).listen(Number(from), "127.0.0.1");
`;

beforeAll(async () => {
  if (!openssl) return;
  mkdirSync(bin);
  const stand = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}`);
    chmodSync(path.join(bin, name), 0o755);
  };
  // port-forward's stand-in carries the script's local port to the test's Zot, unless the forward is down,
  // after FAKE_FORWARD_LATE seconds where set, and notes its pid so a case can see it ended with the script.
  // The cell's forwards take their turns from FAKE_CELL_FORWARDS, one a forward (AFK-9976): kubectl's line
  // where the API server can't reach the node (eof), where Zot's pod is restarting (notrunning) or where the
  // forward is refused (forbidden), a forward that answers once and then refuses (once), and past the list, ok.
  // An eoflate turn is an eof that ends 2 s late, as a forward can on a loaded host (AFK-14500).
  writeFileSync(path.join(dir, "forward.mjs"), FORWARD);
  stand(
    "kubectl",
    `echo "kubectl $*" >> "$FAKE_LOG"
case "$*" in
  *"get deploy afk-hub"*AFK_CELL_CHART_VERSION*) printf '0.3.0' ;;
  *"get deploy afk-hub"*AFK_CELL_CHART_DIGEST*) printf 'sha256:feed' ;;
  *"get deploy afk-hub"*AFK_CELL_RUNNER_IMAGE*) printf '%s' "$FAKE_RUNNER" ;;
  *"get deploy afk-hub"*) ;;
  *" port-forward "*)
    [ -n "$FAKE_FORWARD_DOWN" ] && exit 1
    [ -n "$FAKE_CELL_FORWARD_DOWN" ] && [[ "$*" == *"--context fixture-cell "* ]] && exit 1
    once=""
    if [[ "$*" == *"--context fixture-cell "* ]]; then
      n=$(( $(cat "$FAKE_CELL_COUNT") + 1 )); echo "$n" > "$FAKE_CELL_COUNT"
      IFS=, read -ra turns <<< "$FAKE_CELL_FORWARDS"
      case "\${turns[$((n - 1))]:-ok}" in
        eof|eoflate) [ "\${turns[$((n - 1))]}" = eoflate ] && sleep 2; echo "error: error upgrading connection: error dialing backend: EOF" >&2; exit 1 ;;
        notrunning) echo "error: unable to forward port because pod is not running. Current status=Pending" >&2; exit 1 ;;
        forbidden) echo 'Error from server (Forbidden): services "zot" is forbidden: User "fixture" cannot get resource "services" in the namespace "afk-cell-fixture"' >&2; exit 1 ;;
        once) once=once ;;
      esac
    fi
    [ -n "$FAKE_FORWARD_LATE" ] && sleep "$FAKE_FORWARD_LATE"
    for a in "$@"; do case "$a" in *:443) exec node "$FAKE_FORWARD" "\${a%:443}" "$FAKE_ZOT_PORT" $once ;; esac; done ;;
esac
exit 0
`,
  );
  stand(
    "helm",
    `echo "helm $*" >> "$FAKE_LOG"
case "$*" in
  *" pull "*) d=""; prev=""; for a in "$@"; do [ "$prev" = --destination ] && d=$a; prev=$a; done; : > "$d/afk-cell-0.3.0.tgz" ;;
  *" show values "*) [ -n "$FAKE_AGENT_IMAGE" ] && echo "agentImage: $FAKE_AGENT_IMAGE" ;;
  *" history afk-cell "*) printf '[{"chart":"afk-cell-0.3.0","status":"deployed"}]' ;;
esac
exit 0
`,
  );
  stand("shasum", `echo "feed  $3"\n`);
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "zot.key", "-out", "zot.crt", "-days", "1", "-subj", "/CN=zot.afk.svc");
  zot = createServer({ key: readFileSync(path.join(dir, "zot.key")), cert: readFileSync(path.join(dir, "zot.crt")) }, (req, res) => {
    const url = req.url ?? "";
    // A status on every read but the forward's wait, which takes 500 and up for the hub's gate (AFK-8537).
    if (url === "/v2/") return res.writeHead(200).end("{}");
    if (failWith) return res.writeHead(failWith).end();
    const m = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(url);
    const b = /^\/v2\/.+\/blobs\/(.+)$/.exec(url);
    const body = m ? manifests.get(`${m[1]}:${decodeURIComponent(m[2])}`) : b ? blobs.get(decodeURIComponent(b[1])) : undefined;
    if (!body) return res.writeHead(404).end();
    res.writeHead(200, m ? { "docker-content-digest": sha(body) } : {}).end(body);
  });
  await new Promise<void>((resolve) => zot.listen(0, "127.0.0.1", resolve));
  zotPort = (zot.address() as AddressInfo).port;
  manifests.set("afk/runner:old", OLD);
  manifests.set("afk/runner:new", NEW);

  const cell = path.join(dir, "cells", "fixture");
  mkdirSync(cell, { recursive: true });
  mkdirSync(path.join(dir, "hub"));
  writeFileSync(path.join(cell, "values.yaml"), "cell: fixture\n");
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cell\nHUB_KUBE_CONTEXT=fixture-hub\nCELL_VALUES=values.yaml\n");
});
afterAll(() => {
  zot?.close();
  rmSync(dir, { recursive: true, force: true });
});

let runs = 0;
/** Whether `pid` still runs 2 s on, as a killed process may take a moment to go. */
async function lingers(pid: number) {
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}
/** A fence delivery at a commit whose hub/release.json names runner `tag` signed by `key` (or unsigned), against a live hub naming `live`. */
async function deliver({ cellForwards: turns = [], ...o }: { tag: string; key?: string; live: string; mode?: "apply" | "diff"; forwardDown?: boolean; cellForwardDown?: boolean; cellForwards?: string[]; forwardLate?: number; bound?: number; agentImage?: string }) {
  const n = ++runs;
  const log = path.join(dir, `calls-${n}`);
  writeFileSync(log, "");
  const pids = path.join(dir, `forwards-${n}`);
  writeFileSync(pids, "");
  const cellCount = path.join(dir, `cell-forwards-${n}`);
  writeFileSync(cellCount, "0");
  writeFileSync(path.join(dir, "hub", "release.json"), JSON.stringify({ commit: "0".repeat(40), images: [{ to: "afk/runner", tag: o.tag }], ...(o.key ? { key: o.key } : {}) }));
  const child = spawn("bash", [INSTALL, path.join(dir, "cells", "fixture")], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_RUNNER: `afk/runner:${o.live}`,
      FAKE_FORWARD: path.join(dir, "forward.mjs"),
      FAKE_ZOT_PORT: String(zotPort),
      FAKE_FORWARD_PIDS: pids,
      FAKE_FORWARD_DOWN: o.forwardDown ? "1" : "",
      FAKE_CELL_FORWARD_DOWN: o.cellForwardDown ? "1" : "",
      FAKE_FORWARD_LATE: o.forwardLate ? String(o.forwardLate) : "",
      FAKE_AGENT_IMAGE: o.agentImage ?? "",
      FAKE_CELL_FORWARDS: turns.join(","),
      FAKE_CELL_COUNT: cellCount,
      // The cell's Zot read's schedule in seconds, 15, 60 and 900 when unset, cut to the test's (AFK-11633):
      // a forward's 30 looks at 0.25 s give its node 7.5 s to listen (Verification standard 5.9). At 0.1 s,
      // 3 s was too few on the suite's check pod, run at 6.5 times its CPUs, where a forward that started
      // late failed the read again past the bound and the run installed nothing (AFK-13673). The bound is
      // wall-clock from the first failed read, so a case that reads again until a forward answers takes 30 s,
      // past any loaded host's forwards, and only a case whose forwards keep failing takes 2 s (AFK-14500).
      AFK_CELL_ZOT_WAIT: "0.1",
      AFK_CELL_ZOT_WAIT_CAP: "0.2",
      AFK_CELL_ZOT_BOUND: String(o.bound ?? 30),
      AFK_CELL_FORWARD_POLL: "0.25",
      AFK_DELIVERY_MODE: o.mode ?? "apply",
      AFK_DELIVERY_ID: "fixture-cell-fence@test",
    },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const upgrades = calls.filter((c) => c.startsWith("helm ") && c.includes(" upgrade --install "));
  const forwards = readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number);
  const cellForwards = Number(readFileSync(cellCount, "utf8"));
  return { status, said: out + err, upgrades, forwards, cellForwards, keyed: upgrades.length > 0 && upgrades.every((c) => c.includes("--set-file releaseVerify.key=")) };
}

describe.skipIf(!openssl)("a fence's release key where the live hub names another runner (AFK-6787)", () => {
  const KEY = pem(release.publicKey);

  it("keeps the key at a commit behind the hub, whose newer runner is signed by the same key", async () => {
    signRunner(NEW, release.privateKey);
    const r = await deliver({ tag: "old", key: KEY, live: "new" });
    expect(r.status, r.said).toBe(0);
    expect(r.upgrades).toHaveLength(2);
    expect(r.keyed).toBe(true);
    expect(r.said).toContain(`the live hub names afk/runner:new (${sha(NEW)}), not this release's runner, and it is signed by this release's key`);
  }, 30_000);

  it("gives no key at a commit ahead of a hub still running an unsigned runner (AFK-3764's case)", async () => {
    const r = await deliver({ tag: "new", key: KEY, live: "old" });
    expect(r.status, r.said).toBe(0);
    expect(r.upgrades).toHaveLength(2);
    expect(r.keyed).toBe(false);
    expect(r.said).toContain(`no release key from the hub's release.json (the live hub names afk/runner:old (${sha(OLD)}), not this release's runner: afk/runner@${sha(OLD)} carries no signature)`);
  }, 30_000);

  it("gives no key where the live runner is signed by another key", async () => {
    signRunner(NEW, other.privateKey);
    const r = await deliver({ tag: "old", key: KEY, live: "new" });
    expect(r.status, r.said).toBe(0);
    expect(r.keyed).toBe(false);
    expect(r.said).toContain("carries no signature by the release key that names it");
  }, 30_000);

  it("keeps the key without reading Zot where the live runner is the release's own", async () => {
    const r = await deliver({ tag: "new", key: KEY, live: "new" });
    expect(r.status, r.said).toBe(0);
    expect(r.keyed).toBe(true);
    expect(r.said).not.toContain("live hub names");
  }, 30_000);

  it("gives no key where the commit's release is unsigned, whatever the hub runs", async () => {
    const r = await deliver({ tag: "old", live: "new" });
    expect(r.status, r.said).toBe(0);
    expect(r.keyed).toBe(false);
    expect(r.said).toContain("no release key from the hub's release.json (the release it names is unsigned)");
  }, 30_000);

  it("stops before helm where Zot can't answer, in diff mode too, rather than drop the key", async () => {
    failWith = 503;
    try {
      for (const mode of ["apply", "diff"] as const) {
        const r = await deliver({ tag: "old", key: KEY, live: "new", mode });
        expect(r.status, r.said).toBe(2);
        expect(r.said).toContain("the hub's Zot answered 503");
        expect(r.said).toContain("couldn't be checked against this release's key: not delivered");
        expect(r.upgrades).toEqual([]);
      }
    } finally {
      failWith = 0;
    }
  }, 60_000);

  it("names a lost port-forward to the hub's Zot, and installs nothing", async () => {
    const started = Date.now();
    const r = await deliver({ tag: "old", key: KEY, live: "new", forwardDown: true });
    expect(r.status, r.said).toBe(2);
    expect(r.said).toContain("no port-forward to the hub's Zot on fixture-hub");
    expect(r.said).toContain("kubectl port-forward exited before it answered");
    expect(r.upgrades).toEqual([]);
    // It stops once the forward has exited, rather than wait out the 30 s a starting forward gets (AFK-7116).
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it("waits for a forward that answers late, and leaves no forward running once it exits", async () => {
    const r = await deliver({ tag: "new", key: KEY, live: "new", forwardLate: 0.5 });
    expect(r.status, r.said).toBe(0);
    expect(r.upgrades).toHaveLength(2);
    expect(r.keyed).toBe(true);
    expect(r.forwards).toHaveLength(1);
    expect(await lingers(r.forwards[0])).toBe(false);
  }, 30_000);

  it("names a lost port-forward to the cell's Zot rather than an image to copy by hand, and installs nothing", async () => {
    const r = await deliver({ tag: "new", key: KEY, live: "new", cellForwardDown: true, bound: 2, agentImage: `afk/agent:1@sha256:${"a".repeat(64)}` });
    expect(r.status, r.said).toBe(2);
    expect(r.said).toContain("no port-forward to the cell's Zot on fixture-cell: kubectl port-forward exited before it answered");
    expect(r.said).not.toContain("Copy it into the cell's Zot by hand");
    expect(r.upgrades).toEqual([]);
  }, 30_000);
});

describe.skipIf(!openssl)("a fence delivery's read of the cell's Zot for the agent's image (AFK-9976)", () => {
  const AGENT = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [], n: "agent" }));
  const agentImage = `afk/agent:1@${sha(AGENT)}`;
  beforeAll(() => {
    if (openssl) manifests.set(`afk/agent:${sha(AGENT)}`, AGENT);
  });
  const EOF_LINE = "error: error upgrading connection: error dialing backend: EOF";

  /** What a run said that it shouldn't have, and what it should have said and didn't. */
  const amiss = (said: string, has: (string | RegExp)[], lacks: (string | RegExp)[] = []) => {
    const holds = (w: string | RegExp) => (typeof w === "string" ? said.includes(w) : w.test(said));
    return [...has.filter((w) => !holds(w)).map((w) => `lacks ${w}`), ...lacks.filter(holds).map((w) => `says ${w}`)];
  };
  const NO_EPISODE = /OVH|Konnectivity|episode/i;
  const BY_HAND = "Copy it into the cell's Zot by hand";

  it("starts a fresh forward after each one kubectl ends with EOF, printing kubectl's line, and installs once one answers", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage, cellForwards: ["eof", "eoflate"] });
    // Three forwards before the install, and one after the rollout. The second eof ends 2 s late, as on a
    // loaded host, past a bound of 2 s from the first (AFK-14500).
    expect({ status: r.status, upgrades: r.upgrades.length, cellForwards: r.cellForwards }, r.said).toEqual({ status: 0, upgrades: 2, cellForwards: 4 });
    expect(r.said.split(EOF_LINE)).toHaveLength(3);
    expect(amiss(r.said, [`${EOF_LINE}: reading again on a fresh port-forward in 0.1 s`, `${EOF_LINE}: reading again on a fresh port-forward in 0.2 s`, `the cell's Zot holds ${agentImage}`])).toEqual([]);
  }, 60_000);

  it("gives up once the bound has passed, saying the cell's Zot couldn't be reached, and installs nothing", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage, cellForwards: Array(40).fill("eof"), bound: 2 });
    expect({ status: r.status, upgrades: r.upgrades.length }, r.said).toEqual({ status: 2, upgrades: 0 });
    expect(r.cellForwards).toBeGreaterThan(2);
    expect(amiss(r.said, ["the cell's Zot on fixture-cell couldn't be reached: it may be restarting, as after an apply that rolls it, or the API server may not reach its node", EOF_LINE], [BY_HAND, NO_EPISODE])).toEqual([]);
  }, 60_000);

  it("fails at once where kubectl refuses the forward as Forbidden, naming kubectl's line", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage, cellForwards: ["forbidden"] });
    expect({ status: r.status, upgrades: r.upgrades.length, cellForwards: r.cellForwards }, r.said).toEqual({ status: 2, upgrades: 0, cellForwards: 1 });
    expect(amiss(r.said, ['Error from server (Forbidden): services "zot" is forbidden'], ["reading again", "couldn't be reached"])).toEqual([]);
  }, 30_000);

  it("reads again on a fresh forward where the read is refused through a forward that had answered", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage, cellForwards: ["once"] });
    // The run's last line first, which says where it ended, as a sighting quotes a failure's first line (AFK-13673).
    expect({ status: r.status, upgrades: r.upgrades.length }, r.said.trim().split("\n").at(-1)).toEqual({ status: 0, upgrades: 2 });
    expect(amiss(r.said, [/the cell's Zot couldn't be read: .*: reading again on a fresh port-forward in 0\.1 s/], [BY_HAND])).toEqual([]);
  }, 60_000);

  it("ends an apply once the cell's Zot answers again on a fresh forward after the rollout", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage, cellForwards: ["ok", "notrunning"] });
    expect({ status: r.status, upgrades: r.upgrades.length, cellForwards: r.cellForwards }, r.said).toEqual({ status: 0, upgrades: 2, cellForwards: 3 });
    expect(amiss(r.said, ["pod is not running. Current status=Pending: reading again on a fresh port-forward in 0.1 s", "the cell's Zot answers again after the install"])).toEqual([]);
    expect(r.said.indexOf("pod is not running")).toBeGreaterThan(r.said.indexOf(`the cell's Zot holds ${agentImage}`));
  }, 60_000);

  it("reads once in diff mode, leaving a retry to afk's backoff, with a line that names no episode", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage, cellForwards: ["eof"], mode: "diff" });
    expect({ status: r.status, cellForwards: r.cellForwards }, r.said).toEqual({ status: 2, cellForwards: 1 });
    expect(amiss(r.said, ["the cell's Zot on fixture-cell couldn't be reached: it may be restarting", EOF_LINE], ["reading again", NO_EPISODE])).toEqual([]);
  }, 30_000);

  it("tells the reader to copy the image by hand only where the cell's Zot answers that it lacks it", async () => {
    const r = await deliver({ tag: "new", live: "new", agentImage: `afk/agent:1@sha256:${"b".repeat(64)}` });
    expect({ status: r.status, cellForwards: r.cellForwards }, r.said).toEqual({ status: 2, cellForwards: 1 });
    expect(r.said).toContain(`afk/agent@sha256:${"b".repeat(64)} is not in the cell's Zot: not installed. ${BY_HAND}`);
  }, 30_000);
});

describe.skipIf(!openssl)("install.sh's wait for a Zot behind a port-forward (AFK-8537)", () => {
  const fns = () => {
    const src = readFileSync(INSTALL, "utf8");
    return ["answered", "forwarded"].map((f) => src.match(new RegExp(`^${f}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, "m"))![0]).join("");
  };
  /** forwarded() against a Zot answering /v2/ with `statuses` in turn, the last again and again, behind a forward that runs `alive` seconds. */
  async function wait(statuses: number[] | null, alive = 30) {
    let asked = 0;
    const gate = createServer({ key: readFileSync(path.join(dir, "zot.key")), cert: readFileSync(path.join(dir, "zot.crt")) }, (_req, res) => {
      res.writeHead(statuses![Math.min(asked++, statuses!.length - 1)]).end();
    });
    await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
    const port = (gate.address() as AddressInfo).port;
    if (!statuses) await new Promise((resolve) => gate.close(resolve));
    // Looks 0.1 s apart (AFK-11633), so 30 of them leave a forward 3 s to answer.
    const child = spawn("bash", ["-c", `${fns()}sleep ${alive} & pf=$!\nforwarded "$pf" ${port} "a Zot"; rc=$?; kill $pf; echo "rc=$rc"`], { cwd: dir, env: { ...process.env, AFK_CELL_FORWARD_POLL: "0.1" } });
    let said = "";
    child.stdout.on("data", (d) => (said += d));
    child.stderr.on("data", (d) => (said += d));
    await new Promise((resolve) => child.on("close", resolve));
    gate.close();
    return { said, asked };
  }

  it("takes the gate's 502 for no answer and returns on Zot's 200", async () => {
    const r = await wait([502, 502, 200]);
    expect(r.said).toContain("rc=0");
    expect(r.asked).toBe(3);
  }, 30_000);

  it("counts a 401 from a Zot behind htpasswd as Zot answering", async () => {
    const r = await wait([401]);
    expect(r.said).toContain("rc=0");
    expect(r.asked).toBe(1);
  }, 30_000);

  it("never counts a refused connection", async () => {
    const r = await wait(null, 1);
    expect(r.said).toContain("no port-forward to a Zot: kubectl port-forward exited before it answered");
    expect(r.said).toContain("rc=1");
  }, 30_000);
});

describe("a fence that drops its verifying webhook, in the change set (AFK-6787)", () => {
  it("says the cell stops checking afk's release signatures, on an item that is a Delivery danger", () => {
    const what = "ValidatingWebhookConfiguration/afk-cell-fixture-verify";
    const item = { adapter: "workload" as const, what, where: "release afk-cell-fence", from: "running", to: null, destructive: true, ...dropDetail(what) };
    expect(item.detail?.[0]).toMatch(/stops checking afk's release signatures/);
    expect(deliveryDangers([item])).toEqual([`${what} in release afk-cell-fence: a ValidatingWebhookConfiguration, which carries the fence`]);
  });

  it("leaves any other removal as it was", () => {
    expect(dropDetail("ValidatingWebhookConfiguration/something-else")).toEqual({});
    expect(dropDetail("MutatingWebhookConfiguration/afk-cell-fixture-place")).toEqual({});
  });
});

describe("a cell whose hub has no release.json, as a full copy's (AFK-3161)", () => {
  it("gives no key and calls no node, which the copy's install image lacks", () => {
    const fn = readFileSync(INSTALL, "utf8").match(/^release_key\(\) \{\n[\s\S]*?^\}\n/m)![0];
    const dir = mkdtempSync(path.join(tmpdir(), "no-release-"));
    mkdirSync(path.join(dir, "cells/copy"), { recursive: true });
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin/node"), "#!/bin/sh\necho called >&2\nexit 9\n");
    chmodSync(path.join(dir, "bin/node"), 0o755);
    const out = execFileSync("bash", ["-c", `KEY=()\n${fn}release_key; echo "key=\${KEY[*]}"`], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.join(dir, "bin")}:/usr/bin:/bin`, CELL: path.join(dir, "cells/copy"), WORK: dir, DIR: dir },
    });
    expect(out.trim()).toBe("key=");
    rmSync(dir, { recursive: true });
  });
});
