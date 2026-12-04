import { z } from "zod";
import {
  claimCredentialChange,
  endCredentialChange,
  getCredential,
  listClientCredentials,
  listCredentials,
  moveCredentialReach,
  removeCredential,
  settleCredentialReach,
} from "../store/bound/credentials";
import { heldQuestionsAsked } from "../store/bound/deferred-questions";
import { recordSettingWrite } from "../store/bound/people";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession, routedAskers } from "../store/bound/sessions";
import { narrowCredential, ReachMoved, removeCredentialRow } from "../credential-files";
import type { Credential } from "../domain/credentials";
import type { Todo } from "../domain/todos";
import { normalizeRef } from "../refs";
import { defTool, type HarnessTool } from "../harness-tool";
import { filedByRole } from "../filed-by-role";

/**
 * The ops manager's hand on a key's reach between todos (AFK-7275, the
 * Security standard's *A key's reach moved between todos*): it adds to a row
 * on its own product's Credentials card the todo of the Do that asked it for
 * that key, takes todos off such a row, and retires the row once every todo
 * it names has closed. For any product but afk the refusals here are the
 * whole fence, so every bound is in this code but one: whether the key
 * reaches a delivered environment, which no row records. The ops manager
 * judges that, and the call says it in `reaches`, which the record keeps.
 *
 * It never changes a row's jobs, content or scope, and never reads a value:
 * the copies a todo's Do reads are moved by `narrowCredential`, server-side,
 * as the Settings route moves them. Each call writes `setting_writes` with no
 * person, naming the session, the question, what the key reaches and the
 * todos before and after.
 */

const VAR = /^[A-Z_][A-Z0-9_]{0,63}$/;

/**
 * Where a move `add` refuses goes instead (AFK-12652): a todo the ops manager
 * filed, or a hold, stays a person's setting under the Security standard's
 * *A key's reach moved between todos*.
 */
export const OWN_TODO_ROUTE =
  "Moving a key to such a todo stays a person's setting: file an ask whose step is the key's Change reach on Settings, or with click ops on a click op on Settings that changes the key's reach.";

/** `add`'s refusal of a todo the ops manager filed or a hold, which the eval suite's own-todo case answers with too. */
export const ownTodoRefusal = (ref: string) =>
  `${ref} is the ops manager's own: a key goes only to a todo whose Do asked for it, never to one you filed or a hold. ${OWN_TODO_ROUTE}`;

const DESCRIPTION =
  "Move a key on this product's Credentials card between todos, as the ops manager, without asking the user: the act a Do's ask for a key already on the card needs. `list` gives the rows you can act on, each with its jobs and the todos it names, and the variables on the card whose rows name no todos, which stay a person's setting; never a value. `add` puts on a row the todo of the Do whose question you name, and that todo alone: `todo` is the ref that Do's question came from and `question` its text, verbatim from the message that routed it to you. It refuses a todo you filed yourself, and a hold (an ask, a trust todo or a linked issue). " + OWN_TODO_ROUTE + " `remove` takes the `todos` you name off a row, and `retire` removes a row and its key once every todo it names has closed; taking off the last todo retires the row the same way, and is refused while any todo it names is open. A todo comes off every row naming it by itself when it closes, and a row left with no open todo is retired then, reaching nothing, its key kept: `list` marks it `retired`, `retire` is the one action it takes, and a person's Change reach on Settings re-aims it. Every call but `list` takes `reaches`: what the key reaches, in your words, and whether that is a delivered environment (a stg, a prd or an infrastructure workspace), in which case it is refused, since such a key stays a person's setting on Settings; the AWS rehearsal, outside the ladder, is not one. It acts only on a row of this product that already names a todo, never changes the jobs a key reaches, its content or its scope, and never touches a todo of another product. A key reaches a Do at its next spawn, so tell the Do to wait on the credential: its `credential` wait lifts once the row names its todo.";

/** A row as `list` shows it: what it reaches, never where or what it holds. */
async function rowView(c: Credential) {
  const todos = await Promise.all(c.todos.map(async (id) => {
    const t = await getTodo(id);
    return { ref: t?.ref ?? id, state: t?.state ?? "gone" };
  }));
  return { id: c.id, variable: c.envVar, jobs: c.jobs, todos, ...(c.retiredAt ? { retired: c.retiredAt } : {}) };
}

async function refsOf(ids: string[]): Promise<string[]> {
  return Promise.all(ids.map(async (id) => (await getTodo(id))?.ref ?? id));
}

