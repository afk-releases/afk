import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountEnv, replaceTokenAt, storeNewToken } from "./account-token";
import { FIRST_PARTY_PINS } from "./guardrails/cli-launch";
import {
  addCredential,
  discardCredentialContent,
  moveCredentialJobs,
  narrowCredential,
  readCredentialValuesAsJob,
  replaceCredentialContent,
  sessionCredentialFiles,
} from "./credential-files";
import type { Account } from "./domain/clients";
import { settledReach, variableChanging, type Credential, type CredentialJob, type CredentialReach, type FailedReach } from "./domain/credentials";
import {
  afkOwnReady,
  clearDeliveryScope,
  clearWorkingScope,
  credentialRef,
  holdsAfkOwn,
  refPathForJob,
  resetAfkOwnForTests,
  setOpenBaoConfigForTests,
  sessionLogin,
  setOpenBaoFetchForTests,
  signJwt,
  startAfkOwnSecrets,
  type OpenBaoConfig,
} from "./openbao";
import { createChangingCredential, createCredential, credentialsForProductJob, endCredentialChange, getCredential, lapseTodoCredentials, listCredentials, removeCredential } from "@/lib/store/bound/credentials";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { lapseClosedTodoCredentials } from "./credential-lapse";
import { createProduct, getProduct } from "@/lib/store/bound/products";
import { storeKey } from "./ask-paste";
import { DELETE, PATCH } from "@/app/api/products/[id]/credentials/[credentialId]/route";
import { POST } from "@/app/api/products/[id]/credentials/route";
import { PATCH as PATCH_CLIENT } from "@/app/api/clients/[id]/credentials/[credentialId]/route";
import { finishCutChanges } from "./credential-changes-sweep";
import { endSessionSecrets, renewSessionToken, sessionSecretsDir } from "./session-secrets";
import { deliverySecretRef, readDeliverySecret, writeDeliverySecret } from "./delivery/secrets";
import { moveFilesIn } from "./openbao-boot";
import { deleteLeftFile, listLeftFiles, movedRecordFile } from "./moved-files";
import { movedFilesAlert, resetMovedFilesLeftForTests } from "./moved-files-words";
import { listDecisions } from "@/lib/store/bound/audit";
import { readConnectionCredential } from "./connections/credential";
import { SECRETS_DIR } from "./repo-path";
import { createAccount, getAccount } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { getConnection, putConnection } from "@/lib/store/bound/connections";
import { getDeliveryTarget, putDeliveryTarget } from "@/lib/store/bound/deliveries";

/**
 * A fake OpenBao that keeps the fence board.py configures: the server reads delivery/<scope>/…, writes
 * working/<scope>/… and delivery/<scope>/clients/…, and reads afk/…; only a
 * tier's server deletes under delivery/; a session reads working secrets for
 * its own product (or client) and job, and nothing else.
 */
function fakeBao(publicPem: string, scope: string) {
  const kv = new Map<string, Record<string, string>>();
  const tokens = new Map<string, { kind: string; product?: string; client?: string; job?: string }>();
  let n = 0;
  const reply = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

  const canRead = (t: { kind: string; product?: string; client?: string; job?: string }, mount: string, p: string) => {
    if (t.kind === "server") return mount === "afk" || (mount === "delivery" && p.startsWith(`${scope}/`));
    if (mount !== "working") return false;
    return p.startsWith(`${scope}/products/${t.product}/${t.job}/`) || p.startsWith(`${scope}/clients/${t.client}/${t.job}/`);
  };
  const canWrite = (t: { kind: string }, mount: string, p: string, method: string) =>
    t.kind === "server" &&
    (mount === "afk" ||
      (mount === "working" && p.startsWith(`${scope}/`)) ||
      (mount === "delivery" && p.startsWith(`${scope}/clients/`) && (method !== "DELETE" || scope !== "board")));

  const impl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const api = url.pathname.replace(/^\/v1\//, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const token = (init?.headers as Record<string, string> | undefined)?.["X-Vault-Token"];
    if (api === `auth/jwt-${scope}/login`) {
      const [h, c, sig] = (body.jwt as string).split(".");
      const ok = verify("RSA-SHA256", Buffer.from(`${h}.${c}`), createPublicKey(publicPem), Buffer.from(sig, "base64url"));
      const claims = JSON.parse(Buffer.from(c, "base64url").toString());
      if (!ok || claims.aud !== "openbao" || claims.kind !== body.role) return reply(400, { errors: ["bad jwt"] });
      const t = `t${++n}`;
      tokens.set(t, claims);
      return reply(200, { auth: { client_token: t, lease_duration: body.role === "server" ? 900 : 86400 } });
    }
    const who = token ? tokens.get(token) : undefined;
    if (!who) return reply(403, { errors: ["permission denied"] });
    if (api === "auth/token/revoke-self") return tokens.delete(token!), reply(204);
    if (api === "auth/token/renew-self") return reply(200, {});
    const m = /^(\w+)\/(data|metadata)\/(.*)$/.exec(api);
    if (!m) return reply(404);
    const [, mount, kind, p] = m;
    if (method === "LIST") {
      if (!canRead(who, mount, p) && !canWrite(who, mount, p, method)) return reply(403, { errors: ["permission denied"] });
      // The keys directly under the folder, a deeper one as its next folder.
      const under = [...kv.keys()].filter((k) => k.startsWith(`${mount}/${p}`)).map((k) => k.slice(`${mount}/${p}`.length));
      const keys = [...new Set(under.map((k) => k.replace(/\/.*$/, "/")))];
      return keys.length ? reply(200, { data: { keys } }) : reply(404);
    }
    if (kind === "data" && method === "GET") {
      if (!canRead(who, mount, p)) return reply(403, { errors: ["permission denied"] });
      const data = kv.get(`${mount}/${p}`);
      return data ? reply(200, { data: { data } }) : reply(404);
    }
    if (!canWrite(who, mount, p, method)) return reply(403, { errors: ["permission denied"] });
    if (kind === "data" && method === "POST") {
      if (body.options?.cas === 0 && kv.has(`${mount}/${p}`)) return reply(400, { errors: ["check-and-set parameter did not match the current version"] });
      return kv.set(`${mount}/${p}`, body.data), reply(200, {});
    }
    if (kind === "metadata" && method === "DELETE") return kv.delete(`${mount}/${p}`), reply(204);
    return reply(405);
  };
  return { impl, kv, tokens };
}

const credential = (over: Partial<Credential>): Credential => ({
  id: "c1",
  productId: "p1",
  clientId: null,
  envVar: "KUBECONFIG",
  jobs: ["do"],
  todos: [],
  filePath: "",
  writtenAt: "2026-10-11T00:00:00.000Z",
  createdAt: "2026-10-11T00:00:00.000Z",
  retiredAt: null,
  ...over,
});

/** A row's write taken and ended in memory, as the store takes one where no other write of its variable is under way. */
const held = (row: Credential) => ({ claim: async () => ({ moved: row }), end: async () => {} });

let bao: ReturnType<typeof fakeBao>;
let config: OpenBaoConfig;

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-openbao-"));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = path.join(dir, "openbao-jwt.pem");
  writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(key + ".pub", publicKey.export({ type: "spki", format: "pem" }));
  config = { addr: "http://bao.test", scope: "board", key };
  bao = fakeBao(publicKey.export({ type: "spki", format: "pem" }) as string, "board");
  setOpenBaoConfigForTests(config);
  setOpenBaoFetchForTests(bao.impl);
  resetAfkOwnForTests();
});

afterEach(() => {
  setOpenBaoConfigForTests(undefined);
  setOpenBaoFetchForTests(null);
  resetAfkOwnForTests();
});

