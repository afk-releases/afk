import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// setup-mac.sh puts afk's idb-companion where the Mac service's agent looks for
// it (AFK-646), so the two must pin the same release and checksum: a Mac set up
// with one and run with the other would fetch it again on its first lease, or
// worse, unpack the wrong one where the right one is expected.
const script = readFileSync(path.join(__dirname, "setup-mac.sh"), "utf8");
const agent = readFileSync(path.join(__dirname, "../mac-agent/agent.mts"), "utf8");

function pinned(source: string, pattern: RegExp): string {
  const m = source.match(pattern);
  if (!m) throw new Error(`no match for ${pattern}`);
  return m[1];
}

describe("setup-mac.sh", () => {
  it("pins the idb-companion release the Mac agent runs", () => {
    expect(pinned(script, /^IDB_COMPANION_VERSION="([^"]+)"/m)).toBe(
      pinned(agent, /IDB_COMPANION_VERSION = "([^"]+)"/),
    );
  });

  it("pins the same idb-companion in setup-mac-host.sh, which a lease user runs (AFK-1005)", () => {
    const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
    for (const name of ["IDB_COMPANION_VERSION", "IDB_COMPANION_SHA256"]) {
      expect(pinned(host, new RegExp(`^${name}="([^"]+)"`, "m"))).toBe(pinned(agent, new RegExp(`${name} = "([^"]+)"`)));
    }
  });

  it("pins the ffmpeg and sharp the Mac agent composes a recording with in its job, at the same sha256 (AFK-3651)", () => {
    const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
    for (const name of ["FFMPEG_VERSION", "FFMPEG_SHA256", "FFPROBE_SHA256", "SHARP_VERSION"]) {
      expect(pinned(host, new RegExp(`^${name}="([^"]+)"`, "m"))).toBe(pinned(agent, new RegExp(`${name} = "([^"]+)"`)));
    }
    expect(pinned(host, /^FFMPEG_URL="https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/arm64\/(\d+)_/m)).toBe(pinned(agent, /FFMPEG_URL = `https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/arm64\/(\d+)_/));
    // ffprobe comes from the same build as ffmpeg, in both (AFK-3514).
    expect(pinned(host, /^FFPROBE_URL="https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/arm64\/(\d+)_/m)).toBe(pinned(host, /^FFMPEG_URL="https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/arm64\/(\d+)_/m));
    expect(pinned(agent, /FFPROBE_URL = `https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/arm64\/(\d+)_/)).toBe(pinned(agent, /FFMPEG_URL = `https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/arm64\/(\d+)_/));
  });

  it("gives the host's agent a security session, without which codesign finds no job's identity (AFK-1682)", () => {
    const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
    const plist = host.slice(host.indexOf("render_agent_plist() {"), host.indexOf("PLIST\n}", host.indexOf("render_agent_plist() {")));
    expect(plist).toMatch(/<key>SessionCreate<\/key><true\/>/);
  });

  it("checks it against the same sha256", () => {
    expect(pinned(script, /^IDB_COMPANION_SHA256="([^"]+)"/m)).toBe(
      pinned(agent, /IDB_COMPANION_SHA256 = "([^"]+)"/),
    );
  });

  it("pins the Appium, XCUITest driver and WebDriverAgent the Mac agent runs, at the same sha256 (AFK-695)", () => {
    for (const name of ["APPIUM_VERSION", "APPIUM_XCUITEST_VERSION", "WDA_VERSION", "WDA_SHA256"]) {
      expect(pinned(script, new RegExp(`^${name}="([^"]+)"`, "m"))).toBe(pinned(agent, new RegExp(`${name} = "([^"]+)"`)));
    }
  });

  it("pins the pymobiledevice3 the Mac agent takes a till's screenshot with (AFK-645)", () => {
    expect(pinned(script, /^PYMOBILEDEVICE3_VERSION="([^"]+)"/m)).toBe(pinned(agent, /PYMOBILEDEVICE3_VERSION = "([^"]+)"/));
  });

  // The M5 keeps only its tills and printers once Dev Squad's rented Mac takes
  // builds and simulators (AFK-2919), so its LaunchAgent names its roles.
  describe("--roles", () => {
    const render = script.slice(script.indexOf("render_agent_plist() {"), script.indexOf("PLIST\n}", script.indexOf("render_agent_plist() {")) + "PLIST\n}".length);
    const plist = (roles: string) =>
      execFileSync("bash", ["-c", `${render}\nrender_agent_plist /usr/bin/node`], {
        env: { ...process.env, AGENT_LABEL: "a", AGENT_ENTRY: "e", JOIN_URL: "https://machines.example", AGENT_KEYCHAIN_SERVICE: "k", AFK_HOME: "/h", ROLES: roles },
        encoding: "utf8",
      });

    it("writes the roles it is given into the agent's LaunchAgent as AFK_MAC_ROLES", () => {
      expect(plist("device,peripheral")).toContain("<key>AFK_MAC_ROLES</key><string>device,peripheral</string>");
    });

    it("writes none where none is named, so the agent holds every role", () => {
      expect(plist("")).not.toContain("AFK_MAC_ROLES");
    });

    it("takes the roles the agent and setup-mac-host.sh know, and refuses any other", () => {
      const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
      const arm = (source: string) => pinned(source, /--roles\) \[\[ \$# -ge 2 && "\$2" =~ (\S+) \]\]/);
      expect(arm(script)).toBe(arm(host));
      expect(pinned(agent, /export const ROLES = \[([^\]]+)\]/).replace(/[" ]/g, "").split(",")).toEqual(["vm", "simulator", "device", "peripheral"]);
      const run = (roles: string) => {
        try {
          execFileSync("bash", [path.join(__dirname, "setup-mac.sh"), "--roles", roles], { encoding: "utf8", stdio: "pipe" });
          return "";
        } catch (e) {
          return String((e as { stderr?: string }).stderr);
        }
      };
      expect(run("device,printer")).toContain("--roles takes a comma-separated list");
      expect(run("device,peripheral")).not.toContain("--roles takes");
    });
  });

  it("parses", () => {
    execFileSync("bash", ["-n", path.join(__dirname, "setup-mac.sh")]);
    execFileSync("bash", ["-n", path.join(__dirname, "setup-mac-host.sh")]);
  });
});

// Without --tart the host setup takes Homebrew's Tart, else the one its hint
// installs into /Applications (AFK-4870); a --tart it is given wins either way.
describe("setup-mac-host.sh finding Tart", () => {
  const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
  const block = host.slice(host.indexOf("# Without --tart, Homebrew's Tart"), host.indexOf('\n[[ -z "$DOOR_URL"'));

  function picked(given: string, present: ("brew" | "app")[]): string {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-host-tart-"));
    try {
      const places = { brew: path.join(dir, "brew", "tart"), app: path.join(dir, "tart.app", "Contents", "MacOS", "tart") };
      for (const p of present) {
        execFileSync("mkdir", ["-p", path.dirname(places[p])]);
        writeFileSync(places[p], "#!/bin/sh\n", { mode: 0o755 });
      }
      expect(block).toContain("TART_PLACES=(/opt/homebrew/bin/tart /Applications/tart.app/Contents/MacOS/tart)");
      const run = block.replace(/TART_PLACES=\([^)]*\)/, `TART_PLACES=("${places.brew}" "${places.app}")`);
      const out = execFileSync("bash", ["-c", `set -euo pipefail; TART_BIN="$1"; ${run}\necho "$TART_BIN|$TART_GIVEN"`, "-", given], { encoding: "utf8" }).trim();
      return out.replaceAll(dir, "<dir>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("takes Homebrew's Tart where there is one", () => {
    expect(picked("", ["brew", "app"])).toBe("<dir>/brew/tart|");
  });

  it("takes /Applications/tart.app's where Homebrew has none", () => {
    expect(picked("", ["app"])).toBe("<dir>/tart.app/Contents/MacOS/tart|");
  });

  it("names Homebrew's place where neither has one, as before", () => {
    expect(picked("", [])).toBe("<dir>/brew/tart|");
  });

  it("keeps a --tart it is given", () => {
    expect(picked("/usr/local/bin/tart", ["brew", "app"])).toBe("/usr/local/bin/tart|/usr/local/bin/tart");
  });
});

// codesign, run as a user that never logs in, finds an identity's issuer in the
// System keychain alone (AFK-11379), so the host setup puts Apple's there. The
// section runs as written, with a stand-in `security` whose keychain is a file
// of sha256 lines, as `find-certificate -Z` prints them.
describe("setup-mac-host.sh putting Apple's intermediates in the System keychain", () => {
  const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
  const helpers = host.slice(host.indexOf("\nLEFT=0\n"), host.indexOf("\n# ── node, root's"));
  const certs = host.slice(host.indexOf("WWDR_CERTS=("), host.indexOf('LEASE_RUN_ENTRY="'));
  const section = host.slice(host.indexOf("# ── Apple's intermediates, for codesign"), host.indexOf("# ── sudoers"));
  const repo = path.join(__dirname, "..");

  function setup(held: string[], { check = 0, here = repo, refuses = false } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-host-wwdr-"));
    try {
      const keychain = path.join(dir, "keychain");
      writeFileSync(keychain, held.map((h) => `SHA-256 hash: ${h}\n`).join(""));
      const add = refuses ? "exit 1" : `openssl x509 -in "$4" -outform DER | shasum -a 256 | cut -d' ' -f1 | tr 'a-f' 'A-F' | sed 's/^/SHA-256 hash: /' >>"${keychain}"`;
      writeFileSync(path.join(dir, "security"), `#!/bin/bash\ncase "$1" in find-certificate) cat "${keychain}" ;; add-certificates) ${add} ;; esac\n`, { mode: 0o755 });
      const out = execFileSync("bash", ["-c", `set -euo pipefail; HERE="$1"; CHECK=${check}\n${helpers}\n${certs}\n${section}\necho "left $LEFT"`, "-", here], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      });
      return { lines: out.trim().split("\n"), held: [...readFileSync(keychain, "utf8").matchAll(/hash: (\w+)/g)].map((m) => m[1]) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const pins = [...certs.matchAll(/"(G\d) ([0-9A-F]{64})"/g)].map((m) => ({ gen: m[1], sha: m[2] }));

  it("adds each one the keychain lacks, from the repo's own copy, and lists nothing to do after", () => {
    expect(pins.map((p) => p.gen)).toEqual(["G2", "G3", "G4", "G5", "G6"]);
    const g3 = pins[1].sha;
    const ran = setup([g3]);
    expect(ran.held.sort()).toEqual(pins.map((p) => p.sha).sort());
    expect(ran.lines).toContain("✓ Apple's WWDR intermediate G3 in the System keychain");
    expect(ran.lines.at(-1)).toBe("left 0");
    // What the upkeep's --check reads: no "· would" line once they are in.
    expect(setup(ran.held, { check: 1 }).lines.filter((l) => l.startsWith("· would"))).toEqual([]);
  });

  it("changes nothing under --check, and says what it would add", () => {
    const ran = setup([], { check: 1 });
    expect(ran.held).toEqual([]);
    expect(ran.lines.filter((l) => l.startsWith("· would add"))).toHaveLength(5);
  });

  it("adds none that fails its checksum, and leaves the setup unfinished", () => {
    const here = mkdtempSync(path.join(tmpdir(), "afk-host-wwdr-here-"));
    try {
      execFileSync("mkdir", ["-p", path.join(here, "mac-agent", "apple-wwdr")]);
      const g3 = readFileSync(path.join(repo, "mac-agent", "apple-wwdr", "G3.cer"));
      for (const { gen } of pins) writeFileSync(path.join(here, "mac-agent", "apple-wwdr", `${gen}.cer`), g3);
      const ran = setup([], { here });
      expect(ran.held).toEqual([pins[1].sha]);
      expect(ran.lines.at(-1)).toBe("left 1");
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });

  it("leaves the setup unfinished where the keychain takes none", () => {
    expect(setup([], { refuses: true }).lines.at(-1)).toBe("left 1");
  });
});

// A root-helper host joins a hub as setup-mac.sh's Mac does (AFK-2201): the
// code and a certificate request go to the door, and the key and the
// certificate it buys are kept in one mode-600 file where the agent looks.
// The script's own functions run, with a stand-in curl that records what it
// was sent and answers as the door does.
describe.skipIf(!existsSync("/usr/bin/openssl") || !existsSync("/usr/bin/python3"))("setup-mac-host.sh joining a hub", () => {
  const host = readFileSync(path.join(__dirname, "setup-mac-host.sh"), "utf8");
  const functions = host.slice(host.indexOf("# curl to the coordinator: through a hub's door"), host.indexOf("\nif [[ -n \"$JOIN_URL\" ]]; then"));

  function trade(door: string): { dir: string; sent: string; argv: string; answer: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-host-door-"));
    writeFileSync(path.join(dir, "fns.sh"), functions);
    writeFileSync(
      path.join(dir, "answer.json"),
      JSON.stringify({ macId: "m-7", token: "tok", certificate: "-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----\n" }),
    );
    writeFileSync(path.join(dir, "curl"), `#!/bin/sh\necho "$*" >> "${dir}/argv"\ncat > "${dir}/sent"\ncat "${dir}/answer.json"\n`, { mode: 0o755 });
    const answer = execFileSync("bash", ["-c", `set -euo pipefail; source "$1/fns.sh"; trade_code`, "-", dir], {
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        JOIN_URL: "https://machines.example.test",
        DOOR_URL: door,
        JOIN_CODE: "m-7.sig",
        DOOR_DIR: path.join(dir, "door"),
        DOOR_PEM: path.join(dir, "door", "identity.pem"),
      },
      encoding: "utf8",
    });
    return { dir, sent: readFileSync(path.join(dir, "sent"), "utf8"), argv: readFileSync(path.join(dir, "argv"), "utf8"), answer };
  }

  it("sends the code with a request for afk-mac:<id> to the door, and keeps key and certificate together, mode 600", () => {
    const { dir, sent, argv, answer } = trade("https://join.example.test");
    try {
      expect(argv).toContain("https://join.example.test/api/macs/agent/join");
      const body = JSON.parse(sent) as { code: string; csr: string };
      expect(body.code).toBe("m-7.sig");
      writeFileSync(path.join(dir, "req.csr"), body.csr);
      expect(execFileSync("/usr/bin/openssl", ["req", "-noout", "-subject", "-in", path.join(dir, "req.csr")], { encoding: "utf8" })).toMatch(/CN *= *afk-mac:m-7/);
      const pem = readFileSync(path.join(dir, "door", "identity.pem"), "utf8");
      expect(pem).toMatch(/-----BEGIN PRIVATE KEY-----[\s\S]*-----BEGIN CERTIFICATE-----/);
      expect(statSync(path.join(dir, "door", "identity.pem")).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(dir, "door")).mode & 0o777).toBe(0o700);
      expect(JSON.parse(answer).token).toBe("tok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("joins a Mac board with the code alone, as it always did", () => {
    const { dir, sent, argv } = trade("");
    try {
      expect(argv).toContain("https://machines.example.test/api/macs/agent/join");
      expect(JSON.parse(sent)).toEqual({ code: "m-7.sig" });
      expect(existsSync(path.join(dir, "door"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("presents the certificate wherever it holds one, and goes to the agent source with it", () => {
    expect(functions).toMatch(/curl --cert "\$DOOR_PEM" --key "\$DOOR_PEM"/);
    expect(host).toMatch(/coordinator_curl -fsS -H @- "\$JOIN_URL\/api\/macs\/agent-source"/);
    expect(host).toMatch(/chown -R "\$AGENT_USER:\$AGENT_USER" "\$DOOR_DIR"/);
  });
});
