import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { addMac, createMacJob, updateMacJob } from "@/lib/store/bound/macs";
import { createProduct, createProductRepo, getProduct } from "@/lib/store/bound/products";
import { macToken } from "@/lib/mac-service/tokens";
import { appendSessionEvent, createSession, setSessionRunner, setSessionSpawnAccount } from "@/lib/store/bound/sessions";
import { createAccount } from "@/lib/store/bound/accounts";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { PLAN_HOLD_PUSH_REFUSAL, PLAN_HOLD_REFUSAL, QUESTION_PUT_EVENT } from "@/lib/plan-hold";
import { hashToken } from "@/lib/sign-in";
import { GET, POST } from "./route";

// git itself is not what is under test: the route's say on who reads what is.
vi.mock("@/lib/git-remote", async (actual) => ({
  ...(await actual<typeof import("@/lib/git-remote")>()),
  prepareBare: async () => {},
  httpBackend: async () => new Response("refs\n", { status: 200 }),
}));

async function repoOf(clientName: string, productName: string, repoName: string) {
  const client = await createClient(`${clientName} ${Math.random().toString(36).slice(2)}`);
  const product = await createProduct(`${productName} ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const repo = await createProductRepo(product.id, repoName);
  const slug = (await getProduct(product.id))!.slug;
  return { slug, name: repo.name, remotePath: `/git/${slug}/${repo.name}.git`, productId: product.id };
}

async function macWith(repo: { slug: string; name: string; remotePath: string } | null, state: "queued" | "running" | "done" = "running") {
  const macId = `mac-${Math.random().toString(36).slice(2)}`;
  await addMac(macId, "Test Mac");
  if (repo) {
    const job = await createMacJob({ kind: "build", sessionId: null, todoRef: null, label: "Build · App", needs: {}, spec: { repo, ref: "main" } });
    await updateMacJob(job.id, { state, macId, ...(state === "done" ? { endedAt: new Date().toISOString() } : {}) });
  }
  return macToken(macId);
}

function ask(method: "GET" | "POST", repo: { slug: string; name: string }, rest: string, token: string, query = "") {
  const req = new Request(`http://x/git/${repo.slug}/${repo.name}.git/${rest}${query}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
  return (method === "GET" ? GET : POST)(req, { params: Promise.resolve({ path: [repo.slug, `${repo.name}.git`, ...rest.split("/")] }) });
}

/** A Mac's token reads only the repos of the jobs running on it (AFK-1801). */
describe("afk's remote and a Mac's token", () => {
  it("reads its job's repo, refs and pack alike", async () => {
    const repo = await repoOf("Acme", "Shop", "app");
    const token = await macWith(repo);
    expect((await ask("GET", repo, "info/refs", token, "?service=git-upload-pack")).status).toBe(200);
    expect((await ask("POST", repo, "git-upload-pack", token)).status).toBe(200);
  });

  it("is refused a job's repo before the job runs on it", async () => {
    const repo = await repoOf("Acme", "Shop", "app");
    expect((await ask("GET", repo, "info/refs", await macWith(repo, "queued"), "?service=git-upload-pack")).status).toBe(403);
  });

  it("is refused another client's repo, refs and pack alike", async () => {
    const mine = await repoOf("Acme", "Shop", "app");
    const theirs = await repoOf("Globex", "Store", "web");
    const token = await macWith(mine);
    const refs = await ask("GET", theirs, "info/refs", token, "?service=git-upload-pack");
    expect(refs.status).toBe(403);
    expect(await refs.text()).toMatch(/A Mac reads only the repos of the jobs running on it/);
    expect((await ask("POST", theirs, "git-upload-pack", token)).status).toBe(403);
  });

  it("is refused with no live job, or only a finished one", async () => {
    const repo = await repoOf("Acme", "Shop", "app");
    expect((await ask("GET", repo, "info/refs", await macWith(null), "?service=git-upload-pack")).status).toBe(403);
    expect((await ask("GET", repo, "info/refs", await macWith(repo, "done"), "?service=git-upload-pack")).status).toBe(403);
  });

  it("is refused a push, even to its job's repo", async () => {
    const repo = await repoOf("Acme", "Shop", "app");
    const token = await macWith(repo);
    expect((await ask("GET", repo, "info/refs", token, "?service=git-receive-pack")).status).toBe(403);
    expect((await ask("POST", repo, "git-receive-pack", token)).status).toBe(403);
  });

  it("refuses a token that is neither a session's nor a Mac's", async () => {
    const repo = await repoOf("Acme", "Shop", "app");
    const res = await ask("GET", repo, "info/refs", "not-a-token", "?service=git-upload-pack");
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/takes no token but a live session's or a Mac's/);
  });
});

