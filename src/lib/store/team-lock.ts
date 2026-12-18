import type { PgDb } from "./connection";

/**
 * Whether the team is still there, its row held FOR SHARE to the end of the
 * caller's transaction, so `removeTeam`'s FOR UPDATE waits for it
 * (AFK-14415): every write naming a team takes it inside its transaction,
 * so a removal either waits for the write, then removes the people, notes,
 * Guest links and pending Guests it wrote, a filed conversation staying,
 * or refuses where it was an Ask's block on the team (AFK-14504), or the
 * write finds no team (AFK-14467). Its own module, so the store's
 * teams, team item and roles areas share it without importing each other.
 */
export async function lockTeamIn(db: PgDb, id: string): Promise<boolean> {
  return !!(await db.prepare("SELECT id FROM teams WHERE id = ? FOR SHARE").get(id));
}
