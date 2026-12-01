import type { PgDb } from "./connection";

/** Whose memory a file is: a product's, shared by its product and todo sessions, or a client's. */
export interface MemoryOwner {
  kind: "product" | "client";
  id: string;
}

/** One of an owner's memory files, by its file name in the folder. */
export interface MemoryFile {
  name: string;
  content: string;
}

/**
 * One of an owner's memory files as a delta reads it: its name and when it
 * last changed always, its content only if it changed since the time asked.
 */
export interface MemoryFileSince {
  name: string;
  content: string | null;
  updatedAt: string;
}

/**
 * Each product's and each client's auto-memory files (AFK-657), so memory
 * outlives the machine a session wrote it on. The SDK keeps them as files in
 * the folder afk names with `autoMemoryDirectory`; a session's runner fills
 * that folder from here at start and pushes every change back. `MEMORY.md`
 * is never stored: it is generated from the files (`memory.ts`).
 *
 * `memory_imports` marks an owner whose old machine-local folder has been
 * read in, so the import happens once and a file deleted since stays gone.
 */
export function makeMemory(db: PgDb) {
  // Newest first, both reads (AFK-1968): the index keeps the newest where it
  // has no room for all, and a runner's index follows the order of the names.
  const list = db.prepare(
    `SELECT name, content FROM memory_files WHERE owner_kind = ? AND owner_id = ? ORDER BY updated_at DESC, name`,
  );
  // `updated_at` comes back as an ISO string (`driver.ts`), so a version
  // reads the same as the version a session was handed.
  const changedSince = db.prepare(`
    SELECT name, updated_at AS "updatedAt",
           CASE WHEN @since::timestamptz IS NULL OR updated_at > @since::timestamptz THEN content END AS content
      FROM memory_files WHERE owner_kind = @kind AND owner_id = @id ORDER BY updated_at DESC, name
  `);
  const put = db.prepare(`
    INSERT INTO memory_files (owner_kind, owner_id, name, content)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (owner_kind, owner_id, name) DO UPDATE SET
      content = excluded.content,
      updated_at = statement_timestamp()
    WHERE memory_files.content IS DISTINCT FROM excluded.content
  `);
  const imported = db.prepare(`SELECT 1 FROM memory_imports WHERE owner_kind = ? AND owner_id = ?`);
  const markImported = db.prepare(
    `INSERT INTO memory_imports (owner_kind, owner_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );

  /** An owner's memory files, newest first. */
  async function listMemoryFiles(owner: MemoryOwner): Promise<MemoryFile[]> {
    return (await list.all(owner.kind, owner.id)) as MemoryFile[];
  }

  /**
   * Every one of an owner's files, newest first, with when it last changed, and the
   * content of those changed after `since` (all of them when `since` is
   * null), in one read (AFK-726): a runner that holds the rest learns what
   * was deleted from the names and what changed from the content, without a
   * read per file or every file's content at every exchange.
   */
  async function memoryFilesSince(owner: MemoryOwner, since: string | null): Promise<MemoryFileSince[]> {
    return (await changedSince.all({ kind: owner.kind, id: owner.id, since })) as MemoryFileSince[];
  }

  /**
   * Apply one session's changes to its owner's files, in one statement
   * (AFK-727), so all of them land or none. Last writer wins, and within one
   * change set the last put of a name; a name put and deleted is deleted, as
   * the puts went first when each was a statement of its own.
   */
  async function applyMemoryChanges(owner: MemoryOwner, puts: MemoryFile[], deletes: string[]): Promise<void> {
    if (puts.length === 0 && deletes.length === 0) return;
    const gone = new Set(deletes);
    const last = [...new Map(puts.map((f) => [f.name, f.content])).entries()]
      .filter(([name]) => !gone.has(name))
      .map(([name, content]) => ({ name, content }));
    await db
      .prepare(
        `WITH gone AS (
           DELETE FROM memory_files
            WHERE owner_kind = @kind AND owner_id = @id AND name IN (SELECT json_array_elements_text(@deletes::json))
         )
         INSERT INTO memory_files (owner_kind, owner_id, name, content)
         SELECT @kind, @id, f.name, f.content FROM json_to_recordset(@puts::json) AS f(name text, content text)
         ON CONFLICT (owner_kind, owner_id, name) DO UPDATE SET
           content = excluded.content,
           updated_at = statement_timestamp()
         WHERE memory_files.content IS DISTINCT FROM excluded.content`,
      )
      .run({ kind: owner.kind, id: owner.id, deletes: JSON.stringify(deletes), puts: JSON.stringify(last) });
  }

  /** Owners this process has seen imported: once imported, always imported. */
  const importedOwners = new Set<string>();

  const importFiles = db.transaction(async (owner: MemoryOwner, files: MemoryFile[]) => {
    if (await imported.get(owner.kind, owner.id)) return 0;
    await markImported.run(owner.kind, owner.id);
    const have = new Set((await listMemoryFiles(owner)).map((f) => f.name));
    let n = 0;
    for (const f of files) {
      if (have.has(f.name)) continue;
      await put.run(owner.kind, owner.id, f.name, f.content);
      n++;
    }
    return n;
  });

  /**
   * Read an owner's old folder in, once: `read` is called only if this owner
   * has never been imported, and its files are added beside any already
   * stored rather than over them.
   *
   * It is asked at every memory exchange, which is every Bash, Write or Edit
   * call, so the answer is remembered, and asked outside a transaction
   * first: only an owner never imported reads its folder and then takes the
   * transactions' lock to import it (AFK-718).
   */
  async function importMemoryOnce(owner: MemoryOwner, read: () => MemoryFile[]): Promise<number> {
    const key = `${owner.kind}:${owner.id}`;
    if (importedOwners.has(key)) return 0;
    if (!(await imported.get(owner.kind, owner.id))) {
      const n = await importFiles(owner, read());
      importedOwners.add(key);
      return n;
    }
    importedOwners.add(key);
    return 0;
  }

  return { listMemoryFiles, memoryFilesSince, applyMemoryChanges, importMemoryOnce };
}
