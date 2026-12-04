import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// deploy/hub/openbao/cells.py's recovery keys (AFK-8549), read as up.sh reads
// them: piped, by a process under a terminal of its own, as a person's
// shell runs up.sh. getpass reads that terminal whenever there is one, so
// only --keys-stdin reaches the pipe. cells.py's own key reading and
// generate_root run against a stand-in OpenBao with a recovery seal of
// threshold 2.
const SCRIPTS = path.join(__dirname, "../hub/openbao");
const ROOT_TOKEN = "root-token-of-the-run";

/** A stand-in OpenBao whose generate-root completes on its second key. */
function openbao() {
  const keys: string[] = [];
  const otp = "o".repeat(ROOT_TOKEN.length);
  const server = createServer((req, res) => {
    const p = (req.url ?? "").replace(/^\/v1\//, "");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (out: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      };
      if (p === "sys/seal-status") return json({ type: "awskms", recovery_seal: true, t: 2 });
      if (p === "sys/generate-root/attempt") return json(req.method === "PUT" ? { otp, nonce: "the-nonce" } : {});
      if (p === "sys/generate-root/update") {
        keys.push(JSON.parse(body).key);
        if (keys.length < 2) return json({ complete: false });
        const encoded = Buffer.from([...ROOT_TOKEN].map((c, i) => c.charCodeAt(0) ^ otp.charCodeAt(i))).toString("base64");
        return json({ complete: true, encoded_token: encoded });
      }
      res.statusCode = 404;
      json({ errors: [] });
    });
  });
  return new Promise<{ server: Server; port: number; keys: string[] }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, keys })),
  );
}

/** cells.py's own key reading and generate_root, under a pseudo-terminal
 *  (Python's pty.spawn), with two keys piped in. Resolves once it ends, or
 *  once `until` shows in what the terminal printed, when it is killed. */
function underTerminal(port: number, args: string[], until?: string): Promise<{ code: number | null; out: string }> {
  const harness = path.join(dir, "harness.py");
  writeFileSync(harness, `
import sys
sys.argv = ["cells.py", "--context", "stand-in", *sys.argv[2:]]
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import cells
print("root:", cells.generate_root("http://127.0.0.1:${port}", cells.recovery_keys()))
`);
  const piped = `printf 'key-one\\nkey-two\\n' | python3 -I ${harness} ${port} ${args.join(" ")}`;
  const pty = "import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(['sh', '-c', sys.argv[1]])))";
  return new Promise((resolve) => {
    const child = spawn("python3", ["-I", "-c", pty, piped], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    const kill = () => process.kill(-child.pid!, "SIGKILL");
    const timer = setTimeout(kill, 20_000);
    const take = (c: Buffer) => {
      out += c.toString();
      if (until && out.includes(until)) kill();
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

let dir = "";
let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

describe("cells.py's recovery keys under a terminal (AFK-8549)", () => {
  it("with --keys-stdin, generates a root from the two keys piped in, and prompts for none", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-cells-keys-"));
    const bao = await openbao();
    server = bao.server;
    const r = await underTerminal(bao.port, ["--keys-stdin"]);
    expect(r.code, r.out).toBe(0);
    expect(bao.keys).toEqual(["key-one", "key-two"]);
    expect(r.out).toContain("✓ generated a root token from 2 recovery key(s)");
    expect(r.out).toContain(`root: ${ROOT_TOKEN}`);
    expect(r.out).not.toContain("Recovery key");
  });

  it("without it, asks for each key at a hidden prompt, and leaves the pipe alone", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-cells-keys-"));
    const bao = await openbao();
    server = bao.server;
    const r = await underTerminal(bao.port, [], "Recovery key 1 of 2");
    expect(r.out).toContain('Recovery key 1 of 2 (from "afk hub OpenBao recovery keys"): ');
    expect(bao.keys).toEqual([]);
  });
});
