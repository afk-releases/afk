/**
 * A tier wait's one read (AFK-472), apart from the park sweep so that
 * `wait_for` can ask it too — refusing a wait that is already met — without
 * the tool surface importing the session manager. Whether a commit read
 * carries the awaited one is `carriesCommit`'s, in `place-carries.ts`, and
 * the park sweep's read of each wait a tick is `health-reads.ts`'s.
 */

/** A `/health` that has not answered in this long is not there yet. */
const HEALTH_TIMEOUT_MS = 10_000;

/**
 * What a health URL answered (AFK-2733), told apart so that each caller says
 * what it does with each:
 * - `commit`: a 2xx JSON answer with a `commit`;
 * - `no_commit`: a 2xx answer without one, which no later answer of the same
 *   server will change;
 * - `client_error`: a 4xx, which a URL naming no such page gives (afk's own
 *   `/health` is its not-found page), but an ingress can give briefly too;
 * - `unanswered`: a 5xx, a refused connection or a timeout — not there yet.
 * `read` is what came back, cut short: the status, the content type and the
 * first 200 characters of the body. `why` is what kept an answer back
 * (AFK-10049): the 5xx's status, the timeout, or the error's code with the
 * address and port it dialled where it carries them, so a line can name the
 * path a read took.
 */
export type HealthRead =
  | { state: "commit"; commit: string }
  | { state: "no_commit" | "client_error"; read: string }
  | { state: "unanswered"; why: string };

const READ_CHARS = 200;

export async function readHealth(url: string): Promise<HealthRead> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    text = await res.text();
  } catch (e) {
    return { state: "unanswered", why: unansweredWhy(e) };
  }
  if (res.status >= 500 || res.status < 200) return { state: "unanswered", why: `answered ${res.status}` };
  const body = text.replace(/\s+/g, " ").trim();
  const read = `${res.status}, ${res.headers.get("content-type") ?? "no content type"}: ${
    body.length > READ_CHARS ? `${body.slice(0, READ_CHARS)}…` : body || "(empty)"
  }`;
  if (!res.ok) return { state: "client_error", read };
  try {
    const json = JSON.parse(text) as { commit?: unknown } | null;
    if (json && typeof json.commit === "string" && json.commit.trim()) return { state: "commit", commit: json.commit.trim() };
  } catch {
    // Not JSON: an answer, without a commit.
  }
  return { state: "no_commit", read };
}

/**
 * What kept a fetch from answering: the timeout, or the code of the error
 * under fetch's own `fetch failed` (the first of an AggregateError's, one
 * per address dialled) with its `address` and `port`.
 */
function unansweredWhy(e: unknown): string {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return `no answer in ${HEALTH_TIMEOUT_MS / 1000} s`;
  let cause = (e as { cause?: unknown } | null)?.cause ?? e;
  if (cause instanceof AggregateError && cause.errors.length > 0) cause = cause.errors[0];
  const c = (cause ?? {}) as { code?: unknown; address?: unknown; port?: unknown; message?: unknown };
  const what = typeof c.code === "string" ? c.code : typeof c.message === "string" ? c.message : String(cause);
  const at = typeof c.address === "string" ? ` at ${c.address}${typeof c.port === "number" ? `:${c.port}` : ""}` : "";
  return `${what}${at}`;
}

/**
 * The commit a tier's `/health` reports, or null where it does not answer
 * with one — also the release train's read of stg and prod (AFK-440), and
 * Releases'.
 */
export async function readHealthCommit(url: string): Promise<string | null> {
  const health = await readHealth(url);
  return health.state === "commit" ? health.commit : null;
}

/** Why a wait on this health URL will never be met, or null where it may yet be: a 2xx answer without a `commit`. */
export function healthNeverMet(url: string, health: HealthRead): string | null {
  return health.state === "no_commit"
    ? `${url} answers without a \`commit\`, so a wait on it would never be met — it read ${health.read}`
    : null;
}
