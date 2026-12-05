import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * A golden image's layer through the helper's fence (AFK-3446). The helper
 * runs its own code here, with pf stood in for by a script that keeps what
 * each load carried; the VM runner's `layer` mode runs as it does on a host;
 * and the script's own layering runs with Tart, sudo and launchctl stood in
 * for, against the helper answering on a socket, as the agent finds it.
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-layer-")));
/**
 * A check pod may run the suite as root, where the layer's proxy refuses to
 * start. On a host the script runs it as afk-console by sudo, so here sudo
 * and the spawn drop to nobody, and what they reach is opened to it.
 */
const asRoot = process.getuid?.() === 0;
const NOBODY = 65534;
if (asRoot) chmodSync(root, 0o755);
const helperSocket = path.join(root, "helper.sock");
process.env.AFK_MAC_HELPER_SOCKET = helperSocket;
const helper = await import("./helper.mts");
const runner = await import("./vm-runner.mts");

/** pf as the suite plays it: every call a line, and each load's rules kept, the newest in `last.rules`. */
const pf = path.join(root, "pf");
mkdirSync(pf);
writeFileSync(
  path.join(pf, "pfctl"),
  `#!/bin/sh
echo "$*" >> "${pf}/calls.log"
case "$*" in *"-f -"*) cat > "${pf}/last.rules"; { cat "${pf}/last.rules"; echo ---; } >> "${pf}/loads.log" ;; esac
`,
  { mode: 0o755 },
);
helper.pfTools.pfctl = path.join(pf, "pfctl");
const lastRules = () => readFileSync(path.join(pf, "last.rules"), "utf8").trim().split("\n");

const DHCP = "pass in quick on bridge100 proto udp from any port 68 to any port 67 keep state";
const BLOCK = "block drop in quick on bridge100 all";
const job = (ip: string, ports: number[]) => `pass in quick on bridge100 proto tcp from ${ip} to (bridge100) port { ${ports.join(" ")} } keep state`;
const layerRule = (ip: string) => `pass in quick on bridge100 proto tcp from ${ip} to (bridge100) port 3129 keep state`;

describe("the helper's layer (AFK-3446)", () => {
  it("passes the layering VM to the layer's port alone, and drops the rest of what it sends, DNS included", () => {
    expect(helper.vmAnchorRules([], "192.168.64.9").trim().split("\n")).toEqual([DHCP, layerRule("192.168.64.9"), BLOCK]);
    // Beside a job, each VM passes to its own ports alone, and nothing passes one VM to another or to any other service.
    expect(helper.vmAnchorRules([{ ip: "192.168.64.7", ports: [3128] }], "192.168.64.9").trim().split("\n")).toEqual([DHCP, job("192.168.64.7", [3128]), layerRule("192.168.64.9"), BLOCK]);
  });

  it("passes only DHCP with no layer and no job, as before it", async () => {
    expect(helper.vmAnchorRules([]).trim().split("\n")).toEqual([DHCP, BLOCK]);
    await helper.answer({ verb: "vmfence", jobs: [] });
    await helper.answer({ verb: "vmlayer" });
    expect(lastRules()).toEqual([DHCP, BLOCK]);
  });

  it("is held beside the agent's fence: a vmfence keeps an open layer, and closing the layer keeps the jobs", async () => {
    await helper.answer({ verb: "vmlayer", ip: "192.168.64.9" });
    await helper.answer({ verb: "vmfence", jobs: [{ ip: "192.168.64.7", ports: [3128, 50001] }] });
    expect(lastRules()).toEqual([DHCP, job("192.168.64.7", [3128, 50001]), layerRule("192.168.64.9"), BLOCK]);
    await helper.answer({ verb: "vmlayer" });
    expect(lastRules()).toEqual([DHCP, job("192.168.64.7", [3128, 50001]), BLOCK]);
    // The other order: jobs first, then a layer, then the jobs end.
    await helper.answer({ verb: "vmlayer", ip: "192.168.64.9" });
    expect(lastRules()).toEqual([DHCP, job("192.168.64.7", [3128, 50001]), layerRule("192.168.64.9"), BLOCK]);
    await helper.answer({ verb: "vmfence", jobs: [] });
    expect(lastRules()).toEqual([DHCP, layerRule("192.168.64.9"), BLOCK]);
    await helper.answer({ verb: "vmlayer" });
    expect(lastRules()).toEqual([DHCP, BLOCK]);
  });

  it("takes only a NAT's address, at a port it fixes", async () => {
    for (const ip of ["203.0.113.9", "127.0.0.1", "192.168.64.9/24", 3129]) {
      await expect(helper.answer({ verb: "vmlayer", ip } as never)).rejects.toThrow(/NAT's|IPv4 address/);
    }
    expect(helper.HELPER_VERBS).toContain("vmlayer");
  });

  it("closes itself an hour after it opens, so a script killed hard fails closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await helper.answer({ verb: "vmlayer", ip: "192.168.64.9" });
      expect(lastRules()).toContain(layerRule("192.168.64.9"));
      vi.advanceTimersByTime(helper.VM_LAYER_TTL_MS - 1000);
      expect(lastRules()).toContain(layerRule("192.168.64.9"));
      vi.advanceTimersByTime(1000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(lastRules()).toEqual([DHCP, BLOCK]));
  });

  it("opens the port the runner's layer listens on, which neither can import from the other", () => {
    expect(helper.VM_LAYER_PORT).toBe(3129);
    expect(runner.VM_LAYER_PORT).toBe(helper.VM_LAYER_PORT);
    expect(runner.VM_LAYER_TTL_MS).toBe(helper.VM_LAYER_TTL_MS);
    // Never the jobs' proxy port, which the environment may move.
    expect(runner.VM_LAYER_PORT).not.toBe(runner.VM_PROXY_PORT);
  });
});

