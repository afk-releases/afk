import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { applyMemoryChanges, importMemoryOnce, listMemoryFiles, memoryFilesSince } from "./store/bound/memory";
import { getProduct, getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { liveSessions } from "./live-sessions";
import { type MemoryFile, type MemoryOwner } from "./store/memory";
import { isMemoryFile, MEMORY_INDEX, memoryIndex } from "./memory-sync";
import { MEMORY_ROOT } from "./repo-path";
import type { MemoryExchange, MemoryReply } from "./runner-protocol";
import { log } from "./log";

// The index is built where a runner can build it too (AFK-726); kept
// importable from here for what read it here before.
export { frontmatterOf, memoryIndex } from "./memory-sync";

/**
 * Auto memory, kept in afk (AFK-657, plan P7).
 *
 * Claude Code keeps a project's memory as files in a folder on one machine,
 * keyed by the session's working directory. afk names the folder instead
 * (`autoMemoryDirectory`): one per product, shared by its product and todo
 * sessions, and one per client for client sessions. The files live in the
 * store; the folder is a copy each session's runner keeps in step with it
 * (`memory-sync.ts`). Memory stays the SDK's files: nothing here turns it
 * into documents.
 */

/**
 * Whose memory a session reads and writes, or null for one on no product or
 * client. Asked at every memory exchange, so a live session answers from what
 * it holds, and only a session not live here reads its row.
 */
export async function memoryOwnerOf(sessionId: string): Promise<MemoryOwner | null> {
  // A live session answers from what it holds (AFK-726).
  const live = liveSessions.get(sessionId)?.memoryOwner();
  if (live) return await live;
  const session = await getSession(sessionId);
  if (!session) return null;
  if (session.altitude === "product") return { kind: "product", id: session.attachId };
  if (session.altitude === "todo") {
    const productId = (await getTodo(session.attachId))?.productId;
    return productId ? { kind: "product", id: productId } : null;
  }
  if (session.altitude === "client") return { kind: "client", id: session.attachId };
  return null;
}

/** The folder a session's settings name as its `autoMemoryDirectory`. */
export function memoryDirFor(owner: MemoryOwner): string {
  return path.join(/*turbopackIgnore: true*/ MEMORY_ROOT, `${owner.kind}s`, owner.id);
}

/**
 * Where Claude Code kept a working directory's memory before afk named the
 * folder: `~/.claude/projects/<the path, every other character a dash>/memory`.
 */
export function legacyMemoryDir(cwd: string, home = homedir()): string {
  return path.join(/*turbopackIgnore: true*/ process.env.CLAUDE_CONFIG_DIR ?? path.join(/*turbopackIgnore: true*/ home, ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
}

function readFolder(dir: string): MemoryFile[] {
  if (!existsSync(/*turbopackIgnore: true*/ dir)) return [];
  return readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== MEMORY_INDEX && isMemoryFile(e.name))
    .map((e) => ({ name: e.name, content: readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, e.name), "utf8") }));
}

/**
 * A product's memory from before AFK-657, read in once: the folder its
 * sessions wrote while they ran in its workspace. Clients had no folder of
 * their own (every client session shared `~/.afk`'s), so theirs were sorted
 * by hand when this landed, and nothing is read for them here.
 */
async function importLegacy(owner: MemoryOwner): Promise<void> {
  if (owner.kind !== "product") return;
  const product = await getProduct(owner.id);
  if (!product) return;
  const n = await importMemoryOnce(owner, () => readFolder(legacyMemoryDir(product.workspacePath)));
  if (n > 0) log.info("memory", `imported ${n} memory file(s) for ${product.name}`);
}

/**
 * One session's exchange with the store: its changes applied, and what its
 * folder should hold. A runner from before names no `since` and is sent
 * every file and `MEMORY.md`, as it always was; one that names it (null for
 * everything) is sent every name, the content changed since, and the
 * version to ask from next (AFK-726), in one read.
 */
export async function exchangeMemory(sessionId: string, req: MemoryExchange): Promise<MemoryReply> {
  const delta = req.since !== undefined;
  const owner = await memoryOwnerOf(sessionId);
  if (!owner) return delta ? { files: [], names: [], version: null } : { files: [] };
  await importLegacy(owner);
  const puts = (req.put ?? []).filter(
    (f) => typeof f?.name === "string" && typeof f.content === "string" && f.name !== MEMORY_INDEX && isMemoryFile(f.name),
  );
  const deletes = (req.delete ?? []).filter((n) => typeof n === "string" && n !== MEMORY_INDEX && isMemoryFile(n));
  if (puts.length > 0 || deletes.length > 0) await applyMemoryChanges(owner, puts, deletes);
  if (!delta) {
    const files = await listMemoryFiles(owner);
    return { files: [...files, { name: MEMORY_INDEX, content: memoryIndex(files) }] };
  }
  // Put back in the shape the store draws its times in; what is not a time
  // asks for all.
  const at = typeof req.since === "string" ? Date.parse(req.since) : NaN;
  const rows = await memoryFilesSince(owner, Number.isNaN(at) ? null : new Date(at).toISOString());
  const files = rows.flatMap((r) => (r.content === null ? [] : [{ name: r.name, content: r.content }]));
  const version = rows.reduce<string | null>((v, r) => (v === null || r.updatedAt > v ? r.updatedAt : v), null);
  return { files, names: rows.map((r) => r.name), version };
}
