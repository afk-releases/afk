import { access } from "node:fs/promises";

/**
 * Whether anything stands at `file`, asked through `node:fs/promises`: on a
 * hub a bare repo, a checkout and the secrets directory sit on the replicas'
 * shared volume, where a new leader's first metadata calls wait seconds, so a
 * synchronous `existsSync` there holds the server's thread (AFK-14252).
 */
export async function exists(file: string): Promise<boolean> {
  return await access(/*turbopackIgnore: true*/ file).then(
    () => true,
    () => false,
  );
}
