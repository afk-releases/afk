import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { BY_HUMAN } from "../domain/todos";
import { TEST_DB } from "./test-store";

/**
 * Credentials (AFK-438). A product's credential reaches a set of jobs, and a
 * session is handed the ones that reach its own job on its own product.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Shop");
  const other = await store.createProduct("Widget");
  const stg = await store.createCredential({ productId: product.id }, "KUBECONFIG", ["do", "explore"], "/c/shop/kubeconfig");
  const argo = await store.createCredential({ productId: product.id }, "KUBECONFIG", ["ops_manager"], "/c/shop/kubeconfig-2");
  return { store, product, other, stg, argo };
}

describe("credentials", () => {
  it("hands each session the credentials that reach its job, on its product", async () => {
    const { store, product, other, stg, argo } = await board();
    const todo = await store.createTodo(product.id, "a todo", BY_HUMAN);
    const handed = async (sessionId: string) =>
      (await store.credentialsForSession(sessionId))?.credentials.map((c) => c.id) ?? null;

    expect(await handed((await store.createSession("todo", todo.id, "s", "do")).id)).toEqual([stg.id]);
    expect(await handed((await store.createSession("product", product.id, "s")).id)).toEqual([stg.id]);
    expect(await handed((await store.createSession("product", product.id, "s", "ops_manager")).id)).toEqual([argo.id]);
    expect(await handed((await store.createSession("product", product.id, "s", "tech_lead")).id)).toEqual([]);
    expect(await handed((await store.createSession("product", other.id, "s")).id)).toEqual([]);
  });

  it("names what reaches a job on a product, its own over its client's", async () => {
    const { store, other } = await board();
    const client = await store.createClient("Acme");
    const platform = await store.createProduct("Acme Platform", { clientId: client.id });
    const own = await store.createCredential({ productId: platform.id }, "UPTIMEROBOT_API_KEY", ["ops_manager"], "/c/m/ur");
    const inherited = await store.createCredential({ clientId: client.id }, "GRAFANA_API_TOKEN", ["ops_manager"], "/c/clients/m/g");
    await store.createCredential({ clientId: client.id }, "KUBECONFIG", ["do"], "/c/clients/m/k");
    expect((await store.credentialsForProductJob(platform.id, "ops_manager")).map((c) => c.id)).toEqual([own.id, inherited.id]);
    expect(await store.credentialsForProductJob(platform.id, "tech_lead")).toEqual([]);
    expect(await store.credentialsForProductJob(other.id, "ops_manager")).toEqual([]);
  });

  it("picks the row a click op types as a Do on its work is handed one, whatever the row's jobs (AFK-11002, criteria 1 and 2)", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme");
    const product = await store.createProduct("Acme Shop", { clientId: client.id });
    const ask = await store.createTodo(product.id, "the click op", BY_HUMAN);
    const work = await store.createTodo(product.id, "the work it holds", BY_HUMAN);
    const other = await store.createTodo(product.id, "other work", BY_HUMAN);
    const picked = async (name: string, todoIds: string[]) => (await store.credentialForClickOp(product.id, name, todoIds))?.id ?? null;

    // A row naming only other todos is never typed.
    const scoped = await store.createCredential({ productId: product.id }, "DEPLOY_TOKEN", ["do"], "/c/d-scoped", [other.id]);
    expect(await picked("DEPLOY_TOKEN", [ask.id, work.id])).toBeNull();
    // The client's row is typed where the product's reaches nothing.
    const clients = await store.createCredential({ clientId: client.id }, "DEPLOY_TOKEN", ["ops_manager"], "/c/d-client");
    expect(await picked("DEPLOY_TOKEN", [ask.id, work.id])).toBe(clients.id);
    // The product's row naming no todos comes before the client's, whatever its jobs.
    const open = await store.createCredential({ productId: product.id }, "DEPLOY_TOKEN", ["tech_lead"], "/c/d-open");
    expect(await picked("DEPLOY_TOKEN", [ask.id, work.id])).toBe(open.id);
    // A row naming the work the click op holds comes before both, as does one naming the ask.
    await store.setCredentialJobs(scoped.id, ["do"], [other.id, work.id]);
    expect(await picked("DEPLOY_TOKEN", [ask.id, work.id])).toBe(scoped.id);
    expect(await picked("DEPLOY_TOKEN", [ask.id])).toBe(open.id);
    const forAsk = await store.createCredential({ productId: product.id }, "APP_KEY", ["do"], "/c/a-ask", [ask.id]);
    expect(await picked("APP_KEY", [ask.id, work.id])).toBe(forAsk.id);
    expect(await picked("APP_KEY", [other.id])).toBeNull();
    expect(await picked("NO_SUCH_KEY", [ask.id])).toBeNull();
  });

  it("hands a session on no product nothing", async () => {
    const { store } = await board();
    const client = await store.createClient("Acme");
    expect(await store.credentialsForSession((await store.createSession("client", client.id, "s")).id)).toBeNull();
    expect(await store.credentialsForSession("no-such-session")).toBeNull();
  });

  it("refuses a variable a job already has, on add and on a change of jobs", async () => {
    const { store, product, other, argo } = await board();
    await expect(async () => await store.createCredential({ productId: product.id }, "KUBECONFIG", ["explore"], "/c/x")).rejects.toThrow(
      "KUBECONFIG is already set for explore",
    );
    await expect(async () => await store.setCredentialJobs(argo.id, ["ops_manager", "do"])).rejects.toThrow(
      "KUBECONFIG is already set for do",
    );
    // Another variable, or another product, is no clash.
    await store.createCredential({ productId: product.id }, "ASC_KEY_PATH", ["ops_manager"], "/c/y");
    await store.createCredential({ productId: other.id }, "KUBECONFIG", ["do"], "/c/z");
    expect((await store.getCredential(argo.id))!.jobs).toEqual(["ops_manager"]);
  });

  it("hands a credential naming todos only to the Dos on them (AFK-1780)", async () => {
    const { store, product, other, stg } = await board();
    const mine = await store.createTodo(product.id, "the rented Mac", BY_HUMAN);
    const theirs = await store.createTodo(product.id, "something else", BY_HUMAN);
    const mac = await store.createCredential({ productId: product.id }, "MAC_KEY", ["do"], "/c/shop/mac", [mine.ref]);
    expect(mac.todos).toEqual([mine.id]);
    const handed = async (sessionId: string) =>
      (await store.credentialsForSession(sessionId))?.credentials.map((c) => c.id) ?? null;
    expect(await handed((await store.createSession("todo", mine.id, "s", "do")).id)).toEqual([stg.id, mac.id]);
    expect(await handed((await store.createSession("todo", theirs.id, "s", "do")).id)).toEqual([stg.id]);
    expect((await store.credentialsForProductJob(product.id, "do")).map((c) => c.id)).toEqual([stg.id]);
    // Widening it to every Do, and narrowing it again.
    expect((await store.setCredentialJobs(mac.id, ["do"], []))!.todos).toEqual([]);
    expect(await handed((await store.createSession("todo", theirs.id, "s", "do")).id)).toEqual([stg.id, mac.id]);
    expect((await store.setCredentialJobs(mac.id, ["do"], [theirs.id]))!.todos).toEqual([theirs.id]);
    // A change of jobs alone keeps its todos.
    expect((await store.setCredentialJobs(mac.id, ["do"]))!.todos).toEqual([theirs.id]);

    const otherTodo = await store.createTodo(other.id, "elsewhere", BY_HUMAN);
    await expect(async () => await store.setCredentialJobs(mac.id, ["do"], [otherTodo.ref])).rejects.toThrow(`No todo ${otherTodo.ref} on this product.`);
    await expect(async () => await store.setCredentialJobs(mac.id, ["do", "ops_manager"], [mine.id])).rejects.toThrow(
      "A credential naming todos reaches only their Dos and their Verifies: take ops_manager off it.",
    );
    const client = await store.createClient("Acme");
    await expect(async () => await store.createCredential({ clientId: client.id }, "X_KEY", ["do"], "/c/clients/x", [mine.id])).rejects.toThrow(
      "Only a product's credential can name todos, its own.",
    );
  });

  it("hands a credential naming todos to the Verify of a Do on them too, and no other Verify (AFK-1893)", async () => {
    const { store, product, stg } = await board();
    const mine = await store.createTodo(product.id, "the rented Mac", BY_HUMAN);
    const theirs = await store.createTodo(product.id, "something else", BY_HUMAN);
    const mac = await store.createCredential({ productId: product.id }, "MAC_KEY", ["do"], "/c/shop/mac", [mine.ref]);
    // The Verify's own job is given another MAC_KEY: the todo's is the one its Do proved with.
    const review = await store.createCredential({ productId: product.id }, "MAC_KEY", ["verify"], "/c/shop/mac-review");
    const handed = async (sessionId: string) =>
      (await store.credentialsForSession(sessionId))?.credentials.map((c) => c.id) ?? null;
    const verifyOf = async (todoId: string) => {
      const doSession = await store.createSession("todo", todoId, "Do", "do");
      const verify = await store.createSession("product", product.id, "Verify", "verify");
      const v = await store.createVerification({
        productId: product.id, todoId, doSessionId: doSession.id, repoName: "shop", branch: "b",
        headSha: "a".repeat(40), patchId: `p-${todoId}`, messagesId: "m".repeat(64), round: 1, proof: "ran it", disputes: [], rulings: [],
      });
      await store.startVerification(v.id, verify.id);
      return verify.id;
    };

    expect(await handed(await verifyOf(mine.id))).toEqual([mac.id]);
    expect(await handed(await verifyOf(theirs.id))).toEqual([review.id]);
    // A release or plan Verify names no round: only its job's.
    expect(await handed((await store.createSession("product", product.id, "Verify", "verify")).id)).toEqual([review.id]);
    // A Do on the todo is still handed only what reaches Do.
    expect(await handed((await store.createSession("todo", mine.id, "s", "do")).id)).toEqual([stg.id, mac.id]);
  });

  it("removes a credential, once", async () => {
    const { store, product, stg } = await board();
    expect((await store.removeCredential(stg.id))?.id).toBe(stg.id);
    expect((await store.listCredentials(product.id)).map((c) => c.envVar)).toEqual(["KUBECONFIG"]);
    expect(await store.removeCredential(stg.id)).toBeNull();
  });
});

/**
 * AFK-607. A client's credential reaches its jobs on every product the
 * client owns, and a variable still reaches a job at most once on any of
 * them, counting both altitudes.
 */
