import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A git host over smart HTTP on loopback: `git http-backend` behind basic
 * auth, standing in for GitLab, Forgejo and the rest. `readOnly` refuses
 * receive-pack as a token without write access is refused.
 */
export async function gitServer(root: string, token: string, opts: { user?: string; readOnly?: boolean } = {}) {
  const want = `Basic ${Buffer.from(`${opts.user ?? "afk"}:${token}`).toString("base64")}`;
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers.authorization !== want) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
      return res.end("no");
    }
    if (opts.readOnly && (url.searchParams.get("service") === "git-receive-pack" || url.pathname.endsWith("/git-receive-pack"))) {
      res.writeHead(403);
      return res.end("this token may only read");
    }
    void gitBackend(req, res, { root, path: url.pathname, query: url.search.slice(1), user: "afk" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: (p: string) => `http://127.0.0.1:${port}/${p}.git`, seen, close: () => new Promise((r) => server.close(r)) };
}

/**
 * One smart-HTTP request answered by `git http-backend` over the bare repos
 * under `root`: `path` is the repo's path and the service's, as
 * `/group/repo.git/info/refs`, and `user` the name git records as pushing.
 * `before` runs once git has finished and before the answer goes back, so a
 * host can read what a push changed first. Shared by {@link gitServer} and
 * the GitHub stand-in (AFK-10410).
 */
export function gitBackend(req: IncomingMessage, res: ServerResponse, at: { root: string; path: string; query: string; user: string; before?: () => Promise<void> }): Promise<void> {
  const cgi = spawn("git", ["http-backend"], {
    cwd: tmpdir(),
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: at.root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: at.path,
      QUERY_STRING: at.query,
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      REMOTE_USER: at.user,
      REMOTE_ADDR: "127.0.0.1",
    },
  });
  req.pipe(cgi.stdin);
  const chunks: Buffer[] = [];
  cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
  return new Promise((resolve) =>
    cgi.on("close", async () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n") >= 0 ? out.indexOf("\r\n\r\n") : out.indexOf("\n\n");
      const sep = out.indexOf("\r\n\r\n") >= 0 ? 4 : 2;
      const head = out.subarray(0, split).toString();
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.split(/\r?\n/)) {
        const [k, ...v] = line.split(":");
        if (k.toLowerCase() === "status") status = Number(v.join(":").trim().split(" ")[0]);
        else if (k) headers[k] = v.join(":").trim();
      }
      await at.before?.().catch(() => {});
      res.writeHead(status, headers);
      res.end(out.subarray(split + sep));
      resolve();
    }),
  );
}
