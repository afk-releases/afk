import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

// deploy/hub/openbao/cells.py's --drop-app (AFK-1939, AFK-6370): a restored
// rehearsal copy of the board loses every key under afk/app/ before its server
// signs in, so it can act as none of afk's Apps or integrations. Run against a
// stand-in OpenBao whose `afk/` mount is KV v2, keyed by metadata path.
const SCRIPTS = path.join(__dirname, "../../../deploy/hub/openbao");
const ROOT_TOKEN = "root-token-of-the-run";

/** A stand-in OpenBao holding `keys` under afk/metadata/, with the auths given. */
function openbao(keys: string[], auths: string[]) {
  const store = new Set(keys.map((k) => `afk/metadata/${k}`));
  const deletes: string[] = [];
  const server = createServer((req, res) => {
    const p = (req.url ?? "").replace(/^\/v1\//, "");
    const json = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    if (req.headers["x-vault-token"] !== ROOT_TOKEN) return json(403, { errors: ["permission denied"] });
    if (req.method === "DELETE") {
      deletes.push(p);
      store.delete(p);
      return json(204, {});
    }
    if (p === "sys/auth") return json(200, { data: Object.fromEntries(auths.map((a) => [a, { type: "jwt" }])) });
    const list = p.match(/^(.*)\?list=true$/);
    if (list) {
      const children = new Set([...store].filter((k) => k.startsWith(`${list[1]}/`)).map((k) => k.slice(list[1].length + 1).replace(/\/.*$/, "/")));
      return children.size ? json(200, { data: { keys: [...children] } }) : json(404, { errors: [] });
    }
    return json(404, { errors: [] });
  });
  return new Promise<{ server: Server; port: number; store: Set<string>; deletes: string[] }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, store, deletes })),
  );
}

/** cells.py's drop_app, its own code, with the stand-in's root token. */
async function dropApp(port: number): Promise<{ code: number; out: string }> {
  const harness = `
import sys
sys.argv = ["cells.py", "--context", "stand-in", "--drop-app"]
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import cells
cells.drop_app("http://127.0.0.1:${port}", ${JSON.stringify(ROOT_TOKEN)})
`;
  try {
    const { stdout } = await promisify(execFile)("python3", ["-I", "-c", harness], { cwd: tmpdir(), encoding: "utf8" });
    return { code: 0, out: stdout };
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string };
    return { code: err.code, out: err.stdout + err.stderr };
  }
}

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

describe("cells.py --drop-app on a restored copy of the board (AFK-6370)", () => {
  it("removes the GitHub App, the reader App, the Vercel integration and every git host's credential, and nothing else", async () => {
    const bao = await openbao(
      ["app/github", "app/github-reader", "app/vercel", "app/git-host-forgejo", "accounts/claude", "siem/token"],
      ["kubernetes/", "jwt-board/"],
    );
    server = bao.server;
    const { code, out } = await dropApp(bao.port);
    expect(code).toBe(0);
    expect(out.trim().split("\n")).toEqual([
      "✓ afk/app/git-host-forgejo removed from this copy",
      "✓ afk/app/github removed from this copy",
      "✓ afk/app/github-reader removed from this copy",
      "✓ afk/app/vercel removed from this copy",
    ]);
    // Deleting the metadata path drops every version, not just the latest.
    expect(bao.deletes.every((d) => d.startsWith("afk/metadata/app/"))).toBe(true);
    expect([...bao.store].sort()).toEqual(["afk/metadata/accounts/claude", "afk/metadata/siem/token"]);
    expect(out).not.toContain(ROOT_TOKEN);
  });

  it("reaches a key in a folder under afk/app/ too", async () => {
    const bao = await openbao(["app/github", "app/hosts/one"], ["jwt-board/"]);
    server = bao.server;
    const { out } = await dropApp(bao.port);
    expect(out).toContain("✓ afk/app/hosts/one removed from this copy");
    expect([...bao.store]).toEqual([]);
  });

  it("says so where the copy holds nothing under afk/app/", async () => {
    const bao = await openbao(["accounts/claude"], ["jwt-board/"]);
    server = bao.server;
    const { code, out } = await dropApp(bao.port);
    expect(code).toBe(0);
    expect(out.trim()).toBe("✓ afk/app/ holds nothing in this copy");
    expect(bao.deletes).toEqual([]);
  });

  it("refuses an OpenBao with no jwt-board, which is no copy of the board, and deletes nothing", async () => {
    const bao = await openbao(["app/github", "app/vercel"], ["kubernetes/", "jwt-cells/"]);
    server = bao.server;
    const { code, out } = await dropApp(bao.port);
    expect(code).not.toBe(0);
    expect(out).toContain("✗ --drop-app is for a restored copy of the board, and this OpenBao has no jwt-board");
    expect(bao.deletes).toEqual([]);
  });
});