/** A session on `attachId` holding a live runner's token, as every session's git config sends it. */
async function sessionWith(altitude: "todo" | "product", attachId: string, title: string, mode?: "do" | "verify" | "tech_lead") {
  const row = await createSession(altitude, attachId, title, mode);
  const token = `runner-${Math.random().toString(36).slice(2)}`;
  await setSessionRunner(row.id, hashToken(token));
  return { row, token };
}

async function aRepoWithTodo() {
  const repo = await repoOf("Acme", "Shop", "app");
  const todo = await createTodo(repo.productId, "Hold the push", BY_HUMAN, "before the first push");
  return { repo, productId: repo.productId, todo };
}

/**
 * AFK-9598. The remote meets a Do's push whichever engine ran it and however
 * the command was spelt, so a Do on Claude Code and a Do on Kiro are one case
 * here: the route reads the session's row and its todo, never its engine.
 */
describe("afk's remote and a Do's first push", () => {
  it("refuses a Do's push, refs and pack alike, with the plan hold's words, until a question is on its todo", async () => {
    const { repo, todo } = await aRepoWithTodo();
    const { row, token } = await sessionWith("todo", todo.id, "Do", "do");
    for (const [method, rest, query] of [["GET", "info/refs", "?service=git-receive-pack"], ["POST", "git-receive-pack", ""]] as const) {
      const res = await ask(method, repo, rest, token, query);
      expect(res.status, rest).toBe(403);
      expect(await res.text(), rest).toBe(`${PLAN_HOLD_PUSH_REFUSAL}\n`);
    }
    // The words are the Edit hold's, with a push where it has an edit.
    expect(PLAN_HOLD_PUSH_REFUSAL.replace(/push/g, "edit").replace(" Nothing was edited.", "")).toBe(
      PLAN_HOLD_REFUSAL.replace("then make this edit again", "then edit again"),
    );
    // A read is never held.
    expect((await ask("GET", repo, "info/refs", token, "?service=git-upload-pack")).status).toBe(200);

    await appendSessionEvent(row.id, QUESTION_PUT_EVENT, { questions: 1 });
    expect((await ask("GET", repo, "info/refs", token, "?service=git-receive-pack")).status).toBe(200);
    expect((await ask("POST", repo, "git-receive-pack", token)).status).toBe(200);
  });

  it("lets a Do push once any session on its todo has put a question, an earlier one's answered card included", async () => {
    const { repo, todo } = await aRepoWithTodo();
    const earlier = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(earlier.id, "question_answered", { question: "Which way?", answer: "This way" });
    const { token } = await sessionWith("todo", todo.id, "Do", "do");
    expect((await ask("POST", repo, "git-receive-pack", token)).status).toBe(200);

    // A question on another todo lifts nothing here.
    const other = await aRepoWithTodo();
    const elsewhere = await sessionWith("todo", other.todo.id, "Do", "do");
    expect((await ask("POST", other.repo, "git-receive-pack", elsewhere.token)).status).toBe(403);
  });

  it("lets a Do on a scripted account push with no question, while a model's Do and an unreadable account stay held (AFK-11281)", async () => {
    const { repo, todo } = await aRepoWithTodo();
    const n = Math.random().toString(36).slice(2);
    const scripted = await createAccount(`Fixture scripted ${n}`, `/tokens/scripted-${n}.json`, { provider: "scripted" });
    const model = await createAccount(`Fixture anthropic ${n}`, `/tokens/anthropic-${n}.json`, { provider: "anthropic" });
    const onScripted = await sessionWith("todo", todo.id, "Do", "do");
    await setSessionSpawnAccount(onScripted.row.id, scripted.id);
    const onModel = await sessionWith("todo", todo.id, "Do", "do");
    await setSessionSpawnAccount(onModel.row.id, model.id);
    const unread = await sessionWith("todo", todo.id, "Do", "do");
    await setSessionSpawnAccount(unread.row.id, `no-such-account-${n}`);
    for (const [method, rest, query] of [["GET", "info/refs", "?service=git-receive-pack"], ["POST", "git-receive-pack", ""]] as const) {
      expect((await ask(method, repo, rest, onScripted.token, query)).status, rest).toBe(200);
      for (const [who, { token }] of [["a model's Do", onModel], ["an unreadable account", unread]] as const) {
        const res = await ask(method, repo, rest, token, query);
        expect(res.status, `${who}, ${rest}`).toBe(403);
        expect(await res.text(), `${who}, ${rest}`).toBe(`${PLAN_HOLD_PUSH_REFUSAL}\n`);
      }
    }
  });

  it("never holds a product session's push", async () => {
    const { repo, productId } = await aRepoWithTodo();
    for (const [title, mode] of [["Tech lead", "tech_lead"], ["Exploration", undefined]] as const) {
      const { token } = await sessionWith("product", productId, title, mode);
      expect((await ask("POST", repo, "git-receive-pack", token)).status, title).toBe(200);
    }
  });
});
