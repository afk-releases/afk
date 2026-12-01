import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { isCredentialJob, settledReach, variableChanging, type Credential, type CredentialChange, type CredentialJob, type CredentialReach, type FailedReach, type ReachMove, type SettledReach, type SettledRow } from "../domain/credentials";
import type { makeSessions } from "./sessions";
import { sessionTodo } from "./session-todo";

interface CredentialRow {
  id: string;
  product_id: string | null;
  client_id: string | null;
  env_var: string;
  jobs: string;
  todos: string;
  file_path: string;
  written_at: string;
  created_at: string;
  retired_at: string | null;
  change: string | null;
  change_at: string | null;
}

/** Whether `row` already stands where `to` would put it. */
function sameReach(row: Credential, to: SettledReach): boolean {
  return (
    JSON.stringify(to.jobs) === JSON.stringify(row.jobs) &&
    JSON.stringify(to.todos) === JSON.stringify(row.todos) &&
    (to.retired === false) === (row.retiredAt === null)
  );
}

function toCredential(r: CredentialRow): Credential {
  return {
    id: r.id,
    productId: r.product_id,
    clientId: r.client_id,
    envVar: r.env_var,
    jobs: (JSON.parse(r.jobs) as unknown[]).filter(isCredentialJob),
    todos: (JSON.parse(r.todos ?? "[]") as unknown[]).filter((t): t is string => typeof t === "string"),
    filePath: r.file_path,
    writtenAt: r.written_at,
    createdAt: r.created_at,
    retiredAt: r.retired_at ?? null,
    ...(r.change && r.change_at ? { change: { what: JSON.parse(r.change) as CredentialChange, at: r.change_at } } : {}),
  };
}

/**
 * Whether a row of the variable `?` (env_var), on the owner the next two
 * `?`s name (product_id, client_id), carries a change still under way
 * (AFK-12591): every write of that variable is refused while one does.
 */
const VARIABLE_CHANGING =
  "EXISTS (SELECT 1 FROM credentials o WHERE o.env_var = ? AND o.product_id IS NOT DISTINCT FROM ? AND o.client_id IS NOT DISTINCT FROM ? AND o.change IS NOT NULL)";


/** Who a credential belongs to: one product, or one client and so every product it owns (AFK-607). */
export type CredentialOwner = { productId: string } | { clientId: string };

/** What a session's spawn is handed: its product, its job, and the credentials that reach that job. */
export interface SessionCredentials {
  productId: string;
  job: CredentialJob;
  credentials: Credential[];
}

/**
 * Credentials (AFK-438): the files a product's sessions are handed at spawn,
 * each reaching a set of jobs. A credential belongs to a product or to a
 * client (AFK-607), and a client's reaches those jobs on every product it
 * owns.
 *
 * Only rows live here. The files are written by `lib/credential-files.ts`,
 * the one module that touches them. The one rule this module keeps that the
 * schema cannot is that a variable reaches a job at most once on a product,
 * counting its client's: a write that would break it throws, naming the
 * variable, the job and whose credential already gives it.
 */