describe("the runner's layer mode (AFK-3446)", () => {
  it("reaches Homebrew's hosts by name, and refuses any other, for its one VM", async () => {
    const looked: string[] = [];
    const resolve = runner.vmNet.resolve;
    runner.vmNet.resolve = async (name: string) => {
      looked.push(name);
      return { address: "127.0.0.1" };
    };
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
    const stop = await runner.layer("127.0.0.1", "127.0.0.1");
    try {
      const connect = (target: string) =>
        new Promise<number>((done) => {
          const req = httpRequest({ host: "127.0.0.1", port: runner.VM_LAYER_PORT, method: "CONNECT", path: target });
          req.on("connect", (res, sock) => {
            sock.destroy();
            done(res.statusCode ?? 0);
          });
          req.on("response", (res) => done(res.statusCode ?? 0));
          req.on("error", () => done(-1));
          req.end();
        });
      // An admitted name is looked up and connected to, here loopback's 443, which answers nothing: a 502, never a 403.
      expect(await connect("ghcr.io:443")).toBe(502);
      // A listed host on a port the list doesn't give it is refused.
      expect(await connect("formulae.brew.sh:1")).toBe(403);
      expect(await connect("example.com:443")).toBe(403);
      expect(await connect("registry.npmjs.org:443")).toBe(403);
      expect(looked).toEqual(["ghcr.io"]);
      expect(lines.join("\n")).toMatch(/egress: refused example\.com:443, not on the list/);
    } finally {
      stop();
      spy.mockRestore();
      runner.vmNet.resolve = resolve;
    }
    await expect(runner.layer("203.0.113.9", "127.0.0.1")).rejects.toThrow(/NAT handed out/);
  });

  it("touches no VM, no Tart and not the runner's socket, run as the script runs it", async () => {
    const vmRoot = mkdtempSync(path.join(root, "vm-root-"));
    chmodSync(vmRoot, 0o755);
    const sock = path.join(vmRoot, "runner.sock");
    writeFileSync(sock, "");
    const tart = path.join(vmRoot, "tart");
    writeFileSync(tart, `#!/bin/sh\necho "$*" >> "${vmRoot}/tart.log"\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [path.join(__dirname, "vm-runner.mts"), "layer", "127.0.0.1", "127.0.0.1"], {
      env: { PATH: process.env.PATH, AFK_TART: tart, AFK_VM_ROOT: vmRoot, AFK_VM_RUNNER_USER: "nobody-here" },
      stdio: ["ignore", "pipe", "pipe"],
      ...(asRoot ? { uid: NOBODY, gid: NOBODY } : {}),
    });
    let said = "";
    child.stdout.on("data", (d: Buffer) => void (said += d.toString()));
    child.stderr.on("data", (d: Buffer) => void (said += d.toString()));
    const ended = new Promise((r) => child.on("close", r));
    try {
      await vi.waitFor(() => expect(said).toMatch(/layer: 127\.0\.0\.1 out through 127\.0\.0\.1:3129/), { timeout: 20_000 });
    } finally {
      child.kill("SIGTERM");
      await ended;
    }
    expect(existsSync(path.join(vmRoot, "tart.log"))).toBe(false);
    expect(existsSync(sock)).toBe(true);
  }, 30_000);
});

/**
 * An answer from upstream that breaks off after its headers (AFK-10629): its
 * socket closed cleanly after 4 bytes of 8, or reset mid-way through a chunked
 * body. The VM's answer breaks too, so a short download never reads as whole
 * and never hangs. Here, beside the layer's own test, since both bind
 * `VM_LAYER_PORT`; the layer's proxy is the one the jobs' VMs reach.
 */
describe("the runner's proxy, where upstream breaks off (AFK-10629)", () => {
  async function through(how: "closes" | "resets" | "whole"): Promise<{ status: number; body: string; ended: "whole" | "broken" | "open" }> {
    const upstream = createHttpServer((req, res) => {
      req.resume();
      res.writeHead(200, how === "resets" ? { "content-type": "application/octet-stream" } : { "content-type": "application/octet-stream", "content-length": "8" });
      res.write("half", () => setTimeout(() => (how === "closes" ? res.socket?.end() : how === "resets" ? res.socket?.resetAndDestroy() : res.end("full")), 20));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const port = (upstream.address() as AddressInfo).port;
    const listed = `downloads.example.org:${port}`;
    const resolve = runner.vmNet.resolve;
    runner.vmNet.resolve = async () => ({ address: "127.0.0.1" });
    runner.VM_LAYER_EGRESS.allow.push(listed);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stop = await runner.layer("127.0.0.1", "127.0.0.1");
    try {
      return await new Promise((done) => {
        let body = "";
        let status = 0;
        const req = httpRequest({ host: "127.0.0.1", port: runner.VM_LAYER_PORT, path: `http://${listed}/file`, agent: false }, (res) => {
          status = res.statusCode ?? 0;
          res.setEncoding("utf8");
          res.on("data", (c: string) => (body += c));
          res.on("end", () => done({ status, body, ended: "whole" }));
          res.on("error", () => done({ status, body, ended: "broken" }));
        });
        req.on("error", () => done({ status, body, ended: "broken" }));
        req.end();
        // Left open, the VM's fetch would wait on its own idle bound.
        setTimeout(() => {
          done({ status, body, ended: "open" });
          req.destroy();
        }, 3_000);
      });
    } finally {
      stop();
      spy.mockRestore();
      runner.VM_LAYER_EGRESS.allow.splice(runner.VM_LAYER_EGRESS.allow.indexOf(listed), 1);
      runner.vmNet.resolve = resolve;
      upstream.closeAllConnections();
      upstream.close();
    }
  }

  it("breaks the VM's answer when upstream closes cleanly mid-body", async () => {
    expect(await through("closes")).toEqual({ status: 200, body: "half", ended: "broken" });
  });

  it("breaks the VM's answer when upstream resets after its headers, never ending a short chunked body cleanly", async () => {
    expect(await through("resets")).toEqual({ status: 200, body: "half", ended: "broken" });
  });

  it("passes a whole answer on whole", async () => {
    expect(await through("whole")).toEqual({ status: 200, body: "halffull", ended: "whole" });
  });
});

