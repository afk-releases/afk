import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, getProduct } from "@/lib/store/bound/products";
import { createSession, setSessionRunner } from "@/lib/store/bound/sessions";
import { connect } from "@/lib/connections/connect";
import { playRepo } from "@/lib/connections/test-adapter";
import { hashToken } from "@/lib/sign-in";
import { GET, POST } from "./route";

/**
 * An unmanaged product's mirror through afk's remote (AFK-2651), with real
 * git: a session of the same client clones it, fetched from the code host
 * on the way; a session of another client is refused; and every push is
 * refused with the reason, a session's own s/<ref>/ included.
 */
const scratch = mkdtempSync(path.join(tmpdir(), "afk-route-mirror-"));
let server: Server;
let origin = "";
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const segments = (req.url ?? "").split("?")[0].replace(/^\/git\//, "").split("/");
    const body = req.method === "POST" ? (Readable.toWeb(req) as ReadableStream) : undefined;
    const request = new Request(`${origin}${req.url}`, {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : [])),
      body,
      duplex: "half",
    } as RequestInit);
    const answer = await (req.method === "POST" ? POST : GET)(request, { params: Promise.resolve({ path: segments }) });
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) Readable.fromWeb(answer.body as never).pipe(res);
    else res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const tag = () => Math.random().toString(36).slice(2, 8);

async function sessionOn(productId: string): Promise<{ token: string; namespace: string }> {
  const session = await createSession("product", productId, "a mirror check");
  const token = `token-${tag()}`;
  await setSessionRunner(session.id, hashToken(token));
  return { token, namespace: session.ref ?? session.id };
}

/** A client with an unmanaged product mirroring one upstream repo, and a managed sibling. */
async function mirrored() {
  const upstream = mkdtempSync(path.join(scratch, "upstream-"));
  git(["init", "-q", "-b", "main", upstream], upstream);
  git(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "theirs"], upstream);
  const client = await createClient(`Harbour ${tag()}`);
  const payments = await createProduct(`Payments ${tag()}`, { clientId: client.id, managed: false });
  const place = `harbour-${tag()}/api`;
  playRepo("github", place, upstream);
  await connect((await getProduct(payments.id))!, { kind: "code", tool: "github", place, public: false, credential: { value: "app: afk-reader" }, lapsesAt: null });
  const shop = await createProduct(`Shop ${tag()}`, { clientId: client.id });
  const slug = (await getProduct(payments.id))!.slug;
  const { mirrorProduct } = await import("@/lib/mirror");
  await mirrorProduct((await getProduct(payments.id))!);
  return { url: `${origin}/git/${slug}/api.git`, upstream, payments, shop };
}

function run(args: string[], token: string | null, cwd: string): Promise<{ status: number; stderr: string }> {
  const auth = token ? ["-c", `http.extraHeader=Authorization: Bearer ${token}`] : [];
  return new Promise((resolve) =>
    execFile("git", [...auth, ...args], { cwd, env, timeout: 30_000 }, (err, _out, stderr) =>
      resolve({ status: err ? Number((err as { code?: number }).code ?? 1) || 1 : 0, stderr: String(stderr) }),
    ),
  );
}

describe("an unmanaged product's mirror on afk's remote", () => {
  it("is cloned by a session of the same client, at the code host's commit", async () => {
    const { url, upstream, shop } = await mirrored();
    const { token } = await sessionOn(shop.id);
    const into = path.join(mkdtempSync(path.join(scratch, "clone-")), "api");
    const r = await run(["clone", "-q", url, into], token, scratch);
    expect(r.status, r.stderr).toBe(0);
    expect(git(["rev-parse", "HEAD"], into)).toBe(git(["rev-parse", "HEAD"], upstream));
  });

  it("refuses a session of another client", async () => {
    const { url } = await mirrored();
    const elsewhere = await createProduct(`Globex ${tag()}`, { clientId: (await createClient(`Globex ${tag()}`)).id });
    const { token } = await sessionOn(elsewhere.id);
    const r = await run(["clone", "-q", url, path.join(mkdtempSync(path.join(scratch, "clone-")), "api")], token, scratch);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/403/);
  });

  it("refuses every push, its own sessions' s/<ref>/ included, with the reason", async () => {
    const { url, payments, shop } = await mirrored();
    const own = await sessionOn(payments.id);
    const sibling = await sessionOn(shop.id);
    const work = mkdtempSync(path.join(scratch, "work-"));
    git(["init", "-q", "-b", "main", work], work);
    git(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "ours"], work);
    for (const [token, ref] of [
      [own.token, `refs/heads/s/${own.namespace}/work`],
      [own.token, "refs/heads/main"],
      [sibling.token, `refs/heads/s/${sibling.namespace}/work`],
      [null, "refs/heads/main"],
    ] as const) {
      const r = await run(["push", url, `HEAD:${ref}`], token, work);
      expect(r.status, ref).not.toBe(0);
      expect(r.stderr, ref).toMatch(/is a read-only mirror of a repo another team keeps/);
    }
  });
});