export function makeCredentials(
  db: PgDb,
  sessions: Pick<ReturnType<typeof makeSessions>, "getSession">,
) {
  async function listCredentials(productId: string): Promise<Credential[]> {
    return (
      (await db
        .prepare("SELECT * FROM credentials WHERE product_id = ? ORDER BY env_var, created_at")
        .all(productId)) as CredentialRow[]
    ).map(toCredential);
  }

  async function listClientCredentials(clientId: string): Promise<Credential[]> {
    return (
      (await db
        .prepare("SELECT * FROM credentials WHERE client_id = ? ORDER BY env_var, created_at")
        .all(clientId)) as CredentialRow[]
    ).map(toCredential);
  }

  async function getCredential(id: string): Promise<Credential | null> {
    const row = (await db.prepare("SELECT * FROM credentials WHERE id = ?").get(id)) as CredentialRow | undefined;
    return row ? toCredential(row) : null;
  }

  /**
   * Every credential a write by `owner` could collide with, each with the
   * name a refusal gives it: the owner's own ("another credential"), and
   * across the line, its client's or its products'.
   */
  async function neighbours(owner: CredentialOwner): Promise<{ credential: Credential; whose: string }[]> {
    if ("productId" in owner) {
      const client = (await db
        .prepare(
          "SELECT c.id, c.name FROM products p JOIN clients c ON c.id = p.client_id WHERE p.id = ?",
        )
        .get(owner.productId)) as { id: string; name: string } | undefined;
      return [
        ...(await listCredentials(owner.productId)).map((credential) => ({ credential, whose: "another credential" })),
        ...(client
          ? (await listClientCredentials(client.id)).map((credential) => ({
              credential,
              whose: `${client.name}'s credential, on the client`,
            }))
          : []),
      ];
    }
    const products = (await db
      .prepare("SELECT id, name FROM products WHERE client_id = ? ORDER BY name")
      .all(owner.clientId)) as { id: string; name: string }[];
    const found = (await listClientCredentials(owner.clientId)).map((credential) => ({
      credential,
      whose: "another credential",
    }));
    for (const product of products) {
      for (const credential of await listCredentials(product.id)) {
        found.push({ credential, whose: `${product.name}'s own credential` });
      }
    }
    return found;
  }

  /**
   * What a retired row still keeps a copy's path for that a row reaching
   * `jobs` and `todoIds` would write: a todo it names, or, where neither
   * names todos, a job of the same owner (AFK-12590). Null where they share
   * no path.
   */
  function retiredPath(other: Credential, owner: CredentialOwner, jobs: CredentialJob[], todoIds: string[]): string | null {
    if (other.todos.some((t) => todoIds.includes(t))) return "naming that todo";
    const sameOwner = "productId" in owner ? other.productId === owner.productId : other.clientId === owner.clientId;
    const job = sameOwner && other.todos.length === 0 && todoIds.length === 0 ? other.jobs.find((j) => jobs.includes(j)) : undefined;
    return job ? `for ${job}` : null;
  }

  /**
   * Throws when another credential already gives `envVar` to one of `jobs` on a product `owner` reaches,
   * or a retired row of `envVar` names one of `todoIds` (AFK-11139) or, where
   * neither names todos, one of `jobs` (AFK-12590).
   */
  async function assertNoClash(owner: CredentialOwner, envVar: string, jobs: CredentialJob[], also: { except?: string; todoIds?: string[] } = {}) {
    const { except, todoIds = [] } = also;
    for (const { credential: other, whose } of await neighbours(owner)) {
      if (other.id === except || other.envVar !== envVar) continue;
      // A retired row reaches nothing (AFK-11139), so it gives no job anything,
      // but its kept copy sits where a row of its variable naming one of its
      // todos would write, with no row's tag in the path: one would overwrite
      // or delete the other's key.
      if (other.retiredAt) {
        const kept = retiredPath(other, owner, jobs, todoIds);
        if (kept) throw new Error(`${envVar} has a retired row ${kept} still: remove it first, on Settings.`);
        continue;
      }
      const shared = other.jobs.find((job) => jobs.includes(job));
      if (shared) throw new Error(`${envVar} is already set for ${shared} by ${whose}.`);
    }
  }

  /**
   * The todos a credential names, as ids, checked (AFK-1780): only a
   * product's credential names any, each a todo on that product, and only
   * for Do, the one job a session on a todo has. The Do's Verify is handed
   * it too, without a job of its own (AFK-1893). Refs are taken too.
   */
  async function readTodos(owner: CredentialOwner, jobs: CredentialJob[], todos: string[]): Promise<string[]> {
    if (todos.length === 0) return [];
    if (!("productId" in owner)) throw new Error("Only a product's credential can name todos, its own.");
    const other = jobs.find((job) => job !== "do");
    if (other) throw new Error(`A credential naming todos reaches only their Dos and their Verifies: take ${other} off it.`);
    const ids: string[] = [];
    for (const named of todos) {
      const row = (await db
        .prepare("SELECT id, product_id FROM todos WHERE id = ? OR ref = ?")
        .get(named, named)) as { id: string; product_id: string } | undefined;
      if (!row || row.product_id !== owner.productId) throw new Error(`No todo ${named} on this product.`);
      if (!ids.includes(row.id)) ids.push(row.id);
    }
    return ids;
  }

  function ownerOf(credential: Credential): CredentialOwner {
    return credential.productId ? { productId: credential.productId } : { clientId: credential.clientId! };
  }

  async function createCredential(
    owner: CredentialOwner,
    envVar: string,
    jobs: CredentialJob[],
    filePath: string,
    todos: string[] = [],
  ): Promise<Credential> {
    return createChangingCredential({ owner, envVar, jobs, filePath, todos });
  }

  /**
   * A row as `createCredential` makes one, recording `change` where given
   * (AFK-12591): an add whose copies are still to be written. Refused where
   * another write of the variable is under way.
   */
  async function createChangingCredential(
    row: { owner: CredentialOwner; envVar: string; jobs: CredentialJob[]; filePath: string; todos?: string[] },
    change?: CredentialChange,
  ): Promise<Credential> {
    const { owner, envVar, jobs, filePath, todos = [] } = row;
    const id = randomUUID();
    const productId = "productId" in owner ? owner.productId : null;
    const clientId = "clientId" in owner ? owner.clientId : null;
    return await db.transaction(async () => {
      const todoIds = await readTodos(owner, jobs, todos);
      await assertNoClash(owner, envVar, jobs, { todoIds });
      // An add whose copies are still to be written records it (AFK-12591), and is refused where another write holds the variable.
      if (await db.prepare(`SELECT ${VARIABLE_CHANGING} AS held`).pluck().get(envVar, productId, clientId)) throw new Error(variableChanging(envVar));
      const row = (await db
        .prepare(
          `INSERT INTO credentials (id, product_id, client_id, env_var, jobs, todos, file_path, change, change_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ?::boolean THEN statement_timestamp() END)
           RETURNING *`,
        )
        .get(id, productId, clientId, envVar, JSON.stringify(jobs), JSON.stringify(todoIds), filePath, change ? JSON.stringify(change) : null, change !== undefined)) as CredentialRow;
      return toCredential(row);
    })();
  }

  /**
   * Set what a credential reaches: its jobs, and its todos where given (by id or ref), else the ones it names.
   * A retired row is retired no more (AFK-11139).
   */
  async function setCredentialJobs(id: string, jobs: CredentialJob[], todos?: string[]): Promise<Credential | null> {
    return db.transaction(async () => {
      // Locked, so a change of reach and a todo's lapse at its close (AFK-11139) order against each other.
      const locked = (await db.prepare("SELECT * FROM credentials WHERE id = ? FOR UPDATE").get(id)) as CredentialRow | undefined;
      const credential = locked ? toCredential(locked) : null;
      if (!credential) return null;
      const todoIds = await readTodos(ownerOf(credential), jobs, todos ?? credential.todos);
      await assertNoClash(ownerOf(credential), credential.envVar, jobs, { except: id, todoIds });
      await db
        // A change of reach revives a retired row (AFK-11139): what it names now says what it reaches.
        .prepare("UPDATE credentials SET jobs = ?, todos = ?, retired_at = NULL WHERE id = ?")
        .run(JSON.stringify(jobs), JSON.stringify(todoIds), id);
      return getCredential(id);
    })();
  }

  /**
   * Set a row's reach to `to` only where it still holds `from` (AFK-12112):
   * its jobs and todos, and retired or live, guarded in the UPDATE's own
   * WHERE under the row's lock, so a reach read before slow work (a copy
   * moved in OpenBao, a key written) never lands over a close's lapse or
   * another change made meanwhile. `to` live is checked for a clash as
   * `setCredentialJobs` checks it; `to` retired puts back its stamp. Where the
   * row moved, nothing is written and the row comes back as it is now (null
   * where it is gone). It is held too while a row of its variable carries a
   * change still under way (AFK-12591), and with `change`, the change whose
   * copies are to follow, the same write records it on the row.
   */
  async function moveCredentialReach(id: string, from: CredentialReach, to: CredentialReach, change?: CredentialChange): Promise<ReachMove> {
    return db.transaction(async () => {
      const locked = (await db.prepare("SELECT * FROM credentials WHERE id = ? FOR UPDATE").get(id)) as CredentialRow | undefined;
      if (!locked) return { held: null };
      const credential = toCredential(locked);
      const todoIds = await readTodos(ownerOf(credential), to.jobs, to.todos);
      if (to.retiredAt === null) await assertNoClash(ownerOf(credential), credential.envVar, to.jobs, { except: id, todoIds });
      const row = (await db
        .prepare(
          `UPDATE credentials SET jobs = ?, todos = ?, retired_at = ?::timestamptz,
                  change = ?, change_at = CASE WHEN ?::text IS NULL THEN NULL ELSE statement_timestamp() END
            WHERE id = ? AND jobs::jsonb = ?::jsonb AND todos::jsonb = ?::jsonb AND (retired_at IS NULL) = ? AND NOT ${VARIABLE_CHANGING}
            RETURNING *`,
        )
        .get(
          JSON.stringify(to.jobs),
          JSON.stringify(todoIds),
          to.retiredAt,
          change ? JSON.stringify(change) : null,
          change ? JSON.stringify(change) : null,
          id,
          JSON.stringify(from.jobs),
          JSON.stringify(from.todos),
          from.retiredAt === null,
          credential.envVar,
          credential.productId,
          credential.clientId,
        )) as CredentialRow | undefined;
      return row ? { moved: toCredential(row) } : { held: credential };
    })();
  }

  /**
   * Take a row's variable for `change`, a Remove or a Replace file whose
   * copies are to follow (AFK-12591): recorded on the row, as a change of
   * reach records its own, unless a row of the variable already carries one.
   * A Remove retires the row in the same write, so it reaches nothing while
   * its copies go. The row as taken, or as held (null where it is gone).
   */
  async function claimCredentialChange(id: string, change: CredentialChange): Promise<ReachMove> {
    return db.transaction(async () => {
      const locked = (await db.prepare("SELECT * FROM credentials WHERE id = ? FOR UPDATE").get(id)) as CredentialRow | undefined;
      if (!locked) return { held: null };
      const row = (await db
        .prepare(
          `UPDATE credentials SET change = ?, change_at = statement_timestamp(),
                  retired_at = CASE WHEN ?::boolean THEN COALESCE(retired_at, statement_timestamp()) ELSE retired_at END
            WHERE id = ? AND NOT ${VARIABLE_CHANGING} RETURNING *`,
        )
        .get(JSON.stringify(change), change.kind === "remove", id, locked.env_var, locked.product_id, locked.client_id)) as CredentialRow | undefined;
      return row ? { moved: toCredential(row) } : { held: toCredential(locked) };
    })();
  }

  /** The change taken at `at` is over, its copies followed: the row's variable is free again. False where the row no longer carries it. */
  async function endCredentialChange(id: string, at: string): Promise<boolean> {
    const row = await db.prepare("UPDATE credentials SET change = NULL, change_at = NULL WHERE id = ? AND change_at = ?::timestamptz RETURNING id").get(id, at);
    return row !== undefined;
  }

  /**
   * Every row whose change was taken more than `ms` ago by the store's own
   * clock, so every server agrees on it: what a restart may have cut (AFK-12591).
   */
  async function staleCredentialChanges(ms: number): Promise<Credential[]> {
    return (
      (await db
        .prepare("SELECT * FROM credentials WHERE change_at < statement_timestamp() - ?::integer * interval '1 millisecond' ORDER BY change_at, id")
        .all(ms)) as CredentialRow[]
    ).map(toCredential);
  }

  /**
   * The tick takes over the change taken at `at` (AFK-12591), stamping it
   * afresh so that a second tick never takes it too: the row as taken, or
   * null where the change ended or another took it meanwhile.
   */
  async function takeCredentialChange(id: string, at: string): Promise<Credential | null> {
    const row = (await db
      .prepare("UPDATE credentials SET change_at = statement_timestamp() WHERE id = ? AND change_at = ?::timestamptz RETURNING *")
      .get(id, at)) as CredentialRow | undefined;
    return row ? toCredential(row) : null;
  }

  /**
   * Settle a row whose change of reach failed as its copies followed
   * (AFK-12590): under the row's lock, with its todos' states read in the
   * same transaction, the row as it now is goes where `settledReach` says,
   * in one write, and comes back as it settles (null where it is gone). A
   * live reach that would clash with a row made meanwhile is retired
   * instead. Nothing slow runs here: the copies follow after.
   */
  async function settleCredentialReach(id: string, failed: FailedReach): Promise<SettledRow> {
    return db.transaction(async () => {
      const locked = (await db.prepare("SELECT * FROM credentials WHERE id = ? FOR UPDATE").get(id)) as CredentialRow | undefined;
      if (!locked) return { row: null, others: await othersOf(failed.of, id) };
      const now = toCredential(locked);
      const open = await openOf([...failed.before.todos, ...failed.after.todos, ...now.todos]);
      let to = settledReach(now, failed, (t) => open.has(t));
      // A row of its variable made meanwhile holds a job it would take back: it stays as it stands, retired.
      if (to.retired === false && (await clashes(now, to))) to = { jobs: now.jobs, todos: now.todos, retired: now.retiredAt ?? true };
      const others = await othersOf(now, id);
      // The change ends here, whether or not the row moves (AFK-12591).
      if (sameReach(now, to)) return { row: toCredential((await db.prepare("UPDATE credentials SET change = NULL, change_at = NULL WHERE id = ? RETURNING *").get(id)) as CredentialRow), others };
      const row = (await db
        .prepare(
          `UPDATE credentials SET jobs = ?, todos = ?, retired_at = CASE WHEN ?::boolean THEN COALESCE(?::timestamptz, statement_timestamp()) END,
                  change = NULL, change_at = NULL
            WHERE id = ? RETURNING *`,
        )
        .get(JSON.stringify(to.jobs), JSON.stringify(to.todos), to.retired !== false, typeof to.retired === "string" ? to.retired : null, id)) as CredentialRow;
      return { row: toCredential(row), others };
    })();
  }

  /** The other rows of `of`'s owner and variable, whose copies sit at the same paths as row `id`'s. */
  async function othersOf(of: FailedReach["of"], id: string): Promise<Credential[]> {
    const rows = of.productId ? await listCredentials(of.productId) : await listClientCredentials(of.clientId!);
    return rows.filter((c) => c.envVar === of.envVar && c.id !== id);
  }

  /** Which of `todoIds` are open, in one statement. */
  async function openOf(todoIds: string[]): Promise<Set<string>> {
    if (todoIds.length === 0) return new Set();
    const rows = (await db
      .prepare("SELECT id FROM todos WHERE state = 'open' AND id IN (SELECT json_array_elements_text(?::json))")
      .all(JSON.stringify([...new Set(todoIds)]))) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /** Whether a live reach `to` for `row` would clash with a row of its variable made meanwhile. */
  async function clashes(row: Credential, to: SettledReach): Promise<boolean> {
    return assertNoClash(ownerOf(row), row.envVar, to.jobs, { except: row.id, todoIds: to.todos }).then(
      () => false,
      () => true,
    );
  }

  /** Stamp a replaced file. The path does not change: the file is rewritten in place. */
  async function markCredentialWritten(id: string): Promise<void> {
    await db.prepare(
      "UPDATE credentials SET written_at = statement_timestamp() WHERE id = ?",
    ).run(id);
  }

  /** Delete a row: with `at`, only while it carries the Remove taken then (AFK-12591). */
  async function removeCredential(id: string, at?: string): Promise<Credential | null> {
    const row = (await (at === undefined
      ? db.prepare("DELETE FROM credentials WHERE id = ? RETURNING *").get(id)
      : db.prepare("DELETE FROM credentials WHERE id = ? AND change_at = ?::timestamptz RETURNING *").get(id, at))) as CredentialRow | undefined;
    return row ? toCredential(row) : null;
  }

  /**
   * The credentials on a product, and on its client, that reach `job`.
   * The writes keep a variable to one credential per job, but a product
   * moved under another client is not checked against the new client's. Where
   * that leaves two, the product's own wins: it is the narrower grant.
   * One naming todos reaches only a session on one of them, `todoId`
   * (AFK-1780), while that todo is open and the row isn't retired
   * (AFK-11139): with none given, nothing that names todos is among them.
   * A Verify on one of them is handed what its Do is (AFK-1893), since it
   * reruns the Do's proof, and where that meets a variable its own job is
   * given, the todo's wins as the one its Do proved with.
   */
  async function credentialsForProductJob(productId: string, job: CredentialJob, todoId?: string): Promise<Credential[]> {
    // The product's client, and the todo's state with it in the one statement.
    const row = (await db
      .prepare("SELECT p.client_id, (SELECT t.state FROM todos t WHERE t.id = ?) AS todo_state FROM products p WHERE p.id = ?")
      .get(todoId ?? null, productId)) as { client_id: string; todo_state: string | null } | undefined;
    const open = todoId !== undefined && row?.todo_state === "open";
    const reaches = (c: Credential) =>
      c.todos.length === 0
        ? !c.retiredAt && c.jobs.includes(job)
        : open && !c.retiredAt && c.todos.includes(todoId!) && (c.jobs.includes(job) || (job === "verify" && c.jobs.includes("do")));
    const reached = (await listCredentials(productId)).filter(reaches);
    const own = reached.filter((c) => c.todos.length > 0 || !reached.some((o) => o.todos.length > 0 && o.envVar === c.envVar));
    const inherited = row
      ? (await listClientCredentials(row.client_id)).filter(
          (c) => !c.retiredAt && c.jobs.includes(job) && !own.some((o) => o.envVar === c.envVar),
        )
      : [];
    return [...own, ...inherited];
  }

  /**
   * The row a click op types for `name` (AFK-11002), as a Do on the work it
   * holds is handed one: a row on the product naming one of `todoIds` (the
   * click op's ask and the open work that needs it), then a row on the
   * product naming no todos, then the client's. A row naming only other
   * todos is never typed, nor a retired one (AFK-11139). A row's jobs don't limit it: no row can reach the
   * driver's job, afk's server types the value, and the approver's Approve
   * licenses each credential the click op lists. Null where no row reaches.
   */
  async function credentialForClickOp(productId: string, name: string, todoIds: readonly string[]): Promise<Credential | null> {
    const own = (await listCredentials(productId)).filter((c) => c.envVar === name);
    const found = own.find((c) => !c.retiredAt && c.todos.some((t) => todoIds.includes(t))) ?? own.find((c) => !c.retiredAt && c.todos.length === 0);
    if (found) return found;
    const client = (await db.prepare("SELECT client_id FROM products WHERE id = ?").get(productId)) as
      | { client_id: string }
      | undefined;
    return client ? ((await listClientCredentials(client.client_id)).find((c) => !c.retiredAt && c.envVar === name) ?? null) : null;
  }

  /**
   * What a session is handed at spawn: the credentials on its product, and
   * on its product's client, that reach its job, and, for a Do or a Do's
   * Verify, those naming its todo (AFK-1780, AFK-1893). Null for a session on no
   * product (a client's, or one not in the store), which is handed nothing.
   */
  async function credentialsForSession(sessionId: string): Promise<SessionCredentials | null> {
    const session = await sessions.getSession(sessionId);
    if (!session) return null;
    const row = (await db
      .prepare(
        `SELECT CASE s.altitude
                  WHEN 'product' THEN s.attach_id
                  WHEN 'todo' THEN (SELECT product_id FROM todos WHERE id = s.attach_id)
                END AS product_id,
                ${sessionTodo("s")} AS todo_id
           FROM sessions s WHERE s.id = ?`,
      )
      .get(sessionId)) as { product_id: string | null; todo_id: string | null } | undefined;
    const job = session.job;
    if (!row?.product_id || !isCredentialJob(job)) return null;
    return {
      productId: row.product_id,
      job,
      credentials: await credentialsForProductJob(row.product_id, job, row.todo_id ?? undefined),
    };
  }

  /**
   * A todo closed (AFK-11139): take it off every row naming it, so a reopen
   * doesn't bring the key back. Only where an open todo stays on the row: a
   * row left with none is retired instead, keeping its todos, its jobs and
   * its content, and reaches nothing from then on, since a row naming no
   * todos would reach every session of its jobs. Each row is locked and its
   * todos' states read in one transaction, so two closes on one row at once
   * never both take a todo off and leave it with no copy of its key. Each
   * row comes back as it was and as it is, for its copies to follow; a
   * close no row names reads one statement and opens no transaction.
   */
  async function lapseTodoCredentials(todoId: string): Promise<{ before: Credential; after: Credential }[]> {
    const NAMING = "retired_at IS NULL AND product_id IS NOT NULL AND todos::jsonb @> jsonb_build_array(?::text)";
    const any = await db.prepare(`SELECT 1 FROM credentials WHERE ${NAMING} LIMIT 1`).get(todoId);
    if (!any) return [];
    return db.transaction(async () => {
      const rows = ((await db.prepare(`SELECT * FROM credentials WHERE ${NAMING} ORDER BY created_at, id FOR UPDATE`).all(todoId)) as CredentialRow[]).map(toCredential);
      const moved: { before: Credential; after: Credential }[] = [];
      for (const before of rows) {
        const left = before.todos.filter((t) => t !== todoId);
        const open = (await db
          .prepare("SELECT 1 FROM todos WHERE state = 'open' AND id IN (SELECT json_array_elements_text(?::json)) LIMIT 1")
          .get(JSON.stringify(left))) as unknown;
        const row = (await (open
          ? db.prepare("UPDATE credentials SET todos = ? WHERE id = ? RETURNING *").get(JSON.stringify(left), before.id)
          : db.prepare("UPDATE credentials SET retired_at = statement_timestamp() WHERE id = ? RETURNING *").get(before.id))) as CredentialRow;
        moved.push({ before, after: toCredential(row) });
      }
      return moved;
    })();
  }

  /**
   * Put a todo back on a live row after its open ones (AFK-11139): where its
   * copy could not be removed at its close, so no copy is left that no row
   * names. A retired row, or one already naming it, is left as it is.
   */
  async function restoreCredentialTodo(id: string, todoId: string): Promise<void> {
    await db
      .prepare(
        `UPDATE credentials SET todos = (todos::jsonb || jsonb_build_array(?::text))::text
          WHERE id = ? AND retired_at IS NULL AND NOT todos::jsonb @> jsonb_build_array(?::text)`,
      )
      .run(todoId, id, todoId);
  }

  /** Every credential, product's and client's: what the move into OpenBao walks (AFK-643). */
  async function listAllCredentials(): Promise<Credential[]> {
    return ((await db.prepare("SELECT * FROM credentials ORDER BY created_at").all()) as CredentialRow[]).map(toCredential);
  }

  /** Repoint a credential at where its content now lives, an OpenBao reference (AFK-643). */
  async function setCredentialPath(id: string, filePath: string): Promise<void> {
    await db.prepare("UPDATE credentials SET file_path = ? WHERE id = ?").run(filePath, id);
  }

  return {
    listAllCredentials,
    setCredentialPath,
    listCredentials,
    listClientCredentials,
    getCredential,
    createCredential,
    createChangingCredential,
    setCredentialJobs,
    moveCredentialReach,
    claimCredentialChange,
    endCredentialChange,
    staleCredentialChanges,
    takeCredentialChange,
    settleCredentialReach,
    markCredentialWritten,
    removeCredential,
    credentialsForProductJob,
    credentialForClickOp,
    credentialsForSession,
    lapseTodoCredentials,
    restoreCredentialTodo,
  };
}
