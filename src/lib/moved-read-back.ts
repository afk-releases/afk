import { readFile } from "node:fs/promises";
import { bao, kvRead, openBaoConfig, serverLogin, sessionLogin, type OpenBaoConfig } from "./openbao";

/**
 * Reading a moved secret back from OpenBao (AFK-10955): whether OpenBao
 * holds the value a file the move left still holds, so an Admin's press
 * deletes the file only where it does. Neither value leaves this module.
 */

/** Where a moved secret went in OpenBao, and how the file's text reads as its value. */
export interface MovedTo {
  mount: string;
  kvPath: string;
  /** `fields`: a JSON object's fields, or the text as `value`; `account`: a JSON object, or the trimmed text as `token`; `{ field }`: the whole text in that field. */
  reads: "fields" | "account" | { field: string };
}

/** A JSON object's fields, each as a string; null where the text is not a JSON object. */
function jsonFields(text: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const isObject = typeof parsed === "object" && parsed !== null;
  if (!isObject || Array.isArray(parsed)) return null;
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
}

/** A file's text as the move read it into OpenBao. */
export function fieldsOf(text: string, reads: MovedTo["reads"]): Record<string, string> {
  if (typeof reads === "object") return { [reads.field]: text };
  return jsonFields(text) ?? (reads === "account" ? { token: text.trim() } : { value: text.trim() });
}

/** The same fields with the same values, whatever their order. */
function same(a: Record<string, string>, b: Record<string, string>): boolean {
  const flat = (o: Record<string, string>) => JSON.stringify(Object.entries(o).map(([k, v]) => [k, String(v)]).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return flat(a) === flat(b);
}

/**
 * Read a file's secret back from OpenBao: null where OpenBao holds the
 * value the file holds, otherwise why the file can't be deleted. Neither
 * value leaves this function.
 */
export async function readBack(entry: { file: string; to: MovedTo | null }): Promise<string | null> {
  if (!entry.to) return "afk didn't record where its secret went, so it can't read it back";
  const held = await heldAt(entry.to);
  if (typeof held === "string") return held;
  let text: string;
  try {
    text = await readFile(/*turbopackIgnore: true*/ entry.file, "utf8");
  } catch {
    return "afk can't read the file";
  }
  return same(fieldsOf(text, entry.to.reads), held) ? null : "OpenBao holds a different value from the file's";
}

/**
 * A working copy's owner and job, from its path (`<scope>/products/<id>/<job>/<var>`):
 * afk's server writes the working mount but reads it only as a session of
 * that job would, as `readCredentialValuesAsJob` does.
 */
function workingReader(to: MovedTo): { productId: string; clientId: string; job: string } | null {
  const m = to.mount === "working" ? /^[^/]+\/(products|clients)\/([^/]+)\/([^/]+)\//.exec(to.kvPath) : null;
  if (!m) return null;
  return m[1] === "products" ? { productId: m[2], clientId: "", job: m[3] } : { productId: "", clientId: m[2], job: m[3] };
}

/** What OpenBao holds at `to`, read as the server, or as the job a working copy is for, whose token goes at once. */
async function readAt(to: MovedTo, config: OpenBaoConfig): Promise<Record<string, string> | null> {
  const reader = workingReader(to);
  if (!reader) return kvRead(await serverLogin(config), to.mount, to.kvPath, config);
  const { token } = await sessionLogin({ sub: `afk-server:${reader.job}`, ...reader }, config);
  try {
    return await kvRead(token, to.mount, to.kvPath, config);
  } finally {
    await bao("POST", "auth/token/revoke-self", token, undefined, config).catch(() => {});
  }
}

/** What OpenBao holds where a secret went, or why it can't be read. */
async function heldAt(to: MovedTo): Promise<Record<string, string> | string> {
  const config = openBaoConfig();
  if (!config) return "this afk is not on OpenBao";
  let held: Record<string, string> | null;
  try {
    held = await readAt(to, config);
  } catch {
    return "afk can't read it back from OpenBao just now";
  }
  return held ?? "OpenBao no longer holds its secret";
}
