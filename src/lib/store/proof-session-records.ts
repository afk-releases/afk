import type { SettingWrite } from "../domain/delivery-chains";
import type { PgDb } from "./connection";
import { pressOf, settingWriteOf, type PressRow, type ProofSessionPress, type SettingWriteRow } from "./people";

/**
 * What one session's steps recorded as Proof session (AFK-13874), read back
 * by those steps alone: matched whole on the ref in each statement, so the
 * cap counts that ref's rows and no other's.
 */
export function makeProofSessionRecords(db: PgDb) {
  const listPressesOf = db.prepare("SELECT * FROM proof_session_presses WHERE ref = ? ORDER BY at DESC, seq DESC LIMIT ?");
  const listWritesPressedBy = db.prepare(
    `SELECT * FROM setting_writes
      WHERE person_id = ? AND value LIKE '%"pressedBy"%' AND (value::jsonb ->> 'pressedBy') = ?
      ORDER BY at DESC, id LIMIT ?`,
  );

  /** The presses one session's steps made as Proof session (AFK-13874), newest first: its ref matched whole. */
  async function listProofSessionPressesOf(ref: string, limit: number): Promise<ProofSessionPress[]> {
    return ((await listPressesOf.all(ref, limit)) as PressRow[]).map(pressOf);
  }

  /**
   * The settings writes one person, Proof session, made for one session's
   * steps (AFK-13874), newest first: their `pressedBy` matched whole. The
   * person is held too, so a person's write whose value happens to carry a
   * `pressedBy` key never matches.
   */
  async function listSettingWritesPressedBy(personId: string, ref: string, limit: number): Promise<SettingWrite[]> {
    return ((await listWritesPressedBy.all(personId, ref, limit)) as SettingWriteRow[]).map(settingWriteOf);
  }

  return { listProofSessionPressesOf, listSettingWritesPressedBy };
}