describe("credentials as OpenBao references", () => {
  async function add(over: { envVar?: string; jobs?: CredentialJob[]; todos?: string[]; owner?: { productId: string } | { clientId: string } } = {}) {
    const owner = over.owner ?? { productId: "p1" };
    const jobs = over.jobs ?? ["do", "ops_manager"];
    let row: Credential | null = null;
    await addCredential({
      owner,
      ownerName: "shop",
      envVar: over.envVar ?? "KUBECONFIG",
      jobs,
      content: "apiVersion: v1\n",
      create: async (filePath) =>
        (row = credential({
          filePath,
          envVar: over.envVar ?? "KUBECONFIG",
          jobs,
          todos: over.todos ?? [],
          productId: "productId" in owner ? owner.productId : null,
          clientId: "clientId" in owner ? owner.clientId : null,
        })),
      remove: async () => {},
      end: async () => {},
    });
    return row!;
  }

  it("writes one copy per job, and the row holds a reference, not a path", async () => {
    const row = await add();
    expect(row.filePath).toMatch(/^openbao:working\/board\/products\/p1\/\{job\}\/KUBECONFIG#[0-9a-f]{8}$/);
    expect(bao.kv.get("working/board/products/p1/do/KUBECONFIG")).toEqual({ value: "apiVersion: v1\n" });
    expect(bao.kv.get("working/board/products/p1/ops_manager/KUBECONFIG")).toEqual({ value: "apiVersion: v1\n" });
  });

  it("never writes when the row is refused, so another credential's copy is never overwritten", async () => {
    bao.kv.set("working/board/products/p1/do/KUBECONFIG", { value: "the other one" });
    await expect(
      addCredential({
        owner: { productId: "p1" },
        ownerName: "shop",
        envVar: "KUBECONFIG",
        jobs: ["do"],
        content: "mine",
        create: async () => {
          throw new Error("KUBECONFIG is already set for do by another credential.");
        },
        remove: async () => {},
        end: async () => {},
      }),
    ).rejects.toThrow(/already set/);
    expect(bao.kv.get("working/board/products/p1/do/KUBECONFIG")).toEqual({ value: "the other one" });
  });

  /* AFK-4005: one variable in two rows, each for its own jobs, on the store's UNIQUE file_path. */
  it("holds a second row of a variable for another job, and leaves the first row's copies as they were", async () => {
    const product = await createProduct(`Bao ${Math.random()}`);
    const owner = { productId: product.id };
    const addRow = (jobs: CredentialJob[], content: string) =>
      addCredential({
        owner,
        ownerName: product.slug,
        envVar: "KUBECONFIG",
        jobs,
        content,
        create: (filePath, change) => createChangingCredential({ owner, envVar: "KUBECONFIG", jobs, filePath }, change),
        remove: removeCredential,
        end: endCredentialChange,
      });
    const at = (job: string) => `working/board/products/${product.id}/${job}/KUBECONFIG`;
    const doRow = await addRow(["do"], "do's kubeconfig\n");
    const opsRow = await addRow(["ops_manager"], "ops manager's kubeconfig\n");
    expect(opsRow.filePath).not.toBe(doRow.filePath);
    expect(bao.kv.get(at("do"))).toEqual({ value: "do's kubeconfig\n" });
    expect(bao.kv.get(at("ops_manager"))).toEqual({ value: "ops manager's kubeconfig\n" });
    // Each session is handed its own job's copy.
    const forDo = await sessionCredentialFiles({ sessionId: "s-4005-do", productId: product.id, clientId: product.clientId, productName: "Shop", job: "do", credentials: [doRow] });
    expect(readFileSync(forDo.KUBECONFIG, "utf8")).toBe("do's kubeconfig\n");
    const forOps = await sessionCredentialFiles({ sessionId: "s-4005-ops", productId: product.id, clientId: product.clientId, productName: "Shop", job: "ops_manager", credentials: [opsRow] });
    expect(readFileSync(forOps.KUBECONFIG, "utf8")).toBe("ops manager's kubeconfig\n");
    // A third row for a job one of them reaches is still refused, before anything is written.
    await expect(addRow(["do", "tech_lead"], "clash")).rejects.toThrow(/KUBECONFIG is already set for do/);
    expect(bao.kv.get(at("do"))).toEqual({ value: "do's kubeconfig\n" });
    expect(bao.kv.has(at("tech_lead"))).toBe(false);
    // Removing either row deletes only its own jobs' copies.
    await discardCredentialContent((await removeCredential(opsRow.id))!);
    expect(bao.kv.has(at("ops_manager"))).toBe(false);
    expect(bao.kv.get(at("do"))).toEqual({ value: "do's kubeconfig\n" });
    expect((await listCredentials(product.id)).map((c) => c.id)).toEqual([doRow.id]);
  });

  it("hands a spawn its file in its own directory, and its own token, read as the session", async () => {
    const row = await add();
    const env = await sessionCredentialFiles({
      sessionId: "s-do",
      productId: "p1",
      clientId: "c9",
      productName: "Acme Shop",
      job: "do",
      credentials: [row],
    });
    expect(env.KUBECONFIG).toBe(path.join(sessionSecretsDir("s-do"), "credentials", "kubeconfig"));
    expect(readFileSync(env.KUBECONFIG, "utf8")).toBe("apiVersion: v1\n");
    expect(statSync(env.KUBECONFIG).mode & 0o777).toBe(0o600);
    expect(env.BAO_ADDR).toBe("http://bao.test");
    // The token is handed by its file, never in the environment (AFK-859).
    expect(env).not.toHaveProperty("BAO_TOKEN");
    expect(env.BAO_TOKEN_FILE).toBe(path.join(sessionSecretsDir("s-do"), "bao-token"));
    expect(statSync(env.BAO_TOKEN_FILE).mode & 0o777).toBe(0o600);
    const token = readFileSync(env.BAO_TOKEN_FILE, "utf8");
    expect(Object.values(env)).not.toContain(token);
    expect(bao.tokens.get(token)).toMatchObject({ kind: "session", product: "p1", client: "c9", job: "do" });
  });

  it("gives a session a token that reads its own job's secret and is refused another job's", async () => {
    await add({ jobs: ["ops_manager"] });
    const env = await sessionCredentialFiles({ sessionId: "s2", productId: "p1", clientId: "c9", productName: "Acme Shop", job: "do", credentials: [] });
    const read = (p: string) => bao.impl(`http://bao.test/v1/working/data/${p}`, { headers: { "X-Vault-Token": readFileSync(env.BAO_TOKEN_FILE, "utf8") } });
    expect((await read("board/products/p1/ops_manager/KUBECONFIG")).status).toBe(403);
  });

  it("fails a spawn whose referenced credential is gone, naming it", async () => {
    const row = await add({ jobs: ["do"] });
    bao.kv.clear();
    await expect(
      sessionCredentialFiles({ sessionId: "s3", productId: "p1", clientId: "c9", productName: "Acme Shop", job: "do", credentials: [row] }),
    ).rejects.toThrow(/Acme Shop's KUBECONFIG credential for .* could not be read from OpenBao/);
  });

  it("a client's credential reaches its products' sessions of that job", async () => {
    const row = await add({ owner: { clientId: "c9" }, jobs: ["do"] });
    expect(row.filePath).toMatch(/^openbao:working\/board\/clients\/c9\/\{job\}\/KUBECONFIG#[0-9a-f]{8}$/);
    const env = await sessionCredentialFiles({ sessionId: "s4", productId: "p1", clientId: "c9", productName: "Acme Shop", job: "do", credentials: [row] });
    expect(readFileSync(env.KUBECONFIG, "utf8")).toBe("apiVersion: v1\n");
  });

  it("replaces every job's copy, follows a change of jobs, and removes them all", async () => {
    const row = await add({ jobs: ["do"] });
    await replaceCredentialContent(row, "new", held(row));
    expect(bao.kv.get("working/board/products/p1/do/KUBECONFIG")).toEqual({ value: "new" });
    await moveCredentialJobs(row, { jobs: ["ops_manager"], todos: [] });
    expect(bao.kv.has("working/board/products/p1/do/KUBECONFIG")).toBe(false);
    expect(bao.kv.get("working/board/products/p1/ops_manager/KUBECONFIG")).toEqual({ value: "new" });
    await discardCredentialContent({ ...row, jobs: ["ops_manager"] });
    expect(bao.kv.size).toBe(0);
  });

  it("keeps a credential naming todos once per todo, where no Do's own token reads it (AFK-1780)", async () => {
    const row = await add({ jobs: ["do"], todos: ["t1"] });
    expect(bao.kv.get("working/board/products/p1/todo-t1/KUBECONFIG")).toEqual({ value: "apiVersion: v1\n" });
    expect(bao.kv.has("working/board/products/p1/do/KUBECONFIG")).toBe(false);
    // The Do on t1 is handed it, read by afk as t1's identity.
    const env = await sessionCredentialFiles({ sessionId: "s-t1", productId: "p1", clientId: "c9", productName: "Acme Shop", job: "do", credentials: [row] });
    expect(readFileSync(env.KUBECONFIG, "utf8")).toBe("apiVersion: v1\n");
    // Another Do's own token, job do, is refused the copy.
    const other = await sessionCredentialFiles({ sessionId: "s-t2", productId: "p1", clientId: "c9", productName: "Acme Shop", job: "do", credentials: [] });
    const read = (p: string) => bao.impl(`http://bao.test/v1/working/data/${p}`, { headers: { "X-Vault-Token": readFileSync(other.BAO_TOKEN_FILE, "utf8") } });
    expect((await read("board/products/p1/todo-t1/KUBECONFIG")).status).toBe(403);
    // Its copies follow its todos, and go with it.
    await replaceCredentialContent(row, "new", held(row));
    await moveCredentialJobs(row, { jobs: ["do"], todos: ["t2"] });
    expect(bao.kv.has("working/board/products/p1/todo-t1/KUBECONFIG")).toBe(false);
    expect(bao.kv.get("working/board/products/p1/todo-t2/KUBECONFIG")).toEqual({ value: "new" });
    await moveCredentialJobs({ ...row, todos: ["t2"] }, { jobs: ["do"], todos: [] });
    expect(bao.kv.get("working/board/products/p1/do/KUBECONFIG")).toEqual({ value: "new" });
    expect(bao.kv.has("working/board/products/p1/todo-t2/KUBECONFIG")).toBe(false);
    await discardCredentialContent({ ...row, todos: [] });
    expect(bao.kv.size).toBe(0);
  });

  describe("a todo's close, on OpenBao paths (AFK-11139)", () => {
    async function named() {
      const product = await createProduct(`Lapse ${Math.random().toString(36).slice(2)}`);
      const a = await createTodo(product.id, "stand it up", BY_HUMAN);
      const b = await createTodo(product.id, "take it down", BY_HUMAN);
      const row = await addCredential({
        owner: { productId: product.id },
        ownerName: product.slug,
        envVar: "REHEARSAL_KEY",
        jobs: ["do"],
        content: "sk-never-shown-11139",
        create: (filePath, change) => createChangingCredential({ owner: { productId: product.id }, envVar: "REHEARSAL_KEY", jobs: ["do"], filePath, todos: [a.id, b.id] }, change),
        remove: async (id) => void (await removeCredential(id)),
        end: endCredentialChange,
      });
      const at = (copy: string) => `working/board/products/${product.id}/${copy}/REHEARSAL_KEY`;
      return { product, a, b, row, at };
    }

    it("removes only the closed todo's copy while an open todo stays, and writes no job's copy", async () => {
      const { a, b, row, at } = await named();
      await setTodoState(BY_PLATFORM, a.id, "closed", "done");
      await lapseClosedTodoCredentials(a);
      expect((await getCredential(row.id))!.todos).toEqual([b.id]);
      expect(bao.kv.has(at(`todo-${a.id}`))).toBe(false);
      expect(bao.kv.get(at(`todo-${b.id}`))).toEqual({ value: "sk-never-shown-11139" });
      expect(bao.kv.has(at("do"))).toBe(false);
    });

    it("retires the row at the last open todo's close, deleting nothing and writing no job's copy", async () => {
      const { product, a, b, row, at } = await named();
      for (const todo of [a, b]) {
        await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
        await lapseClosedTodoCredentials(todo);
      }
      expect(await getCredential(row.id)).toMatchObject({ todos: [b.id], jobs: ["do"], retiredAt: expect.any(String) });
      expect(bao.kv.get(at(`todo-${b.id}`))).toEqual({ value: "sk-never-shown-11139" });
      expect(bao.kv.has(at("do"))).toBe(false);
      // No session of its jobs is handed it, a Do on the reopened todo included.
      await setTodoState(BY_PLATFORM, b.id, "open", "done", null, null, false);
      expect(await credentialsForProductJob(product.id, "do", b.id)).toEqual([]);
      expect(await credentialsForProductJob(product.id, "do")).toEqual([]);
    });

    it("puts the todo back on the row where its copy can't be removed, so no copy is left that no row names", async () => {
      const { a, b, row, at } = await named();
      await setTodoState(BY_PLATFORM, a.id, "closed", "done");
      setOpenBaoFetchForTests(async (input, init) => ((init?.method ?? "GET") === "DELETE" ? new Response(null, { status: 503 }) : bao.impl(input, init)));
      await lapseClosedTodoCredentials(a);
      expect((await getCredential(row.id))!.todos).toEqual([b.id, a.id]);
      expect(bao.kv.has(at(`todo-${a.id}`))).toBe(true);
    });
  });

  describe("a Change reach or a paste meeting the row's own change (AFK-12112)", () => {
    async function named() {
      const product = (await getProduct((await createProduct(`Reach ${Math.random().toString(36).slice(2)}`)).id))!;
      const [a, b, next] = await Promise.all(["stand it up", "take it down", "new work"].map((title) => createTodo(product.id, title, BY_HUMAN)));
      const row = await addCredential({
        owner: { productId: product.id },
        ownerName: product.slug,
        envVar: "REHEARSAL_KEY",
        jobs: ["do"],
        content: "sk-never-shown-12112",
        create: (filePath, change) => createChangingCredential({ owner: { productId: product.id }, envVar: "REHEARSAL_KEY", jobs: ["do"], filePath, todos: [a.id, b.id] }, change),
        remove: async (id) => void (await removeCredential(id)),
        end: endCredentialChange,
      });
      const at = (copy: string) => `working/board/products/${product.id}/${copy}/REHEARSAL_KEY`;
      const close = async (todo: { id: string }) => {
        await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
        await lapseTodoCredentials(todo.id);
      };
      const patch = (body: unknown) =>
        PATCH(new Request(`http://afk/api/products/${product.id}/credentials/${row.id}`, { method: "PATCH", body: JSON.stringify(body) }), {
          params: Promise.resolve({ id: product.id, credentialId: row.id }),
        });
      return { product, a, b, next, row, at, close, patch };
    }
    /** Whether a request to OpenBao writes `copy`'s key. */
    const writes = (input: Parameters<typeof fetch>[0], init: RequestInit | undefined, copy: string) =>
      init?.method === "POST" && String(input).includes(`/${copy}/`);
    /** OpenBao answering 500 to the write of `copy`'s key, after `meanwhile` where given. */
    const failWrite = (copy: string, meanwhile?: () => Promise<unknown>) => failOn((input, init) => writes(input, init, copy), meanwhile);
    /** OpenBao answering 500 to the delete of `copy`'s key, after `meanwhile` where given. */
    const failDelete = (copy: string, meanwhile?: () => Promise<unknown>) =>
      failOn((input, init) => init?.method === "DELETE" && String(input).includes(`/${copy}/`), meanwhile);
    /** OpenBao answering 500 to the first request `match` takes, after `meanwhile` where given. */
    function failOn(match: (input: Parameters<typeof fetch>[0], init: RequestInit | undefined) => boolean, meanwhile?: () => Promise<unknown>) {
      let failed = false;
      setOpenBaoFetchForTests(async (input, init) => {
        if (failed || !match(input, init)) return bao.impl(input, init);
        failed = true;
        await meanwhile?.();
        return new Response(JSON.stringify({ errors: ["boom"] }), { status: 500 });
      });
    }

    it("leaves a retired row retired at its old reach where its Change reach fails at a copy", async () => {
      const { product, a, b, next, row, at, close, patch } = await named();
      await close(a);
      await close(b);
      const retired = (await getCredential(row.id))!;
      expect(retired.retiredAt).not.toBeNull();
      failWrite(`todo-${next.id}`);
      expect((await patch({ todos: [next.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toEqual(retired);
      // The kept copy stays, and the copy the change wrote is gone again.
      expect([bao.kv.get(at(`todo-${b.id}`)), bao.kv.has(at(`todo-${next.id}`))]).toEqual([{ value: "sk-never-shown-12112" }, false]);
      // A reopened todo's Do is still handed nothing.
      await setTodoState(BY_PLATFORM, b.id, "open", "done", null, null, false);
      expect(await credentialsForProductJob(product.id, "do", b.id)).toEqual([]);
    });

    it("settles the row back over a todo's close that lands while the Change reach's copy call fails", async () => {
      const { a, b, next, row, at, close, patch } = await named();
      failWrite(`todo-${next.id}`, () => close(a));
      expect((await patch({ todos: [a.ref, b.ref, next.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ todos: [b.id], retiredAt: null });
      expect([bao.kv.has(at(`todo-${b.id}`)), bao.kv.has(at(`todo-${next.id}`))]).toEqual([true, false]);
    });

    it("takes a new first todo whose copy was never written off the row a close moved (AFK-12590)", async () => {
      const { a, b, next, row, at, close, patch } = await named();
      failWrite(`todo-${next.id}`, () => close(a));
      expect((await patch({ todos: [next.ref, a.ref, b.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ todos: [b.id], retiredAt: null });
      expect([bao.kv.has(at(`todo-${b.id}`)), bao.kv.has(at(`todo-${next.id}`))]).toEqual([true, false]);
    });

    it("removes the added copy it wrote where a second added copy's write fails", async () => {
      const { product, a, b, next, row, at, close, patch } = await named();
      const more = await createTodo(product.id, "more work", BY_HUMAN);
      failWrite(`todo-${more.id}`, () => close(a));
      expect((await patch({ todos: [next.ref, more.ref, a.ref, b.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ todos: [b.id], retiredAt: null });
      expect([at(`todo-${next.id}`), at(`todo-${more.id}`)].filter((k) => bao.kv.has(k))).toEqual([]);
      expect(bao.kv.has(at(`todo-${b.id}`))).toBe(true);
    });

    it("keeps a todo closed in the window off the row, though its close never met it", async () => {
      const { a, b, next, row, at, patch } = await named();
      failWrite(`todo-${next.id}`, () => setTodoState(BY_PLATFORM, a.id, "closed", "done"));
      expect((await patch({ todos: [b.ref, next.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ todos: [b.id], retiredAt: null });
      expect([at(`todo-${a.id}`), at(`todo-${next.id}`)].filter((k) => bao.kv.has(k))).toEqual([]);
    });

    it("drops a todo whose copy the change deleted before a later delete failed", async () => {
      const { a, b, next, row, at, patch } = await named();
      failDelete(`todo-${b.id}`);
      expect((await patch({ todos: [next.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ todos: [b.id], retiredAt: null });
      expect([bao.kv.has(at(`todo-${a.id}`)), bao.kv.has(at(`todo-${b.id}`)), bao.kv.has(at(`todo-${next.id}`))]).toEqual([false, true, false]);
    });

    it("refuses another change while the failing one's copies follow, and settles the failing one back (AFK-12591)", async () => {
      const { a, b, next, row, at, patch } = await named();
      failWrite(`todo-${next.id}`, async () => expect((await patch({ todos: [next.ref, b.ref] })).status).toBe(409));
      expect((await patch({ todos: [next.ref, a.ref, b.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ todos: [a.id, b.id], retiredAt: null });
      expect((await getCredential(row.id))!.change).toBeUndefined();
      expect([bao.kv.has(at(`todo-${a.id}`)), bao.kv.has(at(`todo-${b.id}`)), bao.kv.has(at(`todo-${next.id}`))]).toEqual([true, true, false]);
    });

    async function wide() {
      const product = (await getProduct((await createProduct(`Wide ${Math.random().toString(36).slice(2)}`)).id))!;
      const t = await createTodo(product.id, "the one todo", BY_HUMAN);
      const row = await addCredential({
        owner: { productId: product.id },
        ownerName: product.slug,
        envVar: "REHEARSAL_KEY",
        jobs: ["do"],
        content: "sk-never-shown-12590",
        create: (filePath, change) => createChangingCredential({ owner: { productId: product.id }, envVar: "REHEARSAL_KEY", jobs: ["do"], filePath }, change),
        remove: async (id) => void (await removeCredential(id)),
        end: endCredentialChange,
      });
      const at = (copy: string) => `working/board/products/${product.id}/${copy}/REHEARSAL_KEY`;
      const patch = (body: unknown) =>
        PATCH(new Request(`http://afk/api/products/${product.id}/credentials/${row.id}`, { method: "PATCH", body: JSON.stringify(body) }), {
          params: Promise.resolve({ id: product.id, credentialId: row.id }),
        });
      return { product, t, row, at, patch };
    }

    it("settles wide again where the job copy's delete fails as the key's one todo closes", async () => {
      const { t, row, at, patch } = await wide();
      failDelete("do", async () => {
        await setTodoState(BY_PLATFORM, t.id, "closed", "done");
        await lapseTodoCredentials(t.id);
      });
      expect((await patch({ todos: [t.ref] })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ jobs: ["do"], todos: [], retiredAt: null });
      expect([bao.kv.get(at("do")), bao.kv.has(at(`todo-${t.id}`))]).toEqual([{ value: "sk-never-shown-12590" }, false]);
    });

    it("refuses a row of its variable made meanwhile, and settles wide again on its own copy (AFK-12591)", async () => {
      const { product, t, row, at, patch } = await wide();
      let made: unknown;
      failDelete("do", async () => {
        await setTodoState(BY_PLATFORM, t.id, "closed", "done");
        await lapseTodoCredentials(t.id);
        made = await addCredential({
          owner: { productId: product.id },
          ownerName: product.slug,
          envVar: "REHEARSAL_KEY",
          jobs: ["do"],
          content: "sk-made-meanwhile-12590",
          create: (filePath, change) => createChangingCredential({ owner: { productId: product.id }, envVar: "REHEARSAL_KEY", jobs: ["do"], filePath }, change),
          remove: async (id) => void (await removeCredential(id)),
          end: endCredentialChange,
        }).catch((e: Error) => e.message);
      });
      expect((await patch({ todos: [t.ref] })).status).toBe(409);
      expect(made).toBe(variableChanging("REHEARSAL_KEY"));
      expect(await getCredential(row.id)).toMatchObject({ jobs: ["do"], todos: [], retiredAt: null });
      expect(bao.kv.get(at("do"))).toEqual({ value: "sk-never-shown-12590" });
      expect((await credentialsForProductJob(product.id, "do")).map((c) => c.id)).toEqual([row.id]);
    });

    it("retires a wide row whose only job copy the change deleted, so no Do is handed a key that isn't there", async () => {
      const { product, t, row, at, patch } = await wide();
      failWrite(`todo-${t.id}`);
      expect((await patch({ todos: [t.ref], content: "sk-new-12590" })).status).toBe(409);
      expect(await getCredential(row.id)).toMatchObject({ jobs: ["do"], todos: [], retiredAt: expect.any(String) });
      expect([bao.kv.has(at("do")), bao.kv.has(at(`todo-${t.id}`))]).toEqual([false, false]);
      expect(await credentialsForProductJob(product.id, "do")).toEqual([]);
      // Its path stays its own until a person removes it or changes its reach again.
      const refused = await createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], "openbao:elsewhere").catch((e: Error) => e);
      expect(String(refused)).toMatch(/retired row for do/);
    });

    it("refuses a Change reach made as a paste's key is written, and the paste revives the row it matched (AFK-12591)", async () => {
      const { product, a, b, next, row, at, close, patch } = await named();
      await close(a);
      await close(b);
      let changed = false;
      setOpenBaoFetchForTests(async (input, init) => {
        if (!changed && writes(input, init, `todo-${b.id}`)) {
          changed = true;
          expect((await patch({ todos: [next.ref] })).status).toBe(409);
        }
        return bao.impl(input, init);
      });
      await storeKey(product, { name: "REHEARSAL_KEY", scope: "product", jobs: ["do"], todos: [b.ref] }, "sk-pasted-12112", { by: { person: null } });
      expect(changed).toBe(true);
      expect(await getCredential(row.id)).toMatchObject({ jobs: ["do"], todos: [b.id], retiredAt: null });
      expect(bao.kv.get(at(`todo-${b.id}`))).toEqual({ value: "sk-pasted-12112" });
      expect(bao.kv.has(at(`todo-${next.id}`))).toBe(false);
    });
  });

  describe("a write a restart cuts, finished by the tick (AFK-12591)", () => {
    async function keyed(over: { todos?: "both" | "none"; client?: boolean } = {}) {
      const product = (await getProduct((await createProduct(`Cut ${Math.random().toString(36).slice(2)}`)).id))!;
      const [a, b] = await Promise.all(["stand it up", "take it down"].map((title) => createTodo(product.id, title, BY_HUMAN)));
      const todos = over.todos === "none" ? [] : [a.id, b.id];
      const row = await addCredential({
        owner: { productId: product.id },
        ownerName: product.slug,
        envVar: "REHEARSAL_KEY",
        jobs: ["do"],
        content: "sk-never-shown-12591",
        create: (filePath, change) => createChangingCredential({ owner: { productId: product.id }, envVar: "REHEARSAL_KEY", jobs: ["do"], filePath, todos }, change),
        remove: async (id) => void (await removeCredential(id)),
        end: endCredentialChange,
      });
      const at = (copy: string) => `working/board/products/${product.id}/${copy}/REHEARSAL_KEY`;
      const params = { params: Promise.resolve({ id: product.id, credentialId: row.id }) };
      const url = `http://afk/api/products/${product.id}/credentials/${row.id}`;
      const patch = (body: unknown) => PATCH(new Request(url, { method: "PATCH", body: JSON.stringify(body) }), params);
      const remove = () => DELETE(new Request(url, { method: "DELETE" }), params);
      const add = (body: unknown) =>
        POST(new Request(`http://afk/api/products/${product.id}/credentials`, { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: product.id }) });
      /** The copies under the product as the fake holds them, by segment, a staged one as `change-…`. */
      const copies = () =>
        Object.fromEntries(
          [...bao.kv]
            .filter(([k]) => k.startsWith(`working/board/products/${product.id}/`))
            .map(([k, v]) => [k.split("/")[4].replace(/^change-.*/, "change-…").replace(a.id, "a").replace(b.id, "b"), v.value]),
        );
      return { product, a, b, row, at, patch, remove, add, copies };
    }
    /**
     * OpenBao never answering the first request `match` matches, as a hub
     * that stopped mid-call never hears it: the write in flight is cut
     * there. Resolves once it is, with OpenBao answering again for the tick.
     */
    function cutAt(match: (url: string, method: string) => boolean): Promise<void> {
      return new Promise((cut) =>
        setOpenBaoFetchForTests(async (input, init) => {
          if (!match(String(input), init?.method ?? "GET")) return bao.impl(input, init);
          setOpenBaoFetchForTests(bao.impl);
          cut();
          return new Promise<Response>(() => {});
        }),
      );
    }
    /** Runs `act` once, inside the first OpenBao call `match` picks, before that call goes on; the getter reads what it answered. */
    function onceAt(match: (url: string, method: string) => boolean, act: () => Promise<Response>): () => Response | undefined {
      let answered: Response | undefined;
      let ran = false;
      setOpenBaoFetchForTests(async (input, init) => {
        if (ran || !match(String(input), init?.method ?? "GET")) return bao.impl(input, init);
        ran = true;
        answered = await act();
        return bao.impl(input, init);
      });
      return () => answered;
    }
    /** The tick, with every write taken a moment ago past its bound. */
    const tick = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return finishCutChanges(0);
    };
    // Each tick reads every record on the board, so a case leaves none behind, a write it cut on purpose included.
    afterEach(async () => {
      setOpenBaoFetchForTests(bao.impl);
      await tick();
    });

    it("leaves a write inside its bound alone, as one still running", async () => {
      const { a, b, patch, row, copies } = await keyed();
      const cut = cutAt((url, method) => method === "DELETE" && url.includes("/todo-"));
      void patch({ todos: [] });
      await cut;
      expect(await finishCutChanges()).toBe(0);
      expect((await getCredential(row.id))!.change?.what).toEqual({ kind: "move", from: { jobs: ["do"], todos: [a.id, b.id], retiredAt: null } });
      expect(copies()).toEqual({ do: "sk-never-shown-12591", "todo-a": "sk-never-shown-12591", "todo-b": "sk-never-shown-12591" });
    });

    it("finishes a narrowing cut before its copy work: the todo's copy written, the job's gone", async () => {
      const { a, patch, row, copies } = await keyed({ todos: "none" });
      const cut = cutAt((url, method) => method === "GET" && url.includes("/do/"));
      void patch({ todos: [a.id] });
      await cut;
      expect(copies()).toEqual({ do: "sk-never-shown-12591" });
      expect(await tick()).toBe(1);
      expect(copies()).toEqual({ "todo-a": "sk-never-shown-12591" });
      const after = (await getCredential(row.id))!;
      expect(after).toMatchObject({ todos: [a.id], retiredAt: null });
      expect(after.change).toBeUndefined();
    });

    it("leaves a cut write whose finish fails for a later tick, which finishes it", async () => {
      const { a, patch, row, copies } = await keyed({ todos: "none" });
      const cut = cutAt((url, method) => method === "GET" && url.includes("/do/"));
      void patch({ todos: [a.id] });
      await cut;
      setOpenBaoFetchForTests(async (input, init) =>
        String(input).includes("/todo-") && init?.method === "POST" ? new Response(JSON.stringify({ errors: ["boom"] }), { status: 500 }) : bao.impl(input, init),
      );
      expect(await tick()).toBe(0);
      expect((await getCredential(row.id))!.change?.what.kind).toBe("move");
      expect(copies()).toEqual({ do: "sk-never-shown-12591" });
      setOpenBaoFetchForTests(bao.impl);
      expect(await tick()).toBe(1);
      expect(copies()).toEqual({ "todo-a": "sk-never-shown-12591" });
    });

    it("finishes a widening cut after its first write: the job's copy kept, the todos' gone", async () => {
      const { patch, row, copies } = await keyed();
      const cut = cutAt((url, method) => method === "DELETE" && url.includes("/todo-"));
      void patch({ todos: [] });
      await cut;
      expect(copies()).toEqual({ do: "sk-never-shown-12591", "todo-a": "sk-never-shown-12591", "todo-b": "sk-never-shown-12591" });
      expect(await tick()).toBe(1);
      expect(copies()).toEqual({ do: "sk-never-shown-12591" });
      expect(await getCredential(row.id)).toMatchObject({ jobs: ["do"], todos: [] });
    });

    it("finishes a change with new content from its staged copy: no copy keeps the key it replaced", async () => {
      const { a, patch, copies } = await keyed({ todos: "none" });
      const cut = cutAt((url, method) => method === "POST" && url.includes("/todo-"));
      void patch({ todos: [a.id], content: "sk-replaced-12591" });
      await cut;
      expect(copies()).toEqual({ "change-…": "sk-replaced-12591" });
      expect(await tick()).toBe(1);
      expect(copies()).toEqual({ "todo-a": "sk-replaced-12591" });
    });

    it("finishes a Replace file cut between its copies, overwriting the one still holding the old key", async () => {
      const { patch, copies } = await keyed();
      let writes = 0;
      const cut = cutAt((url, method) => method === "POST" && url.includes("/todo-") && writes++ === 1);
      void patch({ content: "sk-replaced-12591" });
      await cut;
      expect(Object.values(copies()).sort()).toEqual(["sk-never-shown-12591", "sk-replaced-12591", "sk-replaced-12591"]);
      expect(await tick()).toBe(1);
      expect(copies()).toEqual({ "todo-a": "sk-replaced-12591", "todo-b": "sk-replaced-12591" });
    });

    it("finishes an add cut before its copies, from its staged copy", async () => {
      const { add, product, copies } = await keyed();
      const cut = cutAt((url, method) => method === "POST" && url.includes("/ops_manager/"));
      void add({ envVar: "SECOND_KEY", jobs: ["ops_manager"], content: "sk-added-12591" });
      await cut;
      expect(await tick()).toBe(1);
      expect(copies()).toMatchObject({ ops_manager: "sk-added-12591" });
      expect(Object.keys(copies())).not.toContain("change-…");
      expect((await listCredentials(product.id)).find((c) => c.envVar === "SECOND_KEY")?.change).toBeUndefined();
    });

    it("keeps a cut Remove's row from every spawn until the tick removes its copies and the row", async () => {
      const { product, b, row, remove, copies } = await keyed();
      const cut = cutAt((url, method) => method === "DELETE" && url.includes("/todo-"));
      void remove();
      await cut;
      expect(await getCredential(row.id)).toMatchObject({ retiredAt: expect.any(String) });
      expect(await credentialsForProductJob(product.id, "do", b.id)).toEqual([]);
      expect(await tick()).toBe(1);
      expect(await getCredential(row.id)).toBeNull();
      expect(copies()).toEqual({});
    });

    it("finishes a client's change of jobs cut before its copy work", async () => {
      const client = await createClient(`Cut ${Math.random()}`);
      const row = await addCredential({
        owner: { clientId: client.id },
        ownerName: client.name,
        envVar: "CLIENT_KEY",
        jobs: ["do"],
        content: "sk-client-12591",
        create: (filePath, change) => createChangingCredential({ owner: { clientId: client.id }, envVar: "CLIENT_KEY", jobs: ["do"], filePath }, change),
        remove: async (id) => void (await removeCredential(id)),
        end: endCredentialChange,
      });
      const at = (job: string) => `working/board/clients/${client.id}/${job}/CLIENT_KEY`;
      const cut = cutAt((url, method) => method === "GET" && url.includes("/do/"));
      void PATCH_CLIENT(new Request(`http://afk/api/clients/${client.id}/credentials/${row.id}`, { method: "PATCH", body: JSON.stringify({ jobs: ["ops_manager"] }) }), {
        params: Promise.resolve({ id: client.id, credentialId: row.id }),
      });
      await cut;
      expect(await getCredential(row.id)).toMatchObject({ jobs: ["ops_manager"], change: { what: { kind: "move" } } });
      expect(await tick()).toBe(1);
      expect([bao.kv.get(at("ops_manager")), bao.kv.has(at("do"))]).toEqual([{ value: "sk-client-12591" }, false]);
      expect((await getCredential(row.id))!.change).toBeUndefined();
    });

    it("refuses a second change made from inside the first's copy call, and the first leaves every copy its row names (AFK-12637)", async () => {
      const { a, row, patch, copies } = await keyed({ todos: "none" });
      const second = onceAt((url, method) => method === "POST" && url.includes("/todo-"), () => patch({ todos: [] }));
      expect((await patch({ todos: [a.id] })).status).toBe(200);
      expect(second()?.status).toBe(409);
      expect(((await second()!.json()) as { error: string }).error).toMatch(/REHEARSAL_KEY's row changed while this change was made, so nothing was changed/);
      expect(await getCredential(row.id)).toMatchObject({ todos: [a.id] });
      expect(copies()).toEqual({ "todo-a": "sk-never-shown-12591" });
    });

    it("refuses an add of the variable racing the tick's finish, which then lands with its key kept", async () => {
      const { a, add, patch, product, at, copies } = await keyed({ todos: "none" });
      const other = { envVar: "REHEARSAL_KEY", jobs: ["ops_manager"], content: "sk-other-12591" };
      const cut = cutAt((url, method) => method === "GET" && url.includes("/do/"));
      void patch({ todos: [a.id] });
      await cut;
      const racing = onceAt((url, method) => method === "DELETE" && url.includes("/do/"), () => add(other));
      expect(await tick()).toBe(1);
      expect(racing()?.status).toBe(409);
      expect(((await racing()!.json()) as { error: string }).error).toBe(variableChanging("REHEARSAL_KEY"));
      expect(copies()).toEqual({ "todo-a": "sk-never-shown-12591" });
      expect((await add(other)).status).toBe(201);
      expect(bao.kv.get(at("ops_manager"))).toEqual({ value: "sk-other-12591" });
      expect((await listCredentials(product.id)).every((c) => !c.change)).toBe(true);
    });
  });

  describe("narrowing a credential to todos with new content (AFK-2102)", () => {
    const wide = "working/board/products/p1/do/KUBECONFIG";
    const narrow = "working/board/products/p1/todo-t1/KUBECONFIG";
    /** The row as a store would keep it, narrowed and put back through move, failing where it is told to. */
    function rowStore(row: Credential, refuse?: (todos?: string[]) => boolean) {
      const calls: (string[] | undefined)[] = [];
      let current = row;
      const move = async (_from: CredentialReach, to: CredentialReach) => {
        calls.push(to.todos);
        if (refuse?.(to.todos)) throw new Error("No todo AFK-0 on this product.");
        return { moved: (current = { ...current, ...to }) };
      };
      // Every todo open, as no store holds them.
      const settle = async (failed: FailedReach) => {
        const to = settledReach(current, failed, () => true);
        const retiredAt = to.retired === false ? null : to.retired === true ? "now" : to.retired;
        current = { ...current, jobs: to.jobs, todos: to.todos, retiredAt };
        return { row: current, others: [] };
      };
      return { move, settle, end: async () => {}, calls, row: () => current };
    }
    /** OpenBao failing every request `fail` matches, as an error mid-move would. */
    function failing(fail: (url: string, method: string) => boolean) {
      setOpenBaoFetchForTests(async (input, init) =>
        fail(String(input), init?.method ?? "GET") ? new Response(JSON.stringify({ errors: ["boom"] }), { status: 500 }) : bao.impl(input, init),
      );
    }
    /** No copy a job's token reads holds the new key: the finding's whole point. */
    const noJobCopyHolds = (value: string) =>
      expect([...bao.kv].filter(([k, v]) => !k.includes("/todo-") && v.value === value)).toEqual([]);

    it("removes the job copy before the key is written, and writes it only into the todo's", async () => {
      const row = await add({ jobs: ["do"] });
      const store = rowStore(row);
      const after = await narrowCredential({ credential: row, jobs: ["do"], todos: ["t1"], content: "new", move: store.move, settle: store.settle, end: store.end });
      expect(after.todos).toEqual(["t1"]);
      expect(bao.kv.has(wide)).toBe(false);
      expect(bao.kv.get(narrow)).toEqual({ value: "new" });
    });

    it("writes nothing when the row refuses the todos, and leaves the job copy as it was", async () => {
      const row = await add({ jobs: ["do"] });
      const store = rowStore(row, (todos) => !!todos?.length);
      await expect(narrowCredential({ credential: row, jobs: ["do"], todos: ["AFK-0"], content: "new", move: store.move, settle: store.settle, end: store.end })).rejects.toThrow(/No todo/);
      expect(bao.kv.get(wide)).toEqual({ value: "apiVersion: v1\n" });
      expect(bao.kv.has(narrow)).toBe(false);
      noJobCopyHolds("new");
    });

    it("puts the row back and leaves no new key anywhere when removing the job copy fails", async () => {
      const row = await add({ jobs: ["do"] });
      const store = rowStore(row);
      failing((url, method) => method === "DELETE" && url.includes("/do/"));
      await expect(narrowCredential({ credential: row, jobs: ["do"], todos: ["t1"], content: "new", move: store.move, settle: store.settle, end: store.end })).rejects.toThrow();
      expect(store.row().todos).toEqual([]);
      expect(bao.kv.get(wide)).toEqual({ value: "apiVersion: v1\n" });
      expect(bao.kv.has(narrow)).toBe(false);
      noJobCopyHolds("new");
    });

    it("puts the row back and removes the todo copy when writing the key fails, never rewriting the job copy", async () => {
      const row = await add({ jobs: ["do"] });
      const store = rowStore(row);
      failing((url, method) => method === "POST" && url.includes("/todo-t2/"));
      await expect(
        narrowCredential({ credential: row, jobs: ["do"], todos: ["t1", "t2"], content: "new", move: store.move, settle: store.settle, end: store.end }),
      ).rejects.toThrow();
      expect(store.calls).toEqual([["t1", "t2"]]);
      expect(bao.kv.has(narrow)).toBe(false);
      // The job copy went before the write: it stays gone, and the row, back as it was, is retired with it (AFK-12590) until the key is saved again.
      expect(store.row()).toMatchObject({ jobs: ["do"], todos: [], retiredAt: "now" });
      expect(bao.kv.has(wide)).toBe(false);
      noJobCopyHolds("new");
    });

    it("never carries the key in its refusal", async () => {
      const row = await add({ jobs: ["do"] });
      failing((url, method) => method === "POST" && url.includes("/todo-"));
      const store = rowStore(row);
      const err = await narrowCredential({ credential: row, jobs: ["do"], todos: ["t1"], content: "sk-the-key", move: store.move, settle: store.settle, end: store.end }).catch((e: Error) => e);
      expect(String((err as Error).message)).not.toContain("sk-the-key");
    });
  });

  it("reads a value for afk itself as a session of the job would (the alert poll)", async () => {
    const row = await add({ envVar: "GRAFANA_API_TOKEN", jobs: ["ops_manager"] });
    await expect(readCredentialValuesAsJob([row], { productId: "p1", clientId: "c9", job: "ops_manager" })).resolves.toEqual({
      GRAFANA_API_TOKEN: "apiVersion: v1",
    });
  });

  it("renews a session's token while it lives, and revokes it and removes its directory once it is over", async () => {
    const env = await sessionCredentialFiles({ sessionId: "s5", productId: "p1", clientId: "c9", productName: "D", job: "do", credentials: [] });
    const token = readFileSync(env.BAO_TOKEN_FILE, "utf8");
    expect(await renewSessionToken("s5")).toBe(true);
    await endSessionSecrets("s5");
    expect(bao.tokens.has(token)).toBe(false);
    expect(existsSync(sessionSecretsDir("s5"))).toBe(false);
  });

  it("revokes the last spawn's token when the session is spawned again", async () => {
    const spawn = async () => {
      const env = await sessionCredentialFiles({ sessionId: "s6", productId: "p1", clientId: "c9", productName: "D", job: "do", credentials: [] });
      return readFileSync(env.BAO_TOKEN_FILE, "utf8");
    };
    const first = await spawn();
    const second = await spawn();
    expect(bao.tokens.has(first)).toBe(false);
    expect(bao.tokens.has(second)).toBe(true);
  });
});

describe("afk's own secrets", () => {
  const account = (tokenPath: string): Account =>
    ({ id: "a1", name: "Personal", provider: "subscription", tokenPath, providerSettings: {}, modelMap: {}, isDefault: true, tokenRefusedAt: null, createdAt: "" }) as Account;

  it("stores an account's token in afk/ and hands it to a spawn from memory", async () => {
    await startAfkOwnSecrets(config);
    const ref = await storeNewToken("Personal", "sk-ant-oat-1");
    expect(ref).toBe("openbao:afk/accounts/personal");
    expect(await storeNewToken("Personal", "sk-ant-oat-2")).toBe("openbao:afk/accounts/personal-2");
    expect(await accountEnv(account(ref))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-1", ...FIRST_PARTY_PINS });
    await replaceTokenAt(ref, "sk-ant-oat-3");
    expect(await accountEnv(account(ref))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-3", ...FIRST_PARTY_PINS });
  });

  it("a token stored or replaced through one copy of the module reaches a spawn through another, with no restart (AFK-1982)", async () => {
    // The board bundles this module more than once in one process: the
    // accounts route writes through its copy, the ready sweep spawns through
    // the one it booted with.
    bao.kv.set("afk/accounts/work", { token: "sk-work" });
    await startAfkOwnSecrets(config);
    vi.resetModules();
    const route = await import("./account-token");
    expect(route.accountEnv).not.toBe(accountEnv);
    const ref = await route.storeNewToken("Added later", "sk-ant-oat-new");
    expect(await accountEnv(account(ref))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-new", ...FIRST_PARTY_PINS });
    await route.replaceTokenAt("openbao:afk/accounts/work", "sk-work-2");
    expect(await accountEnv(account("openbao:afk/accounts/work"))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-work-2", ...FIRST_PARTY_PINS });
    await expect(route.storeNewToken("Added later", "x")).resolves.toBe("openbao:afk/accounts/added-later-2");
  });

  it("loads what is already there at boot", async () => {
    bao.kv.set("afk/accounts/work", { token: "sk-work" });
    await startAfkOwnSecrets(config);
    expect(await accountEnv(account("openbao:afk/accounts/work"))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-work", ...FIRST_PARTY_PINS });
  });

  it("says OpenBao is sealed, rather than that the token is missing, until they are loaded", async () => {
    setOpenBaoFetchForTests(async () => new Response(JSON.stringify({ errors: ["Vault is sealed"] }), { status: 503 }));
    await expect(accountEnv(account("openbao:afk/accounts/work"))).rejects.toThrow(/OpenBao at http:\/\/bao.test is sealed or unreachable/);
    await expect(afkOwnReady(50, config)).rejects.toThrow(/sealed or unreachable/);
  });

  it("a turn-end call in the seconds after boot waits for the load rather than failing (found by AFK-715)", async () => {
    bao.kv.set("afk/accounts/work", { token: "sk-work" });
    const { minimalEnvReady } = await import("./shell-env");
    const env = minimalEnvReady(account("openbao:afk/accounts/work"));
    void startAfkOwnSecrets(config);
    expect((await env).CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-work");
  });

  it("a tier's reseed clears every copy under its own scope, and nothing outside it (AFK-946)", async () => {
    const tier = { ...config, scope: "dev-2351" };
    const tierBao = fakeBao(readFileSync(config.key + ".pub", "utf8"), "dev-2351");
    setOpenBaoConfigForTests(tier);
    setOpenBaoFetchForTests(tierBao.impl);
    for (const k of ["products/p1/do/A", "products/p1/ops_manager/A", "products/p2/do/B", "clients/c1/do/C"]) tierBao.kv.set(`working/dev-2351/${k}`, { value: "x" });
    tierBao.kv.set("working/board/products/p9/do/A", { value: "real" });
    tierBao.kv.set("working/dev-2471/products/p1/do/A", { value: "another tier" });
    expect(await clearWorkingScope(tier, "2351")).toBe(4);
    expect([...tierBao.kv.keys()].sort()).toEqual(["working/board/products/p9/do/A", "working/dev-2471/products/p1/do/A"]);
    expect(await clearWorkingScope(tier, "2351")).toBe(0);
  });

  it("a tier's reseed clears its own scope's delivery copies, and none of the board's or another tier's (AFK-1012)", async () => {
    const tier = { ...config, scope: "dev-2351" };
    const tierBao = fakeBao(readFileSync(config.key + ".pub", "utf8"), "dev-2351");
    setOpenBaoConfigForTests(tier);
    setOpenBaoFetchForTests(tierBao.impl);
    for (const k of ["c1/asc-key", "c1/till-distribution", "c2/bundle-key"]) tierBao.kv.set(`delivery/dev-2351/clients/${k}`, { value: "x" });
    tierBao.kv.set("working/dev-2351/products/p1/do/A", { value: "x" });
    tierBao.kv.set("delivery/board/clients/c9/till-distribution", { value: "real" });
    tierBao.kv.set("delivery/dev-2471/clients/c1/asc-key", { value: "another tier" });
    tierBao.kv.set("delivery/build/zot-push", { value: "lander" });
    expect(await clearDeliveryScope(tier, "2351")).toBe(3);
    expect([...tierBao.kv.keys()].sort()).toEqual([
      "delivery/board/clients/c9/till-distribution",
      "delivery/build/zot-push",
      "delivery/dev-2471/clients/c1/asc-key",
      "working/dev-2351/products/p1/do/A",
    ]);
    expect(await clearDeliveryScope(tier, "2351")).toBe(0);
  });

  it("refuses, before any request, any scope but this port's tier's: the real board's above all", async () => {
    bao.kv.set("working/board/products/p1/do/KUBECONFIG", { value: "real" });
    bao.kv.set("delivery/board/clients/c1/till-distribution", { value: "real" });
    let requests = 0;
    setOpenBaoFetchForTests(async (...args) => (requests++, bao.impl(...args)));
    await expect(clearWorkingScope(config, "2351")).rejects.toThrow(/refusing to clear scope board/);
    await expect(clearWorkingScope({ ...config, scope: "dev-2471" }, "2351")).rejects.toThrow(/refusing/);
    await expect(clearWorkingScope({ ...config, scope: "dev-2351" }, undefined)).rejects.toThrow(/refusing/);
    await expect(clearWorkingScope({ ...config, scope: "dev-" }, "")).rejects.toThrow(/refusing/);
    await expect(clearDeliveryScope(config, "2351")).rejects.toThrow(/refusing to clear scope board/);
    await expect(clearDeliveryScope({ ...config, scope: "dev-2471" }, "2351")).rejects.toThrow(/refusing/);
    await expect(clearDeliveryScope({ ...config, scope: "dev-2351" }, undefined)).rejects.toThrow(/refusing/);
    await expect(clearDeliveryScope(null, "2351")).rejects.toThrow(/not on OpenBao/);
    expect(requests).toBe(0);
    expect(bao.kv.has("working/board/products/p1/do/KUBECONFIG")).toBe(true);
    expect(bao.kv.has("delivery/board/clients/c1/till-distribution")).toBe(true);
  });

  it("a tier holds none of afk's own: its accounts stay files", () => {
    expect(holdsAfkOwn({ ...config, scope: "dev-2351" })).toBe(false);
    expect(holdsAfkOwn(config)).toBe(true);
  });
});

/* AFK-10249: a board that kept its secrets in files becomes the real board, and every secret it held reads as before. */
describe("the move into OpenBao of a board kept in files", () => {
  it("moves accounts, connections, delivery secrets, credentials and afk's own files, repoints what names each, and records the files it left", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-move-"));
    const file = (name: string, text: string) => (writeFileSync(path.join(dir, name), text, { mode: 0o600 }), path.join(dir, name));
    const client = await createClient(`Moving ${Math.random()}`);
    const product = await createProduct(`Moving ${Math.random()}`, { clientId: client.id });
    const account = await createAccount(`Moving ${Math.random()}`, file("moving.token", "sk-ant-oat-moving\n"), { provider: "subscription" });
    const connectionFile = file("connection.json", JSON.stringify({ token: "glpat-bogus" }));
    const connectionId = crypto.randomUUID();
    await putConnection({ id: connectionId, clientId: client.id, tool: "jira", kind: "tracker", reach: "acme.atlassian.net", place: "acme.atlassian.net", public: false, identity: { kind: "service", name: "afk" }, credentialRef: connectionFile, lapsesAt: null } as never);
    const deliveryFile = path.join(SECRETS_DIR, "delivery", client.id, "registry.json");
    mkdirSync(path.dirname(deliveryFile), { recursive: true });
    writeFileSync(deliveryFile, JSON.stringify({ token: "bogus-registry" }), { mode: 0o600 });
    await putDeliveryTarget(product.id, "stg", { kind: "kubernetes", credential: deliveryFile } as never);
    const credential = await createCredential({ productId: product.id }, "KUBECONFIG", ["do"], file("kubeconfig", "apiVersion: v1\n"));
    const siem = path.join(SECRETS_DIR, "metrics", `moving-${client.id}.json`);
    mkdirSync(path.dirname(siem), { recursive: true });
    writeFileSync(siem, JSON.stringify({ value: "bogus-metrics" }), { mode: 0o600 });
    try {
      await startAfkOwnSecrets(config);
      await moveFilesIn(config);

      const moved = (await getAccount(account.id))!;
      expect(moved.tokenPath).toMatch(/^openbao:afk\/accounts\//);
      expect(await accountEnv(moved)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-moving", ...FIRST_PARTY_PINS });
      const connection = (await getConnection(connectionId))!;
      expect(connection.credentialRef).toBe(`openbao:afk/connections/${client.id}/${connectionId}`);
      expect(await readConnectionCredential(connection.credentialRef)).toEqual({ token: "glpat-bogus" });
      const ref = `openbao:delivery/board/clients/${client.id}/registry`;
      expect(deliverySecretRef(client.id, "registry")).toBe(ref);
      expect(await readDeliverySecret(ref)).toEqual({ token: "bogus-registry" });
      expect((await getDeliveryTarget(product.id, "stg"))!.spec).toMatchObject({ credential: ref });
      expect((await listCredentials(product.id)).find((c) => c.id === credential.id)!.filePath).toMatch(/^openbao:working\/board\/products\//);
      expect(bao.kv.get(`working/board/products/${product.id}/do/KUBECONFIG`)).toEqual({ value: "apiVersion: v1\n" });
      expect(bao.kv.get(`afk/metrics/moving-${client.id}`)).toEqual({ value: "bogus-metrics" });

      // The files stay, a person's to delete, and the record names each, renamed into place with nothing left beside it.
      const record = JSON.parse(readFileSync(movedRecordFile(), "utf8")) as { at: string; files: string[]; failed: string[] };
      expect(readdirSync(SECRETS_DIR).filter((f) => f.startsWith("openbao-moved.json."))).toEqual([]);
      for (const f of [account.tokenPath, connectionFile, deliveryFile, credential.filePath, siem]) {
        expect(existsSync(f)).toBe(true);
        expect(record.files).toContain(f);
      }
      for (const f of [account.tokenPath, connectionFile, deliveryFile, credential.filePath, siem]) expect(record.failed).not.toContain(f);

      // Again, as the next boot runs it: nothing more moves, and the record keeps what it named.
      await moveFilesIn(config);
      expect((await getConnection(connectionId))!.credentialRef).toBe(connection.credentialRef);
      expect((JSON.parse(readFileSync(movedRecordFile(), "utf8")) as { files: string[] }).files).toEqual(expect.arrayContaining([connectionFile, deliveryFile]));
    } finally {
      rmSync(path.join(SECRETS_DIR, "delivery", client.id), { recursive: true, force: true });
      rmSync(siem, { force: true });
    }
  });

  it("records a secret it could not move, and still moves the rest", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-move-"));
    const client = await createClient(`Moving ${Math.random()}`);
    const deliveryFile = path.join(SECRETS_DIR, "delivery", client.id, "taken.json");
    mkdirSync(path.dirname(deliveryFile), { recursive: true });
    writeFileSync(deliveryFile, JSON.stringify({ token: "mine" }), { mode: 0o600 });
    bao.kv.set(`delivery/board/clients/${client.id}/taken`, { token: "another" });
    const tokenFile = path.join(dir, "kept.token");
    writeFileSync(tokenFile, "sk-ant-oat-kept\n", { mode: 0o600 });
    const account = await createAccount(`Kept ${Math.random()}`, tokenFile, { provider: "subscription" });
    try {
      await startAfkOwnSecrets(config);
      await moveFilesIn(config);
      const record = JSON.parse(readFileSync(movedRecordFile(), "utf8")) as { files: string[]; failed: string[] };
      expect(record.failed).toContain(deliveryFile);
      expect(record.files).not.toContain(deliveryFile);
      expect(bao.kv.get(`delivery/board/clients/${client.id}/taken`)).toEqual({ token: "another" });
      expect((await getAccount(account.id))!.tokenPath).toMatch(/^openbao:/);
    } finally {
      rmSync(path.join(SECRETS_DIR, "delivery", client.id), { recursive: true, force: true });
    }
  });
});

/* AFK-10955: an Admin sees each file the move left, and deletes it with a press that reads the secret back first. */
describe("the files the move into OpenBao left", () => {
  const ada = { id: "person-moved-files", name: "Ada" };
  const deliveryFile = (client: string, name: string, value: Record<string, string>) => {
    const file = path.join(SECRETS_DIR, "delivery", client, `${name}.json`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    return file;
  };

  it("lists each with what it held and when, deletes one only on a press, after reading it back, and Audit records it", async () => {
    resetMovedFilesLeftForTests();
    const dir = mkdtempSync(path.join(tmpdir(), "afk-left-"));
    const client = await createClient(`Left ${Math.random()}`);
    const file = deliveryFile(client.id, "registry", { token: "bogus-registry" });
    const tokenFile = path.join(dir, "left.token");
    writeFileSync(tokenFile, "sk-ant-oat-left\n", { mode: 0o600 });
    const account = await createAccount(`Left ${Math.random()}`, tokenFile, { provider: "subscription" });
    try {
      await startAfkOwnSecrets(config);
      await moveFilesIn(config);
      // The boot deletes nothing.
      expect(existsSync(file) && existsSync(tokenFile)).toBe(true);
      const left = await listLeftFiles();
      expect(left.find((f) => f.file === file)).toMatchObject({ what: `delivery secret registry of ${client.name}`, deletable: true, why: null });
      expect(left.find((f) => f.file === tokenFile)).toMatchObject({ what: `${account.name}'s credential`, deletable: true });
      expect(Date.parse(left.find((f) => f.file === file)!.movedAt)).toBeGreaterThan(Date.now() - 60_000);
      // The Inbox's alert counts them, and names no path.
      const alert = movedFilesAlert()!;
      expect(alert.title).toMatch(/still holds \d+ secret files? that OpenBao holds too/);
      expect(JSON.stringify(alert)).not.toContain(SECRETS_DIR);

      await deleteLeftFile(file, ada);
      expect(existsSync(file)).toBe(false);
      expect(bao.kv.get(`delivery/board/clients/${client.id}/registry`)).toEqual({ token: "bogus-registry" });
      expect((await listLeftFiles()).map((f) => f.file)).not.toContain(file);
      expect((JSON.parse(readFileSync(movedRecordFile(), "utf8")) as { files: string[] }).files).not.toContain(file);
      const decisions = await listDecisions({ kind: "purge" });
      expect(decisions.find((d) => d.what.includes(file))).toMatchObject({ kind: "purge", person: ada });
      await expect(deleteLeftFile(file, ada)).rejects.toThrow(/names no such file/);

      await deleteLeftFile(tokenFile, ada);
      expect(existsSync(tokenFile)).toBe(false);
    } finally {
      rmSync(path.join(SECRETS_DIR, "delivery", client.id), { recursive: true, force: true });
    }
  });

  it("never offers a file whose secret OpenBao holds with another value, and refuses its delete", async () => {
    const client = await createClient(`Left ${Math.random()}`);
    const file = deliveryFile(client.id, "rotated", { token: "first" });
    try {
      await startAfkOwnSecrets(config);
      await moveFilesIn(config);
      // Changed in OpenBao since the move, as a rotation does.
      bao.kv.set(`delivery/board/clients/${client.id}/rotated`, { token: "second" });
      expect((await listLeftFiles()).find((f) => f.file === file)).toMatchObject({ deletable: false, why: "OpenBao holds a different value from the file's" });
      await expect(deleteLeftFile(file, ada)).rejects.toThrow(/won't delete it: OpenBao holds a different value/);
      expect(existsSync(file)).toBe(true);
      // The alert no longer tells an Admin to delete a file no press can.
      expect(movedFilesAlert()!.alert!.body.join(" ")).toContain("so it won't delete");
      // Gone from OpenBao altogether, likewise.
      bao.kv.delete(`delivery/board/clients/${client.id}/rotated`);
      expect((await listLeftFiles()).find((f) => f.file === file)).toMatchObject({ deletable: false, why: "OpenBao no longer holds its secret" });
    } finally {
      rmSync(path.join(SECRETS_DIR, "delivery", client.id), { recursive: true, force: true });
    }
  });

  it("names, at the next boot, a file a record from before AFK-10955 named alone, keeping the time of that record", async () => {
    const client = await createClient(`Left ${Math.random()}`);
    const file = deliveryFile(client.id, "hub-deliverer", { token: "held" });
    bao.kv.set(`delivery/board/clients/${client.id}/hub-deliverer`, { token: "held" });
    writeFileSync(movedRecordFile(), JSON.stringify({ at: "2026-11-26T22:24:38.000Z", files: [file], failed: [] }), { mode: 0o600 });
    try {
      expect((await listLeftFiles()).find((f) => f.file === file)).toMatchObject({ what: "a secret", deletable: false });
      await startAfkOwnSecrets(config);
      await moveFilesIn(config);
      expect((await listLeftFiles()).find((f) => f.file === file)).toEqual({
        file,
        what: `delivery secret hub-deliverer of ${client.name}`,
        movedAt: "2026-11-26T22:24:38.000Z",
        deletable: true,
        why: null,
      });
    } finally {
      rmSync(path.join(SECRETS_DIR, "delivery", client.id), { recursive: true, force: true });
    }
  });
  it("gives an older record's account, connection and credential files their place at the next boot, though their rows already name OpenBao", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-older-"));
    const file = (name: string, text: string) => (writeFileSync(path.join(dir, name), text, { mode: 0o600 }), path.join(dir, name));
    const client = await createClient(`Older ${Math.random()}`);
    const product = await createProduct(`Older ${Math.random()}`, { clientId: client.id });
    const tokenFile = file(`older-${client.id}.token`, "sk-ant-oat-older\n");
    const account = await createAccount(`Older ${Math.random()}`, tokenFile, { provider: "subscription" });
    const connectionId = crypto.randomUUID();
    const connectionFile = file(`${connectionId}.json`, JSON.stringify({ token: "glpat-older" }));
    await putConnection({ id: connectionId, clientId: client.id, tool: "jira", kind: "tracker", reach: "acme.atlassian.net", place: "acme.atlassian.net", public: false, identity: { kind: "service", name: "afk" }, credentialRef: connectionFile, lapsesAt: null } as never);
    const credentialFile = file("OLDER_KUBECONFIG", "apiVersion: v1\n");
    await createCredential({ productId: product.id }, "OLDER_KUBECONFIG", ["do"], credentialFile);
    await startAfkOwnSecrets(config);
    await moveFilesIn(config);
    // A boot before AFK-10955 wrote the record as files alone.
    const files = [tokenFile, connectionFile, credentialFile];
    writeFileSync(movedRecordFile(), JSON.stringify({ at: "2026-11-26T22:24:38.000Z", files, failed: [] }), { mode: 0o600 });
    for (const f of files) expect((await listLeftFiles()).find((l) => l.file === f)).toMatchObject({ what: "a secret", deletable: false });

    await moveFilesIn(config);
    const left = await listLeftFiles();
    expect(left.find((l) => l.file === tokenFile)).toMatchObject({ what: `${account.name}'s credential`, movedAt: "2026-11-26T22:24:38.000Z", deletable: true });
    expect(left.find((l) => l.file === connectionFile)).toMatchObject({ what: `connection ${connectionId}'s credential`, deletable: true });
    expect(left.find((l) => l.file === credentialFile)).toMatchObject({ what: expect.stringMatching(/^credential OLDER_KUBECONFIG /), deletable: true });
    for (const f of files) await deleteLeftFile(f, ada);
    for (const f of files) expect(existsSync(f)).toBe(false);
  });

  it("says in its alert which files a press deletes, and why the rest it can't, and what removes them", () => {
    const since = "2026-11-27T09:00:00.000Z";
    const all = movedFilesAlert({ n: 2, deletable: 2, since })!;
    expect(all.snippet).toBe("Delete each in Settings at All clients.");
    expect(all.alert!.body.join(" ")).not.toContain("won't delete");
    const none = movedFilesAlert({ n: 1, deletable: 0, since })!;
    expect(none.snippet).toBe("Settings at All clients says why afk can't delete it.");
    expect(none.alert!.body).toEqual([
      expect.stringContaining("it left on afk-home the file the secret was in"),
      "afk can't read the file's secret back from OpenBao with the same value, so it won't delete that file: Settings › Secret files left on afk-home says why for each. Once you have checked the secret OpenBao holds, delete such a file yourself on afk's home volume.",
      "Once no such file is left, this leaves the Inbox the next time someone opens Settings › Secret files left on afk-home, or afk starts again.",
    ]);
    const some = movedFilesAlert({ n: 3, deletable: 1, since })!;
    expect(some.snippet).toBe("Settings at All clients says why afk can't delete 2 of them.");
    expect(some.alert!.body[1]).toMatch(/^Delete the one afk can delete yourself in Settings/);
    expect(some.alert!.body[2]).toMatch(/^afk can't read 2 files' secret back from OpenBao/);
  });
});

describe("a delivery secret written only where it holds nothing (AFK-2274)", () => {
  it("is refused by OpenBao itself where the path has a version, and leaves it as it was", async () => {
    const ref = await writeDeliverySecret("client-1", "bundle-signing", { value: "first" }, { create: true });
    expect(ref).toBe("openbao:delivery/board/clients/client-1/bundle-signing");
    await expect(writeDeliverySecret("client-1", "bundle-signing", { value: "second" }, { create: true })).rejects.toThrow("the delivery secret bundle-signing holds something already");
    expect(bao.kv.get("delivery/board/clients/client-1/bundle-signing")).toEqual({ value: "first" });
    await writeDeliverySecret("client-1", "bundle-signing", { value: "replaced" });
    expect(bao.kv.get("delivery/board/clients/client-1/bundle-signing")).toEqual({ value: "replaced" });
  });
});

describe("references and identity", () => {
  it("names each job's path from a credential's reference", () => {
    const ref = credentialRef("board", { productId: "p1" }, "KUBECONFIG");
    expect(refPathForJob(ref, "do")).toBe("board/products/p1/do/KUBECONFIG");
    // A tag tells two rows of one variable apart and is no part of a copy's path (AFK-4005).
    const tagged = credentialRef("board", { productId: "p1" }, "KUBECONFIG", "a1b2c3d4");
    expect(tagged).toBe("openbao:working/board/products/p1/{job}/KUBECONFIG#a1b2c3d4");
    expect(refPathForJob(tagged, "ops_manager")).toBe("board/products/p1/ops_manager/KUBECONFIG");
  });

  it("gives two clients' client-owned logins distinct aliases, and a product's server read its own (AFK-2405)", async () => {
    await sessionLogin({ sub: "afk-server", productId: "", clientId: "acme", job: "do" }, config);
    await sessionLogin({ sub: "afk-server", productId: "", clientId: "globex", job: "do" }, config);
    await sessionLogin({ sub: "s1", productId: "p1", clientId: "acme", job: "do" }, config);
    await sessionLogin({ sub: "afk-server", productId: "p1", clientId: "", job: "do" }, config);
    const aliases = [...bao.tokens.values()].map((t) => (t as { alias?: string }).alias);
    expect(aliases).toEqual(["p:/c:acme/do", "p:/c:globex/do", "p:p1/c:acme/do", "p:p1/c:/do"]);
    expect(new Set(aliases).size).toBe(4);
  });

  it("signs a JWT OpenBao can check with the public half", () => {
    const jwt = signJwt(config, { sub: "afk-server", kind: "server" });
    const [, claims] = jwt.split(".");
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ aud: "openbao", sub: "afk-server", kind: "server" });
  });
});
