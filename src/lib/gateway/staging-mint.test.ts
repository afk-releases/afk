import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tokenRequest } from "./staging-mint";

// The reader's TokenRequest against a cluster, or a proxy before it, that
// breaks off its answer after the headers (AFK-8646).

let dir = "";
let server: Server | null = null;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function cutting(): Promise<{ port: number; ca: string }> {
  dir = mkdtempSync(path.join(tmpdir(), "afk-staging-mint-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  const ca = readFileSync(path.join(dir, "c"), "utf8");
  server = createServer({ cert: ca, key: readFileSync(path.join(dir, "k"), "utf8") }, (req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(201, { "content-type": "application/json", "content-length": "64" });
      res.write('{"status":');
      setTimeout(() => res.socket?.destroy(), 50);
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, ca };
}

describe("the reader's TokenRequest", () => {
  it("fails at once on an answer cut after its headers", async () => {
    const { port, ca } = await cutting();
    const at = Date.now();
    await expect(tokenRequest({ server: `https://127.0.0.1:${port}`, host: "127.0.0.1", port, ca, token: "minter" }, 600)).rejects.toThrow(/the cluster broke off its answer to the reader's TokenRequest/);
    expect(Date.now() - at).toBeLessThan(2_000);
  });
});