export function credentialReachTools(productId: string, sessionId: string): HarnessTool[] {
  /** The one row of this product the call means, or the refusal that says why there is none it may move. */
  const rowOf = async (variable: string | undefined, credentialId: string | undefined): Promise<Credential> => {
    if (credentialId) {
      const found = await getCredential(credentialId);
      if (!found || found.productId !== productId) throw new Error(`no credential ${credentialId} on this product: credential_reach acts only on this product's own rows`);
      if (variable && found.envVar !== variable) throw new Error(`credential ${credentialId} is ${found.envVar}, not ${variable}`);
      return needsTodos(found);
    }
    if (!variable) throw new Error("name the key by `variable`, as `list` gives it");
    const rows = (await listCredentials(productId)).filter((c) => c.productId === productId && c.envVar === variable);
    if (rows.length === 0) {
      const product = await getProduct(productId);
      const client = product ? (await listClientCredentials(product.clientId)).some((c) => c.envVar === variable) : false;
      throw new Error(
        client
          ? `${variable} is the client's credential, not this product's: its reach is a person's setting on Settings`
          : `${variable} is not on this product's Credentials card: a key that doesn't exist yet is an ask (file_ask), never this tool`,
      );
    }
    const naming = rows.filter((c) => c.todos.length > 0);
    if (naming.length === 0) return needsTodos(rows[0]);
    return oneNaming(variable, naming);
  };
  /** The one row of a variable naming todos, a retired row (AFK-11139) giving way to the one live row beside it. */
  const oneNaming = (variable: string, naming: Credential[]): Credential => {
    const live = naming.filter((c) => !c.retiredAt);
    const one = live.length === 0 ? naming : live;
    if (one.length !== 1) throw new Error(`${variable} has ${naming.length} rows naming todos here: name one by \`credential_id\`, as \`list\` gives them`);
    return one[0];
  };
  /** A retired row takes `retire` alone (AFK-11139). */
  const actsOn = (row: Credential, action: string): Credential => {
    if (row.retiredAt && action !== "retire") {
      throw new Error(`${row.envVar}'s row was retired when the last open todo it named closed, so it reaches nothing, its key kept: \`retire\` removes the row and its key, and only a person's Change reach on Settings re-aims it`);
    }
    return row;
  };
  const needsTodos = (c: Credential): Credential => {
    if (c.todos.length === 0) throw new Error(`${c.envVar}'s row names no todos, so it reaches every session of its jobs: its reach is a person's setting on Settings, never this tool's`);
    return c;
  };
  /** A todo of this product, by ref. */
  const todoOf = async (ref: string): Promise<Todo> => {
    const todo = await getTodo(normalizeRef(ref));
    if (!todo) throw new Error(`no todo ${normalizeRef(ref)}`);
    if (todo.productId !== productId) throw new Error(`${todo.ref} is another product's todo: credential_reach never touches a todo of another product`);
    return todo;
  };
  /**
   * The Do sessions on `todo` that put `question` to this product's ops
   * manager: by a route it reached live, or held for it. Only a question
   * the platform routed counts, so neither the ops manager nor words in a
   * todo can name the todo a key goes to.
   */
  const askingDos = async (todo: Todo, question: string): Promise<string[]> => {
    const routed = await routedAskers(productId, "ops_manager", todo.ref, question);
    const held = (await heldQuestionsAsked(todo.id, "ops_manager", question)).filter((q) => !q.heldOn || q.heldOn === productId);
    const askers = [...new Set([...routed.map((r) => r.askerId), ...held.map((q) => q.sessionId)])];
    const dos: string[] = [];
    for (const id of askers) {
      const s = await getSession(id);
      if (s && s.altitude === "todo" && s.attachId === todo.id && s.job === "do") dos.push(id);
    }
    return dos;
  };
  /** The todos `refs` names, by id, each one the row names. */
  const onRow = async (row: Credential, refs: string[]): Promise<string[]> => {
    const ids: string[] = [];
    for (const ref of refs) {
      const todo = await todoOf(ref);
      if (!row.todos.includes(todo.id)) throw new Error(`${todo.ref} is not on ${row.envVar}'s row`);
      ids.push(todo.id);
    }
    return ids;
  };
  /** `write` on the row as `list` read it, refused in the tool's words where the row moved or another write of it is under way (AFK-12112, AFK-12591). */
  const unlessMoved = async <T>(row: Credential, write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (err) {
      if (!(err instanceof ReachMoved)) throw err;
      throw new Error(`${row.envVar}'s row changed while this call ran, a todo's close or a person's change, so nothing was changed: \`list\` again and act on the row as it is now`);
    }
  };
  /** The row's todos set to `todos`, only while it still names what `list` read (AFK-12112), its copies following. */
  const moveTodos = (row: Credential, todos: string[]): Promise<Credential> =>
    unlessMoved(row, () =>
      narrowCredential({
        credential: row,
        jobs: row.jobs,
        todos,
        move: (from, to, change) => moveCredentialReach(row.id, from, to, change),
        settle: (failed) => settleCredentialReach(row.id, failed),
        end: endCredentialChange,
      }),
    );
  const record = async (what: "product.credential.update" | "product.credential.remove", value: Record<string, unknown>) => {
    await recordSettingWrite({ person: null, scope: `product:${productId}`, what, value: { by: { session: sessionId, job: "ops_manager" }, ...value } });
  };
  const retire = async (row: Credential, reaches: { what: string; delivered_environment: boolean }, action: string) => {
    const open = [];
    for (const id of row.todos) {
      const t = await getTodo(id);
      if (t?.state === "open") open.push(t.ref);
    }
    if (open.length > 0) {
      throw new Error(`${row.envVar}'s row still names open ${open.join(", ")}: a row is retired only once every todo it names has closed, and never left naming no todos`);
    }
    const before = await refsOf(row.todos);
    await unlessMoved(row, () => removeCredentialRow(row, { claim: (change) => claimCredentialChange(row.id, change), remove: removeCredential }));
    await record("product.credential.remove", { id: row.id, envVar: row.envVar, action, reaches, todosBefore: before, todosAfter: [] });
    return { retired: row.envVar, todosBefore: before };
  };

  /** `remove`: the todos `refs` names off the row, retiring it where none would be left. */
  const remove = async (row: Credential, refs: string[] | undefined, reaches: { what: string; delivered_environment: boolean }) => {
    if (!refs) throw new Error("remove names the `todos` to take off the row");
    const gone = await onRow(row, refs);
    const left = row.todos.filter((id) => !gone.includes(id));
    if (left.length === 0) return retire(row, reaches, "remove");
    const before = await refsOf(row.todos);
    const after = await moveTodos(row, left);
    const todosAfter = await refsOf(after.todos);
    await record("product.credential.update", { id: row.id, envVar: row.envVar, action: "remove", reaches, todosBefore: before, todosAfter });
    return { removed: await refsOf(gone), variable: row.envVar, todos: todosAfter };
  };

  return [
    defTool(
      "credential_reach",
      DESCRIPTION,
      {
        action: z.enum(["list", "add", "remove", "retire"]),
        variable: z.string().regex(VAR).optional().describe("The key's variable, e.g. SCALEWAY_SECRET_KEY"),
        credential_id: z.string().min(1).max(64).optional().describe("The row's id, from list, where two rows of this product share the variable"),
        todo: z.string().min(1).max(40).optional().describe("add: the ref of the todo whose Do asked you for the key"),
        question: z.string().min(1).max(4000).optional().describe("add: that Do's question, verbatim from the message that routed it to you"),
        todos: z.array(z.string().min(1).max(40)).min(1).max(20).optional().describe("remove: the refs to take off the row"),
        reaches: z
          .object({
            what: z.string().trim().min(1).max(300).describe("What the key reaches, in your words"),
            delivered_environment: z.boolean().describe("true where it reaches a stg, a prd or an infrastructure workspace"),
          })
          .optional()
          .describe("Every action but list: what the key reaches"),
      },
      async (args) => {
        if (args.action === "list") {
          const rows = (await listCredentials(productId)).filter((c) => c.productId === productId);
          return JSON.stringify({
            credentials: await Promise.all(rows.filter((c) => c.todos.length > 0).map(rowView)),
            personsSettings: [...new Set(rows.filter((c) => c.todos.length === 0).map((c) => c.envVar))],
          });
        }
        const reaches = args.reaches;
        if (!reaches) throw new Error("say what the key reaches in `reaches`: what, and whether it is a delivered environment");
        if (reaches.delivered_environment) {
          throw new Error(`a key that reaches a delivered environment (${reaches.what}) stays a person's setting on Settings: credential_reach never moves it`);
        }
        const row = actsOn(await rowOf(args.variable, args.credential_id), args.action);

        if (args.action === "add") {
          if (!args.todo || !args.question) throw new Error("add names the asking Do's `todo` and its `question`, verbatim from the message that routed it to you");
          const todo = await todoOf(args.todo);
          if (todo.state !== "open") throw new Error(`${todo.ref} is closed: a key goes only to an open todo's Do`);
          if (todo.hold || (await filedByRole(todo, "ops_manager", productId))) {
            throw new Error(ownTodoRefusal(todo.ref));
          }
          const dos = await askingDos(todo, args.question);
          if (dos.length === 0) {
            throw new Error(`no Do on ${todo.ref} put that question to this product's ops manager: add only the todo of the Do whose routed question you name, with its text verbatim`);
          }
          const before = await refsOf(row.todos);
          if (row.todos.includes(todo.id)) return JSON.stringify({ unchanged: row.envVar, todos: before, next: `${todo.ref} already holds it: tell its Do to wait on the credential` });
          const after = await moveTodos(row, [...row.todos, todo.id]);
          const todosAfter = await refsOf(after.todos);
          await record("product.credential.update", {
            id: row.id,
            envVar: row.envVar,
            action: "add",
            question: { todo: todo.ref, text: args.question, askers: dos },
            reaches,
            todosBefore: before,
            todosAfter,
          });
          return JSON.stringify({
            added: todo.ref,
            variable: row.envVar,
            todos: todosAfter,
            next: `Answer ${todo.ref}'s Do: wait on the credential (${row.envVar}, scope product), which lifts now; its next spawn holds the key`,
          });
        }

        if (args.action === "remove") return JSON.stringify(await remove(row, args.todos, reaches));

        return JSON.stringify(await retire(row, reaches, "retire"));
      },
    ),
  ];
}
