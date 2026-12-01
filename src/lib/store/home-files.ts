import type { PgDb } from "./connection";
import type { makeRetention } from "./retention";

/**
 * What the rows name under `AFK_HOME` (AFK-4950): each row that names a file
 * or a directory on the home volume, with what places it there. `home-files.ts`
 * turns these into paths and looks for each. Read once at boot, never on a
 * request.
 */
export interface HomeFileRows {
  /** A journey recording's clip, cast and HAR, under `clips/journeys/<journey>/`. */
  recordings: { id: string; journeyId: string; file: string | null; castFile: string | null; harFile: string | null }[];
  /** A demo slide's clip not yet deleted, under `clips/<deck>/` (ADR 0050). */
  slides: { id: string; deckId: string; file: string }[];
  /** A still's screenshot, under `stills/`. */
  stills: { id: string; file: string }[];
  /**
   * A session whose CLI transcript the hub keeps, under
   * `cells/transcripts/<session>/`: revivable, with a CLI conversation and
   * neither mid-turn nor idle, as retention's `keptTranscripts` decides it.
   */
  transcripts: { id: string; cliSessionId: string }[];
  /** Each unarchived repo of an active product: its bare repo under `git/` and its checkout under `products/`. */
  repos: { id: string; slug: string; name: string }[];
  /** A credential's file, where its row keeps a path rather than an OpenBao reference. */
  credentials: { id: string; path: string }[];
  /** An account's key file, where its row keeps a path. */
  accounts: { id: string; path: string }[];
}

export function makeHomeFiles(db: PgDb, retention: Pick<ReturnType<typeof makeRetention>, "keptTranscripts">) {
  const recordings = db.prepare(
    `SELECT id, journey_id, file, cast_file, har_file FROM journey_recordings
      WHERE file IS NOT NULL OR cast_file IS NOT NULL OR har_file IS NOT NULL ORDER BY id`,
  );
  const slides = db.prepare(`SELECT id, deck_id, clip_file FROM demo_slides WHERE clip_file IS NOT NULL AND clip_deleted_at IS NULL ORDER BY id`);
  const stills = db.prepare(`SELECT id, file FROM stills WHERE file IS NOT NULL ORDER BY id`);
  const repos = db.prepare(
    `SELECT r.id, p.slug, r.name FROM product_repos r JOIN products p ON p.id = r.product_id
      WHERE r.archived_at IS NULL AND p.status = 'active' ORDER BY r.id`,
  );
  const credentials = db.prepare(`SELECT id, file_path FROM credentials ORDER BY id`);
  const accounts = db.prepare(`SELECT id, token_path FROM accounts ORDER BY id`);

  return {
    /** Every row that names something under `AFK_HOME`, by kind. */
    async homeFileRows(): Promise<HomeFileRows> {
      type Rec = { id: string; journey_id: string; file: string | null; cast_file: string | null; har_file: string | null };
      return {
        recordings: ((await recordings.all()) as Rec[]).map((r) => ({ id: r.id, journeyId: r.journey_id, file: r.file, castFile: r.cast_file, harFile: r.har_file })),
        slides: ((await slides.all()) as { id: string; deck_id: string; clip_file: string }[]).map((r) => ({ id: r.id, deckId: r.deck_id, file: r.clip_file })),
        stills: (await stills.all()) as { id: string; file: string }[],
        transcripts: (await retention.keptTranscripts()).map((r) => ({ id: r.sessionId, cliSessionId: r.cliSessionId })),
        repos: (await repos.all()) as { id: string; slug: string; name: string }[],
        credentials: ((await credentials.all()) as { id: string; file_path: string }[]).map((r) => ({ id: r.id, path: r.file_path })),
        accounts: ((await accounts.all()) as { id: string; token_path: string }[]).map((r) => ({ id: r.id, path: r.token_path })),
      };
    },
  };
}
