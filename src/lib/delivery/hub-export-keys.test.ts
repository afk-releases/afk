import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// deploy/hub/export.sh --new-keys (AFK-2636), with kubectl and OpenBao's half
// (deploy/hub/openbao/move.py) stood in: the archive key it makes with this
// machine's openssl, written once to a mode-600 file and never printed.

const EXPORT = path.join(__dirname, "../../../deploy/hub/export.sh");
const SIGNING_PUBLIC = "MCowBQYDK2VwAyEAstoodinstoodinstoodinstoodinstoodin=";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function install() {
  const root = mkdtempSync(path.join(tmpdir(), "export-keys-"));
  dirs.push(root);
  const hub = path.join(root, "hub");
  const bin = path.join(root, "bin");
  const keys = path.join(root, "keys");
  for (const d of [hub, bin, keys]) mkdirSync(d);
  writeFileSync(path.join(hub, "hub.env"), "AFK_KUBE_CONTEXT=afk-example\nAFK_HUB_VALUES=values.yaml\n");
  writeFileSync(path.join(hub, "values.yaml"), 'name: "example"\n');
  writeFileSync(path.join(bin, "kubectl"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bin, "kubectl"), 0o755);
  const movePy = path.join(root, "move.py");
  writeFileSync(movePy, `import sys\nassert sys.argv[1:] == ["--context", "afk-example", "new-keys"], sys.argv\nprint("  ${SIGNING_PUBLIC}")\n`);
  return { hub, bin, keys, movePy };
}

const run = (i: ReturnType<typeof install>, movePy = i.movePy) =>
  spawnSync("bash", [EXPORT, i.hub, "--new-keys", "--keys-dir", i.keys], {
    encoding: "utf8",
    cwd: i.keys,
    env: { ...process.env, PATH: `${i.bin}:${process.env.PATH}`, AFK_MOVE_PY: movePy },
  });

describe("export.sh --new-keys (AFK-2636)", () => {
  it("writes the archive key's private half once to a mode-600 file, prints its public half, and never the private one", () => {
    const i = install();
    const r = run(i);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const file = path.join(i.keys, "afk-archive-key-example.txt");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const line = readFileSync(file, "utf8");
    expect(line).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const priv = createPrivateKey({ key: Buffer.from(line, "base64"), format: "der", type: "pkcs8" });
    expect(priv.asymmetricKeyType).toBe("rsa");
    expect(priv.asymmetricKeyDetails?.modulusLength).toBe(4096);
    const pub = (createPublicKey(priv).export({ format: "der", type: "spki" }) as Buffer).toString("base64");
    expect(r.stdout).toContain(pub);
    expect(r.stdout).toContain(SIGNING_PUBLIC);
    // Neither the line nor any 64-character run of it is printed.
    for (let at = 0; at + 64 <= line.length; at += 64) expect(r.stdout).not.toContain(line.slice(at, at + 64));
  }, 60_000);

  it("refuses where the file is already there, making nothing", () => {
    const i = install();
    const file = path.join(i.keys, "afk-archive-key-example.txt");
    writeFileSync(file, "kept");
    const r = run(i);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/already there/);
    expect(readFileSync(file, "utf8")).toBe("kept");
  });

  it("says so, keeping the file for deletion, where OpenBao's half fails", () => {
    const i = install();
    const failing = path.join(i.keys, "..", "fail.py");
    writeFileSync(failing, "raise SystemExit('✗ stood-in failure')\n");
    const r = run(i, failing);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the signing key wasn't made/);
    expect(existsSync(path.join(i.keys, "afk-archive-key-example.txt"))).toBe(true);
  }, 60_000);
});