describe("setup-mac-host.sh's layer, with the helper already answering (AFK-3446)", () => {
  const script = readFileSync(path.join(__dirname, "../scripts/setup-mac-host.sh"), "utf8");
  const between = (from: string, to: string) => script.slice(script.indexOf(from), script.indexOf(to));
  const fns = [
    ...script.split("\n").filter((l) => /^(ok|doing|waiting|would)\(\) /.test(l)),
    ...script.split("\n").filter((l) => /^ {2}(as_console|in_console_session)\(\) /.test(l)).map((l) => l.trim()),
    between("# ── The golden image's layer, through the helper's fence", "# ── end of the golden image's layer"),
  ].join("\n");

  let server: Server | undefined;
  afterAll(() => server?.close());

  it("makes the image through the layer's proxy, keeps the agent's fence, and never boots out the helper or flushes the anchor", async () => {
    if (!server) {
      server = createServer(helper.serve);
      await new Promise<void>((r) => server!.listen(helperSocket, r));
    }
    // The agent's fence, as it stands on a host in service: one job's VM and its proxy.
    await helper.answer({ verb: "vmlayer" });
    await helper.answer({ verb: "vmfence", jobs: [{ ip: "192.168.64.7", ports: [3128] }] });
    writeFileSync(path.join(pf, "calls.log"), "");

    const bin = mkdtempSync(path.join(root, "bin-"));
    const state = mkdtempSync(path.join(root, "tart-state-"));
    chmodSync(bin, 0o755);
    chmodSync(state, 0o777);
    const tool = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    // sudo -n -u <user> -H <command…>, as this user; launchctl asuser <uid> <command…>, here, and every call kept.
    tool("sudo", `while [[ "$1" == -* ]]; do [[ "$1" == -u ]] && shift; shift; done; [[ $(id -u) == 0 ]] && exec setpriv --reuid=${NOBODY} --regid=${NOBODY} --clear-groups "$@"; exec "$@"`);
    tool("launchctl", `echo "$*" >> "${state}/launchctl.log"; if [[ "$1" == asuser ]]; then shift 2; exec "$@"; fi`);
    // Root's node, standing in for the bridge with loopback: the layer's proxy listens there.
    tool("node", `if [[ "$2" == layer ]]; then exec "${process.execPath}" "$@" 127.0.0.1; fi; exec "${process.execPath}" "$@"`);
    // Tart: a VM is a file, and the layer's brew checks that its proxy is in its environment and listening.
    tool(
      "tart",
      `echo "$*" >> "${state}/tart.log"
case "$1" in
  list) echo '[]' ;;
  clone) touch "${state}/$3" ;;
  run) while [[ ! -e "${state}/stopped" ]]; do sleep 0.1; done ;;
  ip) echo 192.168.64.9 ;;
  stop) touch "${state}/stopped" ;;
  rename) mv "${state}/$2" "${state}/$3" ;;
  delete) rm -f "${state}/$2" ;;
  exec)
    case "$3" in
      /usr/bin/true) ;;
      /usr/bin/sudo) touch "${state}/stopped" ;;
      /bin/bash)
        printf '%s' "$5" > "${state}/brew-cmd"
        cp "${pf}/last.rules" "${state}/rules-during-brew"
        proxy=$(sed -n 's|.*HTTPS_PROXY=http://\\([0-9.]*:[0-9]*\\) .*|\\1|p' "${state}/brew-cmd")
        exec 3<>"/dev/tcp/\${proxy%:*}/\${proxy#*:}" && echo "$proxy" > "${state}/proxy-reached" ;;
    esac ;;
esac`,
    );

    const run = promisify(execFile);
    const { stdout, stderr } = await run("bash", ["-c", `set -euo pipefail\n${fns}\nconsole_logged_in() { true; }\ngolden_image\necho "left $LEFT"`], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        CHECK: "0",
        LEFT: "0",
        VM_IMAGE: "ghcr.io/cirruslabs/macos-tahoe-xcode:26.5",
        VM_TOOLS: "xcodegen",
        TART_BIN: path.join(bin, "tart"),
        console_uid: "501",
        CONSOLE_USER: "afk-console",
        CONSOLE_HOME: root,
        real_node: path.join(bin, "node"),
        HELPER_SOCKET: helperSocket,
        VM_RUNNER_ENTRY: path.join(__dirname, "vm-runner.mts"),
        TMPDIR: root,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(stdout).toContain("✓ the golden image afk-xcode-26.5");
    expect(stdout).toContain("left 0");
    expect(existsSync(path.join(state, "afk-xcode-26.5"))).toBe(true);
    // While brew ran, the anchor passed the layering VM to the layer's port alone, beside the agent's job, and dropped the rest.
    expect(readFileSync(path.join(state, "rules-during-brew"), "utf8").trim().split("\n")).toEqual([DHCP, job("192.168.64.7", [3128]), layerRule("192.168.64.9"), BLOCK]);
    expect(readFileSync(path.join(state, "proxy-reached"), "utf8").trim()).toBe("127.0.0.1:3129");
    // The proxy in brew's environment alone: nothing sets the guest's system proxy, and the VM booted without the clipboard.
    expect(readFileSync(path.join(state, "brew-cmd"), "utf8")).toMatch(/^export HTTPS_PROXY=http:\/\/127\.0\.0\.1:3129 HTTP_PROXY=.* https_proxy=.* http_proxy=.* && .*brew install/);
    expect(readFileSync(path.join(state, "brew-cmd"), "utf8")).not.toContain("networksetup");
    expect(readFileSync(path.join(state, "tart.log"), "utf8")).toMatch(/^run --no-graphics --no-clipboard afk-xcode-26\.5-layering$/m);
    // Closed straight after brew, before the guest shut down; the agent's job kept.
    expect(lastRules()).toEqual([DHCP, job("192.168.64.7", [3128]), BLOCK]);
    // Never the helper booted out, nor the anchor flushed.
    expect(readFileSync(path.join(state, "launchctl.log"), "utf8")).not.toMatch(/bootout|unload/);
    expect(readFileSync(path.join(pf, "calls.log"), "utf8")).not.toMatch(/-F|-d/);
    expect(stderr).toMatch(/layer proxy: .*layer: 192\.168\.64\.9 out through 127\.0\.0\.1:3129/);
    // The layer's proxy is gone with the layer: its port is free again.
    await new Promise<void>((done, fail) => {
      const probe = createServer().once("error", fail).listen(runner.VM_LAYER_PORT, "127.0.0.1", () => probe.close(() => done()));
    });
  }, 90_000);
});