describe("a client's credentials", () => {
  async function clientBoard() {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme Limited");
    const shop = await store.createProduct("Shop", { clientId: client.id });
    const it = await store.createProduct("Acme IT", { clientId: client.id });
    const elsewhere = await store.createProduct("Elsewhere");
    const cert = await store.createCredential(
      { clientId: client.id },
      "ACME_AGENT_CERTIFICATE",
      ["ops_manager"],
      "/c/clients/serve-plus-limited/cert",
    );
    return { store, client, shop, it, elsewhere, cert };
  }

  it("reaches the named job on each of its products, and no other job or product", async () => {
    const { store, shop, it: companyIt, elsewhere, cert } = await clientBoard();
    const handed = async (productId: string, job: "ops_manager" | "tech_lead" | undefined) =>
      (await store.credentialsForSession((await store.createSession("product", productId, "s", job)).id))?.credentials.map((c) => c.id);
    expect(await handed(shop.id, "ops_manager")).toEqual([cert.id]);
    expect(await handed(companyIt.id, "ops_manager")).toEqual([cert.id]);
    expect(await handed(shop.id, "tech_lead")).toEqual([]);
    expect(await handed(shop.id, undefined)).toEqual([]);
    expect(await handed(elsewhere.id, "ops_manager")).toEqual([]);
    const todo = await store.createTodo(shop.id, "a todo", BY_HUMAN);
    expect((await store.credentialsForSession((await store.createSession("todo", todo.id, "s", "do")).id))?.credentials).toEqual([]);
  });

  it("is listed on the client, never on a product", async () => {
    const { store, client, shop, cert } = await clientBoard();
    expect((await store.listClientCredentials(client.id)).map((c) => c.id)).toEqual([cert.id]);
    expect(await store.listCredentials(shop.id)).toEqual([]);
    expect(await store.getCredential(cert.id)).toMatchObject({ clientId: client.id, productId: null });
  });

  it("refuses a product row that would clash with it, and it with a product row, naming the other", async () => {
    const { store, client, shop, it: companyIt, elsewhere, cert } = await clientBoard();
    await expect(async () =>
      await store.createCredential({ productId: shop.id }, "ACME_AGENT_CERTIFICATE", ["ops_manager"], "/c/x"),
    ).rejects.toThrow("ACME_AGENT_CERTIFICATE is already set for ops_manager by Acme Limited's credential, on the client.");
    // Another job on the product, or a product of another client, is no clash.
    const doCert = await store.createCredential({ productId: companyIt.id }, "ACME_AGENT_CERTIFICATE", ["do"], "/c/y");
    await store.createCredential({ productId: elsewhere.id }, "ACME_AGENT_CERTIFICATE", ["ops_manager"], "/c/z");
    // And the client's own cannot widen onto the product's job, nor a new one be added over it.
    await expect(async () => await store.setCredentialJobs(cert.id, ["ops_manager", "do"])).rejects.toThrow(
      "ACME_AGENT_CERTIFICATE is already set for do by Acme IT's own credential.",
    );
    await expect(async () =>
      await store.createCredential({ clientId: client.id }, "ACME_AGENT_CERTIFICATE", ["do"], "/c/w"),
    ).rejects.toThrow("already set for do by Acme IT's own credential.");
    await expect(async () => await store.setCredentialJobs(doCert.id, ["do", "ops_manager"])).rejects.toThrow(
      "already set for ops_manager by Acme Limited's credential, on the client.",
    );
  });

  it("gives way to the product's own where a moved product brought one", async () => {
    const { store, client, cert } = await clientBoard();
    const moved = await store.createProduct("Moved");
    const own = await store.createCredential({ productId: moved.id }, "ACME_AGENT_CERTIFICATE", ["ops_manager"], "/c/m");
    await store.updateProduct(moved.id, { clientId: client.id });
    const handed = await store.credentialsForSession((await store.createSession("product", moved.id, "s", "ops_manager")).id);
    expect(handed?.credentials.map((c) => c.id)).toEqual([own.id]);
    expect(handed?.credentials.map((c) => c.id)).not.toContain(cert.id);
  });
});

