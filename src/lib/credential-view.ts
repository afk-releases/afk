import { CREDENTIAL_JOBS, isCredentialJob, type Credential, type CredentialJob, type CredentialView } from "./domain/credentials";
import { getTodo } from "./store/bound/products";

/**
 * What a browser may see of a product's credentials (AFK-438): the variable,
 * the jobs, the todos it names by ref (AFK-1780) and when the file was
 * written, and whether it is retired (AFK-11139). The path stays behind with the contents, so nothing the routes
 * answer with points at a file. A todo gone from the store shows its id.
 */
export async function toCredentialViews(credentials: Credential[]): Promise<CredentialView[]> {
  return Promise.all(
    credentials.map(async ({ id, envVar, jobs, todos, writtenAt, createdAt, retiredAt }) => {
      const named = await Promise.all(todos.map(getTodo));
      return {
        id,
        envVar,
        jobs,
        todos: named.map((todo, i) => todo?.ref ?? todos[i]),
        writtenAt,
        createdAt,
        retiredAt,
        retired: retiredAt !== null || (todos.length > 0 && named.every((todo) => todo?.state !== "open")),
      };
    }),
  );
}

/** The jobs a credential reaches, as a request sends them, in the card's order. At least one. */
export function readCredentialJobs(raw: unknown): { jobs: CredentialJob[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "Pick at least one job." };
  const unknown = raw.find((job) => !isCredentialJob(job));
  if (unknown !== undefined) return { error: `No job called ${String(unknown)}.` };
  return { jobs: CREDENTIAL_JOBS.filter((job) => raw.includes(job)) };
}

/**
 * The todos a credential names, as a request sends them (AFK-1780): refs or
 * ids, absent for none. The store checks each is on the product.
 */
export function readCredentialTodos(raw: unknown): { todos: string[] } | { error: string } {
  if (raw === undefined || raw === null) return { todos: [] };
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string")) return { error: "Name todos by ref, e.g. AFK-12." };
  return { todos: [...new Set((raw as string[]).map((t) => t.trim()).filter(Boolean))] };
}
