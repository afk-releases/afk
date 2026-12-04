import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, createProductRepo, getProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, setSessionRunner, setSessionSpawnAccount } from "@/lib/store/bound/sessions";
import { createAccount } from "@/lib/store/bound/accounts";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { PLAN_HOLD_PUSH_REFUSAL, QUESTION_PUT_EVENT } from "@/lib/plan-hold";
import { hashToken } from "@/lib/sign-in";
import { GET, POST } from "./route";

/**
 * A real `git push` through the route, `http-backend` and the hook it writes
 * (AFK-2257): the grant from push-scope.ts reaches the hook from push-hook.ts
 * as the namespace, and nothing else does.
 */
const scratch = mkdtempSync(path.join(tmpdir(), "afk-route-push-"));
let server: Server;
let origin = "";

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

/** A repo and a session holding a runner's token: a product session, or with `asDo` a Do on a todo of the product. */
async function repoAndSession(asDo = false) {
  const client = await createClient(`Acme ${Math.random().toString(36).slice(2)}`);
  const product = await createProduct(`Shop ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const repo = await createProductRepo(product.id, "app");
  const slug = (await getProduct(product.id))!.slug;
  const todo = asDo ? await createTodo(product.id, "Hold the push", BY_HUMAN, "before the first push") : null;
  const session = todo ? await createSession("todo", todo.id, "Do", "do") : await createSession("product", product.id, "a push check");
  const token = `token-${Math.random().toString(36).slice(2)}`;
  await setSessionRunner(session.id, hashToken(token));
  return { url: `${origin}/git/${slug}/${repo.name}.git`, namespace: todo?.ref ?? session.ref ?? session.id, token, sessionId: session.id };
}

/** Run apart from this process, whose event loop serves the push. */
function push(url: string, token: string | null, refspec: string): Promise<{ status: number; stderr: string }> {
  const work = mkdtempSync(path.join(scratch, "work-"));
  execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: tmpdir() });
  execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one"], { cwd: work });
  const auth = token ? ["-c", `http.extraHeader=Authorization: Bearer ${token}`] : [];
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  return new Promise((resolve) =>
    execFile("git", [...auth, "push", url, refspec], { cwd: work, env, timeout: 30_000 }, (err, _out, stderr) =>
      resolve({ status: err ? Number((err as { code?: number }).code ?? 1) || 1 : 0, stderr: String(stderr) }),
    ),
  );
}

describe("a real push through afk's remote", () => {
  it("lands a branch under the session's own namespace", async () => {
    const { url, namespace, token } = await repoAndSession();
    const r = await push(url, token, `HEAD:refs/heads/s/${namespace}/work`);
    expect(r.status, r.stderr).toBe(0);
  });

  it("refuses main and another namespace with the hook's words", async () => {
    const { url, namespace, token } = await repoAndSession();
    for (const ref of ["refs/heads/main", "refs/heads/s/AFK-1/work", `refs/heads/s/${namespace}x/work`]) {
      const r = await push(url, token, `HEAD:${ref}`);
      expect(r.status, ref).not.toBe(0);
      expect(r.stderr, ref).toContain("is not yours to push");
    }
  });

  it("refuses a push with no token, or a token that is no live session's", async () => {
    const { url, namespace } = await repoAndSession();
    for (const token of [null, "not-a-token"]) {
      const r = await push(url, token, `HEAD:refs/heads/s/${namespace}/work`);
      expect(r.status, String(token)).not.toBe(0);
    }
  });

  it("refuses a Do's first push with the plan hold's words until a question is on its todo (AFK-9598)", async () => {
    const { url, namespace, token, sessionId } = await repoAndSession(true);
    const held = await push(url, token, `HEAD:refs/heads/s/${namespace}/work`);
    expect(held.status).not.toBe(0);
    // git prints the refusal beneath `remote:`, where the Do reads it.
    expect(held.stderr).toContain(`remote: ${PLAN_HOLD_PUSH_REFUSAL}`);
    await appendSessionEvent(sessionId, QUESTION_PUT_EVENT, { questions: 1 });
    const r = await push(url, token, `HEAD:refs/heads/s/${namespace}/work`);
    expect(r.status, r.stderr).toBe(0);
  });

  it("lets a scripted-account Do's first push through with no question, as the soak load's is (AFK-11281)", async () => {
    const { url, namespace, token, sessionId } = await repoAndSession(true);
    const n = Math.random().toString(36).slice(2);
    const scripted = await createAccount(`Fixture scripted ${n}`, `/tokens/scripted-${n}.json`, { provider: "scripted" });
    await setSessionSpawnAccount(sessionId, scripted.id);
    const r = await push(url, token, `HEAD:refs/heads/s/${namespace}/soak`);
    expect(r.status, r.stderr).toBe(0);
  });
});