/** AFK-11139: a todo's reach lapses at its close, and the last one's close retires the row. */
describe("a credential naming todos, as they close", () => {
  async function named() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Shop");
    const a = await store.createTodo(product.id, "stand it up", BY_HUMAN);
    const b = await store.createTodo(product.id, "take it down", BY_HUMAN);
    const key = await store.createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], "/c/shop/rehearsal", [a.id, b.id]);
    const handed = async (todoId: string, job: "do" | "verify" = "do") =>
      (await store.credentialsForSession((await store.createSession("todo", todoId, "s", job)).id))?.credentials.map((c) => c.id);
    return { store, product, a, b, key, handed };
  }

  it("hands a closed todo's Do and Verify nothing, even before afk takes it off the row", async () => {
    const { store, a, key, handed } = await named();
    await store.setTodoState(null, a.id, "closed", "done");
    expect(await handed(a.id)).toEqual([]);
    expect(await handed(a.id, "verify")).toEqual([]);
    expect((await store.getCredential(key.id))!.todos).toContain(a.id);
  });

  it("takes the todo off while an open todo stays, then retires the row at the last", async () => {
    const { store, a, b, key, handed } = await named();
    expect(await store.lapseTodoCredentials(a.id)).toEqual([
      { before: expect.objectContaining({ id: key.id, todos: [a.id, b.id], retiredAt: null }), after: expect.objectContaining({ todos: [b.id], retiredAt: null }) },
    ]);
    expect(await store.lapseTodoCredentials(a.id)).toEqual([]);
    const [{ before, after }] = await store.lapseTodoCredentials(b.id);
    expect(before).toMatchObject({ todos: [b.id], retiredAt: null });
    expect(after.todos).toEqual([b.id]);
    expect(after.retiredAt).toEqual(expect.any(String));
    expect(await store.lapseTodoCredentials(b.id)).toEqual([]);
    expect(await handed(b.id)).toEqual([]);
  });

  it("keeps a retired row out of a click op and a clash, and a change of reach revives it", async () => {
    const { store, product, b, key } = await named();
    await store.lapseTodoCredentials(key.todos[0]);
    await store.lapseTodoCredentials(b.id);
    expect((await store.getCredential(key.id))!.retiredAt).toEqual(expect.any(String));
    expect(await store.credentialForClickOp(product.id, "REHEARSAL_KEY", [b.id])).toBeNull();
    const next = await store.createTodo(product.id, "stand it up again", BY_HUMAN);
    await expect(store.createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], "/c/shop/rehearsal-2", [next.id])).resolves.toMatchObject({ retiredAt: null });
    const other = await store.createCredential({ productId: product.id }, "OTHER_KEY", ["do"], "/c/shop/other", [b.id]);
    await store.lapseTodoCredentials(b.id);
    expect((await store.getCredential(other.id))!.retiredAt).toEqual(expect.any(String));
    const again = await store.createTodo(product.id, "use it again", BY_HUMAN);
    expect(await store.setCredentialJobs(other.id, ["do"], [again.id])).toMatchObject({ todos: [again.id], retiredAt: null });
    expect((await store.credentialsForProductJob(product.id, "do", again.id)).map((c) => c.id)).toEqual([other.id]);
  });

  it("gives a click op no retired row naming no todos, the client's row of its variable in its place (AFK-12590)", async () => {
    const { store, product } = await named();
    const wide = await store.createCredential({ productId: product.id }, "WIDE_KEY", ["do"], "/c/shop/wide");
    const reach = { jobs: wide.jobs, todos: [], retiredAt: null };
    // A failed change that deleted its one job copy settles it retired.
    const { row } = await store.settleCredentialReach(wide.id, { of: wide, before: reach, after: reach, deleted: { jobs: ["do"], todos: [] }, unwritten: [] });
    expect(row).toMatchObject({ jobs: ["do"], todos: [], retiredAt: expect.any(String) });
    expect(await store.credentialForClickOp(product.id, "WIDE_KEY", [])).toBeNull();
    const client = await store.createCredential({ clientId: product.clientId }, "WIDE_KEY", ["do"], "/c/clients/wide");
    expect((await store.credentialForClickOp(product.id, "WIDE_KEY", []))?.id).toBe(client.id);
  });

  it("refuses a row of its variable naming a todo a retired row names, whose kept copy shares that path", async () => {
    const { store, product, a, b, key } = await named();
    await store.lapseTodoCredentials(a.id);
    await store.lapseTodoCredentials(b.id);
    await expect(store.createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], "/c/shop/rehearsal-3", [b.id])).rejects.toThrow(/retired row naming that todo/);
    const live = await store.createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], "/c/shop/rehearsal-4", [a.id]);
    await expect(store.setCredentialJobs(live.id, ["do"], [a.id, b.id])).rejects.toThrow(/retired row naming that todo/);
    await store.removeCredential(key.id);
    await expect(store.setCredentialJobs(live.id, ["do"], [a.id, b.id])).resolves.toMatchObject({ todos: [a.id, b.id] });
  });

  it("retires rather than empties: a row whose other todos are closed keeps them all", async () => {
    const { store, a, b, key } = await named();
    await store.setTodoState(null, a.id, "closed", "done");
    const [{ after }] = await store.lapseTodoCredentials(b.id);
    expect(after.todos).toEqual([a.id, b.id]);
    expect(after.retiredAt).toEqual(expect.any(String));
    expect((await store.getCredential(key.id))!.retiredAt).toEqual(after.retiredAt);
  });

  it("puts a todo back on a live row after its open ones, and never on a retired one", async () => {
    const { store, a, b, key } = await named();
    await store.lapseTodoCredentials(a.id);
    await store.restoreCredentialTodo(key.id, a.id);
    expect((await store.getCredential(key.id))!.todos).toEqual([b.id, a.id]);
    await store.restoreCredentialTodo(key.id, a.id);
    expect((await store.getCredential(key.id))!.todos).toEqual([b.id, a.id]);
  });
});

/** A credential belongs to a product or to its client, never both or neither. */
describe("a credential's owner", () => {
  it("is exactly one of a product and a client", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await driver.exec(`INSERT INTO products (id, name, slug, client_id) VALUES ('w', 'Widget', 'widget', 'personal')`);
    await expect(
      driver.exec(`INSERT INTO credentials (id, product_id, client_id, env_var, jobs, file_path)
                   VALUES ('both', 'w', 'personal', 'X', '[]', '/c/both')`),
    ).rejects.toThrow(/check constraint/);
    await expect(
      driver.exec(`INSERT INTO credentials (id, env_var, jobs, file_path) VALUES ('neither', 'X', '[]', '/c/neither')`),
    ).rejects.toThrow(/check constraint/);
  });
});
