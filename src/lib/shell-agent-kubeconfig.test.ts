import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureHomeKubeconfig } from "./shell-agent-core";

/**
 * The kubeconfigs in a shell pod's home (AFK-4805): KUBECONFIG names the
 * person's own and a copy of the installation's contexts, and kubectl locks
 * every file in it before writing, so both must be in home, writable, before
 * a shell starts.
 */

const ROOT = path.resolve(__dirname, "../..");
const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "afk-shell-kube-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the shell agent's home kubeconfig", () => {
  it("writes an empty one, mode 600, where none is there", () => {
    const home = scratch();
    const file = ensureHomeKubeconfig(home);
    expect(file).toBe(path.join(home, ".kube", "config"));
    expect(readFileSync(file, "utf8")).toBe("apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves one already there alone", () => {
    const home = scratch();
    mkdirSync(path.join(home, ".kube"));
    writeFileSync(path.join(home, ".kube", "config"), "mine\n", { mode: 0o644 });
    ensureHomeKubeconfig(home);
    expect(readFileSync(path.join(home, ".kube", "config"), "utf8")).toBe("mine\n");
    expect(statSync(path.join(home, ".kube", "config")).mode & 0o777).toBe(0o644);
  });

  it("copies the installation's contexts beside it, mode 600, where the pod mounts them", () => {
    const home = scratch();
    const mount = path.join(scratch(), "kubeconfig");
    writeFileSync(mount, "kind: Config\ncontexts: [{name: alpha}]\n", { mode: 0o444 });
    ensureHomeKubeconfig(home, mount);
    const copy = path.join(home, ".kube", "afk-installation");
    expect(readFileSync(copy, "utf8")).toBe("kind: Config\ncontexts: [{name: alpha}]\n");
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    // A copy the person has since changed stays theirs.
    writeFileSync(copy, "changed\n");
    ensureHomeKubeconfig(home, mount);
    expect(readFileSync(copy, "utf8")).toBe("changed\n");
  });

  it("makes no copy where the pod mounts none", () => {
    const home = scratch();
    ensureHomeKubeconfig(home, path.join(home, "absent"));
    expect(existsSync(path.join(home, ".kube", "afk-installation"))).toBe(false);
  });

  it("is there by the time `serve` takes a connection", async () => {
    const home = scratch();
    const sock = path.join(home, "run", "agent.sock");
    const agent = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(ROOT, "shell-agent/agent.mts"), "serve"], {
      env: { ...process.env, HOME: home, AFK_SHELL_SOCK: sock },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    agent.stderr.on("data", (d) => (err += d));
    try {
      const deadline = Date.now() + 15_000;
      while (!existsSync(sock) && Date.now() < deadline && agent.exitCode === null) await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(sock), err).toBe(true);
      const file = path.join(home, ".kube", "config");
      expect(readFileSync(file, "utf8")).toBe("apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      agent.kill("SIGKILL");
    }
  });
});
