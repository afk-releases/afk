import { DEFAULT_ACCOUNT_TOKEN_PATH } from "../repo-path";
import { clientSlug } from "../client-slug";
import type { Driver } from "./driver-types";
import { BASELINE } from "./baseline";
import { AFK_PROSE, DOC_TEXT, TODO_TEXT } from "./prose";
import { cancelCompactions } from "./event-compaction";
import type { ListedTodo } from "../domain/todos";
import type { OrderEpic } from "../domain/roadmap";
import { mergeAskerPushes, recoverReasons, type OldQuestionPush, type ReasonlessWithdrawal, type WithdrawCall } from "./inbox-cutover";
import { readMigrationFiles, type StepCode } from "./migration-files";
import { stampSpendHistory } from "./spend-history";
import { offerFoundWork } from "./epic-claims";
import { overDriver, REPRICE_FROM, repriceCutStreams } from "./meter-reprice";
import { repricePreemptedCuts } from "./meter-preempted";
import type { PgMigration } from "./migration-types";
export type { PgMigration } from "./migration-types";

/**
 * The legacy steps, numbered by hand, closed at `LAST_LEGACY_VERSION`
 * (AFK-2025): a new step is a file in `pg-migrations/`, and
 * `migration-files.test.ts` refuses one appended here.
 */
export const LEGACY_MIGRATIONS: PgMigration[] = [
  {
    version: 1,
    name: "baseline: SQLite's migrations 1-100",
    sql: BASELINE,
    // SQLite's migration 54 seeded the existing Claude account, under a
    // fixed id so a fresh store and the live board agree about it. A fresh
    // store names it neutrally, since nobody holds it there (AFK-1556); a
    // store that already ran this keeps the name it was given.
    seed: async (tx) => {
      await tx.query(
        "INSERT INTO accounts (id, name, token_path, is_default) VALUES ('default', 'Default', $1, 1)",
        [DEFAULT_ACCOUNT_TOKEN_PATH],
      );
    },
  },
  {
    version: 2,
    name: "todos.ask_steps and ask_due — an ask is numbered steps, with an optional due date (AFK-684)",
    // AFK-684. An ask's one action, `hold_action`, put the whole act into a
    // line, and the pane read as a wall of blue. An ask is now 1 to 8 steps,
    // each one act with every value written in, kept as a JSON array; a step
    // may carry a paste slot, a key the pane saves on the Credentials card.
    // An ask filed before reads its `hold_action` as one step until the ops
    // manager rewrites it. `ask_due` is a lapse the ops manager knows, such
    // as an invitation's, which the Inbox orders by. `ask_url` and
    // `ask_where` stop being written or read, and stay for the baseline to
    // drop.
    // Steps are a JSON array the store writes and
    // reads whole and never queries into, so text rather than jsonb.
    sql: `
      ALTER TABLE todos ADD COLUMN ask_steps text;
      ALTER TABLE todos ADD COLUMN ask_due timestamptz(3);
    `,
  },  {
    version: 3,
    name: "todos drops the invite and ask_url/ask_where columns nothing reads since AFK-682 and AFK-684 (AFK-653)",
    contracts: {
      oldest: 2,
      why: "The release before reads the invite columns no more than ask_url and ask_where: AFK-682 stopped reading the first before step 2 landed, and step 2's own commit (AFK-684) stopped reading the second. A release from before step 2 still selects them.",
    },
    // The SQLite store kept them, because dropping a column there rebuilt
    // the table; the board's copy from it left them behind.
    sql: `
      ALTER TABLE todos
        DROP COLUMN invite_woken_at,
        DROP COLUMN invite_settled_at,
        DROP COLUMN invite_held_on,
        DROP COLUMN invite_held_session,
        DROP COLUMN invite_held_at,
        DROP COLUMN invite_held_lapses_at,
        DROP COLUMN ask_url,
        DROP COLUMN ask_where;
    `,
  },
  {
    version: 4,
    name: "the sitting's cutover — Dos' questions and Ops policy amendments leave open decks for the Inbox (AFK-687)",
    // Data only, once.
    sql: `
      UPDATE todos SET wait_on = '{"kind":"card"}'::jsonb
       WHERE wait_on ->> 'kind' = 'sitting';
      UPDATE demo_slides
         SET outcome = 'withdrawn', note = 'moved to the Inbox (AFK-687)', answered_at = statement_timestamp()
       WHERE (outcome IS NULL OR outcome = 'waiting')
         AND deck_id IN (SELECT id FROM demo_decks WHERE held_at IS NULL)
         AND (kind = 'amendment'
              OR (kind = 'question' AND NOT EXISTS (
                    SELECT 1 FROM deferred_questions q JOIN sessions s ON s.id = q.session_id
                     WHERE q.id = demo_slides.question_id
                       AND s.altitude <> 'todo' AND s.mode IN ('architecture', 'ux', 'tech_lead', 'ux_manager', 'product_manager'))));
    `,
  },
  {
    version: 5,
    name: "inbox_pushes — the record of each Inbox item's push (AFK-686)",
    // AFK-686. A new Inbox item pushes once, several within a minute push as
    // one, a seen item never pushes, and acting on one closes its
    // notification. The Inbox itself is read fresh and stores nothing, so
    // this is the one thing that remembers, across a restart, which items
    // were pushed (and under which notification tag), which the user has
    // seen, and which have left. A row is keyed by the item's Inbox key and
    // holds its current appearance: an item that leaves and comes back
    // later starts its row over.
    sql: `
      CREATE TABLE inbox_pushes (
        key        text PRIMARY KEY,
        appearance text,
        arrived_at timestamptz(3) NOT NULL,
        pushed_at  timestamptz(3),
        seen_at    timestamptz(3),
        tag        text,
        gone_at    timestamptz(3),
        cleared_at timestamptz(3)
      );
      CREATE INDEX idx_inbox_pushes_tag ON inbox_pushes (tag);
    `,
  },
  {
    version: 6,
    name: "landings, check_runs and product_repos.lander — afk's lander (AFK-648)",
    // AFK-648, ADR 0059. A session lands a repo on the lander by pushing its
    // branch to afk's remote and calling `land`; the lander rebases, runs the
    // repo's `.afk/checks.yaml`, fast-forwards and pushes. `landings` is the
    // record of each request and how it ended, `check_runs` of each check it
    // ran, at a landing or on a schedule (AFK-637's Repos card reads both).
    // `product_repos.lander` is the per-repo opt-in, and afk's own repos opt
    // in here: every other product's repo moves once its Ops policy names
    // `land` (settled with AFK-630, 10 Oct 2026).
    sql: `
      ALTER TABLE product_repos ADD COLUMN lander integer NOT NULL DEFAULT 0;
      UPDATE product_repos SET lander = 1
        WHERE product_id IN (SELECT id FROM products WHERE slug = 'afk');
      CREATE TABLE landings (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        repo_name  text NOT NULL,
        session_id text,
        ref        text NOT NULL,
        branch     text NOT NULL,
        head_sha   text NOT NULL,
        state      text NOT NULL CHECK (state IN ('queued', 'running', 'landed', 'opened', 'nothing', 'conflict', 'failed', 'interrupted')),
        step       text,
        landed_sha text,
        result     text,
        created_at timestamptz(3) NOT NULL,
        started_at timestamptz(3),
        ended_at   timestamptz(3)
      );
      CREATE INDEX idx_landings_repo ON landings (product_id, repo_name, created_at);
      CREATE INDEX idx_landings_state ON landings (state);
      CREATE INDEX idx_landings_landed ON landings (product_id, repo_name, landed_sha);
      CREATE TABLE check_runs (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        repo_name  text NOT NULL,
        landing_id text REFERENCES landings(id) ON DELETE CASCADE,
        name       text NOT NULL,
        kind       text NOT NULL CHECK (kind IN ('land', 'schedule')),
        sha        text NOT NULL,
        state      text NOT NULL CHECK (state IN ('running', 'passed', 'failed', 'timed_out', 'error')),
        output     text,
        started_at timestamptz(3) NOT NULL,
        ended_at   timestamptz(3)
      );
      CREATE INDEX idx_check_runs_landing ON check_runs (landing_id, started_at);
      CREATE INDEX idx_check_runs_check ON check_runs (product_id, repo_name, name, started_at);
      CREATE INDEX idx_check_runs_state ON check_runs (state);
    `,
  },
  {
    version: 7,
    name: "event payloads lose their \\u0000 escapes, and the todos on Activity get an index (AFK-653)",
    // Postgres only. A payload holding a \\u0000 escape makes `->>` throw for
    // any key it is asked, which failed every statement reading into one
    // under the real board's load on 10 Oct: the escape becomes U+FFFD, as
    // appendSessionEvent now writes it. And the Activity list read todos
    // whole for the few on Activity.
    sql: `
      UPDATE session_events SET payload = replace(payload::text, '\\u0000', '\\ufffd')::json
        WHERE strpos(payload::text, '\\u0000') > 0;
      CREATE INDEX idx_todos_on_activity ON todos (on_activity_at) WHERE on_activity_at IS NOT NULL;
    `,
  },
  {
    version: 8,
    name: "images and product_repos.toolchain — agent images (AFK-641)",
    // AFK-641, part P23 of AFK-634's plan. `images` records every build of an
    // agent image: afk's runner from an afk commit, the default toolchain,
    // and each product's toolchain and Compose service images from the inputs
    // at its repo's main, with the digest each made in Zot. A build is keyed by
    // its inputs, so the sweep never builds the same ones twice.
    // `product_repos.toolchain` names the repo whose devcontainer.json is its
    // product's toolchain, one per product.
    sql: `
      ALTER TABLE product_repos ADD COLUMN toolchain integer NOT NULL DEFAULT 0;
      CREATE TABLE images (
        id         text PRIMARY KEY,
        kind       text NOT NULL CHECK (kind IN ('runner', 'default', 'toolchain', 'service')),
        product_id text REFERENCES products(id) ON DELETE CASCADE,
        repo_name  text,
        name       text NOT NULL DEFAULT '',
        inputs     text NOT NULL,
        sha        text NOT NULL,
        repository text NOT NULL,
        digest     text,
        state      text NOT NULL CHECK (state IN ('building', 'built', 'failed', 'interrupted')),
        detail     text,
        output     text,
        created_at timestamptz(3) NOT NULL,
        ended_at   timestamptz(3)
      );
      CREATE INDEX idx_images_inputs ON images (kind, inputs);
      CREATE INDEX idx_images_product ON images (product_id, kind, created_at);
      CREATE INDEX idx_images_state ON images (state);
    `,
  },
  {
    version: 9,
    name: "sessions.presence_* — whether the user is in a session's turn, kept across adoption (AFK-741)",
    // AFK-741. A live session's presence (AFK-588, AFK-685) lived only in
    // the memory of the server that started it, so a server adopting its
    // runner after an install began with nobody present: a card raised in a
    // turn the user was in went to the Inbox. `presence_for` is how many
    // turn-ends the user's last act still covers, `presence_typed` that it
    // was typed into a turn already running, and `presence_last_turn` that
    // the turn that last ended was theirs.
    sql: `
      ALTER TABLE sessions ADD COLUMN presence_for integer NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN presence_typed integer NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN presence_last_turn integer NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 10,
    name: "idx_spend_product — a product's spend read by index (AFK-722)",
    // AFK-722. The ledger's rollups filter a product's rows on `spend`'s own
    // columns before attributing them, and the rows that name their product
    // are one of the four ways in; the others already had an index.
    sql: `CREATE INDEX idx_spend_product ON spend (product_id);`,
  },
  {
    version: 11,
    name: "runner_calls by created_at — the hourly prune (AFK-718)",
    // A finished call was pruned at every tool call, by a statement that
    // read the whole table; it is pruned hourly now, through this index.
    sql: `CREATE INDEX idx_runner_calls_created ON runner_calls (created_at);`,
  },
  {
    version: 12,
    name: "sessions.rest_read_seq — whether a session's reading was read, kept across adoption (AFK-752)",
    // AFK-752. A live session's reading (AFK-267) and whether anybody had
    // looked at it (AFK-266) lived only in the memory of the server that
    // started it. The reading is read back from its `rest` event; this is
    // the newest event seq at the moment someone read it, so a reading at
    // or before it was read.
    sql: `ALTER TABLE sessions ADD COLUMN rest_read_seq bigint;`,
  },
  {
    version: 13,
    name: "idx_sessions_runner_token, idx_events_session_type — a runner's every request, and one session's events of a type (AFK-726)",
    // AFK-726. Every request a runner makes is looked up by the hash of its
    // token, which no index held. And a read of one session's events of one
    // type — the cards-per-week measure's cards and the walk for their
    // replacements — sought `(session_id, seq)` and filtered every event the
    // session ever logged; `(session_id, type, seq)` seeks the type too.
    // `sessions` is small, so its index is built
    // plainly in the step's transaction; `session_events` is built outside
    // it, a partition at a time.
    sql: `CREATE INDEX IF NOT EXISTS idx_sessions_runner_token ON sessions (runner_token_hash);`,
    outside: (driver) => partitionedIndex(driver, "idx_events_session_type", "(session_id, type, seq)"),
  },
  {
    version: 14,
    name: "deferred_questions batch_id, position, withdrawn_reason — a stored batch stays a chain (AFK-761)",
    // AFK-761. A live `ask_questions` batch is a premised chain; stored, it
    // was rows that knew nothing of each other. A row stored before this has
    // no batch and is a batch of one. `withdrawn_reason` keeps what every
    // withdrawal already said, for the Inbox's settled rows (AFK-760).
    sql: `
      ALTER TABLE deferred_questions ADD COLUMN batch_id text;
      ALTER TABLE deferred_questions ADD COLUMN position integer;
      ALTER TABLE deferred_questions ADD COLUMN withdrawn_reason text;
      CREATE INDEX idx_deferred_questions_batch ON deferred_questions (batch_id) WHERE batch_id IS NOT NULL;
    `,
  },
  {
    version: 15,
    name: "inbox_pushes.opened_at, one record per asker, and withdrawal reasons recovered — the Inbox reads like mail (AFK-760)",
    // AFK-760. A row is unread until the user opens its item, which is not
    // seen (listed on screen). A stored question's item is its asker's now,
    // so the old per-question records merge under the asker's key, and a
    // withdrawal from before `withdrawn_reason` gets its reason back from the
    // asker's `withdraw_questions` call (`inbox-cutover.ts`). Install's
    // record goes with its row.
    // Its rewrites are `inbox-cutover.ts`'s.
    sql: `ALTER TABLE inbox_pushes ADD COLUMN opened_at timestamptz(3);`,
    seed: async (tx) => {
      const old = (
        await tx.query(
          `SELECT p.*, q.todo_id, q.session_id FROM inbox_pushes p
             JOIN deferred_questions q ON q.id = substr(p.key, length('question:') + 1)
            WHERE p.key LIKE 'question:%'`,
          [],
        )
      ).rows as unknown as OldQuestionPush[];
      for (const r of mergeAskerPushes(old)) {
        await tx.query(
          `INSERT INTO inbox_pushes (key, appearance, arrived_at, pushed_at, seen_at, tag, gone_at, cleared_at)
           VALUES ($1, NULL, $2, $3, $4, $5, $6, $7) ON CONFLICT (key) DO NOTHING`,
          [r.key, r.arrivedAt, r.pushedAt, r.seenAt, r.tag, r.goneAt, r.clearedAt],
        );
      }
      await tx.query("DELETE FROM inbox_pushes WHERE key LIKE 'question:%' OR key LIKE 'install:%'", []);

      const withdrawn = (
        await tx.query(
          `SELECT id, question, session_id, todo_id, withdrawn_at FROM deferred_questions
            WHERE withdrawn_at IS NOT NULL AND withdrawn_reason IS NULL`,
          [],
        )
      ).rows as unknown as (ReasonlessWithdrawal & { session_id: string; todo_id: string | null })[];
      const read = new Map<string, WithdrawCall[]>();
      for (const q of withdrawn) {
        const sessions = new Set([q.session_id]);
        if (q.todo_id) {
          const rows = (await tx.query("SELECT id FROM sessions WHERE altitude = 'todo' AND attach_id = $1", [q.todo_id])).rows;
          for (const row of rows) sessions.add(String(row.id));
        }
        const events: WithdrawCall[] = [];
        for (const id of sessions) {
          if (!read.has(id)) {
            const rows = (
              await tx.query(
                `SELECT payload, created_at FROM session_events
                  WHERE session_id = $1 AND type = 'sdk' AND payload::text LIKE '%withdraw_questions%'`,
                [id],
              )
            ).rows as unknown as WithdrawCall[];
            read.set(id, rows);
          }
          events.push(...read.get(id)!);
        }
        const reason = recoverReasons([q], events).get(q.id);
        if (reason) {
          await tx.query("UPDATE deferred_questions SET withdrawn_reason = $1 WHERE id = $2 AND withdrawn_reason IS NULL", [reason, q.id]);
        }
      }
    },
  },
  {
    version: 16,
    name: "resource_samples, resource_use — what each runner life and its product services use (AFK-739)",
    // AFK-739, for AFK-639's pod sizes. A sample every ten seconds of a
    // runner's tree (`source` 'session') or of the Compose services
    // attributed to it or to a product ('services'), kept a week; and one
    // row per runner life, or per product-day of services, which is the
    // registry the rollup sweep reads and, once summarised, the record kept
    // for good. No foreign keys: the record outlives a deleted session, and
    // a write here reaches nothing else.
    sql: `
      CREATE TABLE resource_samples (
        id         bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        run_id     text NOT NULL,
        source     text NOT NULL CHECK (source IN ('session', 'services')),
        at         timestamptz(3) NOT NULL,
        interval_s double precision NOT NULL,
        cpu_s      double precision NOT NULL,
        rss_bytes  bigint NOT NULL
      );
      CREATE INDEX idx_resource_samples_run ON resource_samples (run_id, source, at);
      CREATE TABLE resource_use (
        run_id             text NOT NULL,
        source             text NOT NULL CHECK (source IN ('session', 'services')),
        session_id         text,
        product_id         text,
        job                text,
        first_at           timestamptz(3) NOT NULL,
        last_at            timestamptz(3) NOT NULL,
        summarised_at      timestamptz(3),
        summarised_through timestamptz(3),
        started_at         timestamptz(3),
        ended_at           timestamptz(3),
        live_s             double precision,
        cpu_s              double precision,
        peak_rss_bytes     bigint,
        p95_cpu            double precision,
        peak_cpu           double precision,
        samples            integer,
        PRIMARY KEY (run_id, source)
      );
      CREATE INDEX idx_resource_use_last ON resource_use (last_at);
    `,
  },
  {
    version: 17,
    name: "environments — a product's integration and demo environments (AFK-637)",
    sql: `
      CREATE TABLE environments (
        id           text PRIMARY KEY,
        product_id   text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        name         text NOT NULL CHECK (name IN ('integration', 'demo')),
        namespace    text,
        sha          text,
        deck_id      text,
        state        text NOT NULL CHECK (state IN ('deploying', 'deployed', 'failed', 'stopped')),
        step         text,
        images       text,
        output       text,
        requested_by text,
        started_at   timestamptz(3),
        deployed_at  timestamptz(3),
        updated_at   timestamptz(3) NOT NULL,
        UNIQUE (product_id, name)
      );
    `,
  },
  {
    version: 18,
    name: "pg_trgm, and trigram indexes on todos' and documents' text (AFK-784)",
    // Postgres only: the SQLite store kept its LIKE, which scanned in process.
    sql: "",
    outside: trigramIndexes,
  },
  {
    version: 19,
    name: "inbox_stays and todos.closed_by — the Inbox's History, and who closed a todo (AFK-790)",
    // AFK-790. The Inbox has two tabs: Needs you, worked out live, and
    // History, which keeps every stay an item made in Needs you for good.
    // A stay is opened when its item arrives and closed when it leaves, with
    // the row History shows (From, Subject, snippet, how and by whom it
    // settled) written onto it once, so History reads one table a page at a
    // time. `inbox_pushes` still forgets a gone item after a day; its stays
    // do not. `todos.closed_by` says who closed a todo from now on: 'user',
    // 'check' (an ask's check), or the closing session's id. Null on a todo
    // closed before it, which History reads as "Done".
    sql: `
      CREATE TABLE inbox_stays (
        id         text PRIMARY KEY,
        key        text NOT NULL,
        arrived_at timestamptz(3) NOT NULL,
        gone_at    timestamptz(3),
        row        text
      );
      CREATE INDEX idx_inbox_stays_key ON inbox_stays (key, gone_at);
      CREATE INDEX idx_inbox_stays_gone ON inbox_stays (gone_at DESC, id DESC);
      ALTER TABLE todos ADD COLUMN closed_by text;
    `,
  },
  {
    version: 20,
    name: "clients.slug — what /c/<slug>/… names a client by (AFK-829)",
    // AFK-829. The switcher puts the scope in the path, and a product's is
    // its slug. A client gains one the same way: from its name, unique, and
    // frozen at creation. The clients that exist are given theirs here,
    // oldest first, so a collision suffixes the younger.
    // The index follows the backfill, in the seed.
    sql: "ALTER TABLE clients ADD COLUMN slug text;",
    seed: async (tx) => {
      const rows = (await tx.query("SELECT id, name FROM clients ORDER BY created_at, id", [])).rows as {
        id: string;
        name: string;
      }[];
      const taken: string[] = [];
      for (const r of rows) {
        const slug = clientSlug(r.name, taken);
        taken.push(slug);
        await tx.query("UPDATE clients SET slug = $1 WHERE id = $2", [slug, r.id]);
      }
      await tx.exec("CREATE UNIQUE INDEX idx_clients_slug ON clients (slug)");
    },
  },  {
    version: 21,
    name: "history_queries — a row per query_history call (AFK-652)",
    sql: `
      CREATE TABLE history_queries (
        id         bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        at         timestamptz(3) NOT NULL,
        session_id text NOT NULL,
        client_id  text,
        sql        text NOT NULL,
        rows       integer NOT NULL,
        ms         integer NOT NULL,
        cut        text CHECK (cut IN ('rows', 'bytes')),
        error      text
      );
      CREATE INDEX idx_history_queries_session ON history_queries (session_id, at);
    `,
  },
  {
    version: 22,
    name: "delivery_targets and deliveries — the one way a delivered environment changes (AFK-636)",
    // AFK-636, ADR 0064. A target is where a delivery may reach (a product's
    // stg, prd, an infrastructure workspace), its spec JSON the store writes
    // and reads whole, written only once the user accepts it on a card. A
    // delivery is one row per evaluation: its change set, carried through
    // its confirming call to how it ended — who asked, what changed, how it
    // was judged and the result. `pins` is what executing needs beyond the
    // change set (a Terraform run's id, each image's source). Gone with
    // their product.
    sql: `
      CREATE TABLE delivery_targets (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        name       text NOT NULL,
        spec       text NOT NULL,
        created_at timestamptz(3) NOT NULL,
        updated_at timestamptz(3) NOT NULL,
        UNIQUE (product_id, name)
      );
      CREATE TABLE deliveries (
        id           text PRIMARY KEY,
        product_id   text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        target       text NOT NULL,
        version      text NOT NULL,
        state        text NOT NULL CHECK (state IN ('evaluated', 'superseded', 'refused', 'declined', 'running', 'delivered', 'failed')),
        changes      text NOT NULL,
        change_text  text NOT NULL,
        pins         text NOT NULL DEFAULT '{}',
        session_id   text,
        job          text,
        what         text,
        judgement    text,
        output       text,
        created_at   timestamptz(3) NOT NULL,
        confirmed_at timestamptz(3),
        finished_at  timestamptz(3)
      );
      CREATE INDEX idx_deliveries_target ON deliveries (product_id, target, created_at);
      CREATE INDEX idx_deliveries_state ON deliveries (state);
    `,
  },
  {
    version: 23,
    name: "designs, their versions, files, stills and shares — designs hosted by afk (AFK-845)",
    // AFK-845, epic AFK-844. A design has one owner, as a document does. Every
    // publish is a version: its manifest, a line on what changed and who
    // published it. Files are stored once per content hash, so a version that
    // changes one board costs one board; a version names its files by path.
    // Stills stay empty until AFK-846 renders them. A share is a stored random
    // token, never a signature, so revoking it takes effect at once.
    sql: `
      CREATE TABLE designs (
        id                 text PRIMARY KEY,
        product_id         text REFERENCES products(id) ON DELETE CASCADE,
        client_id          text REFERENCES clients(id) ON DELETE CASCADE,
        todo_id            text REFERENCES todos(id) ON DELETE CASCADE,
        epic_id            text REFERENCES epics(id) ON DELETE CASCADE,
        session_id         text REFERENCES sessions(id) ON DELETE CASCADE,
        title              text NOT NULL,
        latest             integer NOT NULL DEFAULT 0,
        creator_session_id text,
        created_at         timestamptz(3) NOT NULL,
        updated_at         timestamptz(3) NOT NULL,
        CHECK (num_nonnulls(product_id, client_id, todo_id, epic_id, session_id) = 1)
      );
      CREATE INDEX idx_designs_product ON designs (product_id);
      CREATE INDEX idx_designs_client ON designs (client_id);
      CREATE INDEX idx_designs_todo ON designs (todo_id);
      CREATE INDEX idx_designs_epic ON designs (epic_id);
      CREATE INDEX idx_designs_session ON designs (session_id);
      CREATE TABLE design_versions (
        design_id  text NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
        version    integer NOT NULL,
        manifest   text NOT NULL,
        note       text NOT NULL,
        session_id text,
        created_at timestamptz(3) NOT NULL,
        PRIMARY KEY (design_id, version)
      );
      CREATE TABLE design_files (
        hash       text PRIMARY KEY,
        media_type text NOT NULL,
        size       integer NOT NULL,
        bytes      bytea NOT NULL
      );
      CREATE TABLE design_version_files (
        design_id text NOT NULL,
        version   integer NOT NULL,
        path      text NOT NULL,
        hash      text NOT NULL REFERENCES design_files(hash),
        PRIMARY KEY (design_id, version, path),
        FOREIGN KEY (design_id, version) REFERENCES design_versions(design_id, version) ON DELETE CASCADE
      );
      CREATE INDEX idx_design_version_files_hash ON design_version_files (hash);
      CREATE TABLE design_stills (
        design_id  text NOT NULL,
        version    integer NOT NULL,
        board      text NOT NULL,
        media_type text NOT NULL,
        bytes      bytea NOT NULL,
        created_at timestamptz(3) NOT NULL,
        PRIMARY KEY (design_id, version, board),
        FOREIGN KEY (design_id, version) REFERENCES design_versions(design_id, version) ON DELETE CASCADE
      );
      CREATE TABLE design_shares (
        id         text PRIMARY KEY,
        token      text NOT NULL UNIQUE,
        design_id  text NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
        version    integer NOT NULL,
        expires_at timestamptz(3) NOT NULL,
        revoked_at timestamptz(3),
        created_at timestamptz(3) NOT NULL
      );
      CREATE INDEX idx_design_shares_design ON design_shares (design_id);
    `,
  },
  {
    version: 24,
    name: "todos.sent_back_at, sent_back_reason, ask_raised_at — an ask can be sent back, and raised again (AFK-864)",
    sql: `
      ALTER TABLE todos ADD COLUMN sent_back_at timestamptz(3);
      ALTER TABLE todos ADD COLUMN sent_back_reason text;
      ALTER TABLE todos ADD COLUMN ask_raised_at timestamptz(3);
    `,
  },
  {
    version: 25,
    name: "policy_amendments.entry_writes — an amendment carries the auto-mode writes its derive makes (AFK-865)",
    // AFK-865. The exact `set_auto_mode` writes an amendment's derive will
    // make, as a JSON array of `EntryWrite`: shown on its Inbox card under
    // the policy edit, relayed word for word as the user's own at Accept,
    // and checked in place before its trust todo closes. '[]' on every row
    // this runs against: those were drafted before amendments named them.
    // Read whole and never queried into, so text rather than jsonb.
    sql: `ALTER TABLE policy_amendments ADD COLUMN entry_writes text NOT NULL DEFAULT '[]';`,
  },
  {
    version: 26,
    name: "deferred_questions.command — a command handed over off-turn is a stored card (AFK-890)",
    // AFK-890. A `request_command` raised in a turn the user did not start
    // is stored as a card rather than holding its session on the permission
    // slot, as a question has been since AFK-588: the call's input and the
    // product and ref the surface added, as JSON, which the card places at a
    // prompt. Null on every row this runs against: those are questions.
    // Read whole and never queried into, so text rather than jsonb.
    sql: `ALTER TABLE deferred_questions ADD COLUMN command text;`,
  },
  {
    version: 27,
    name: "till leases — a session leases a till paired with a Mac (AFK-645)",
    // AFK-645. A session leases a physical till as it leases a printer: a
    // `mac_jobs` row of kind 'till'.
    sql: `
      ALTER TABLE mac_jobs DROP CONSTRAINT mac_jobs_kind_check;
      ALTER TABLE mac_jobs ADD CONSTRAINT mac_jobs_kind_check CHECK (kind IN ('build', 'test', 'simulator', 'printer', 'till'));
    `,
  },
  {
    version: 28,
    name: "deferred_questions.card — a card's proposal raised off-turn is a stored card (AFK-891)",
    // AFK-891. A delivery, a delivery target, a production action or an
    // auto-mode entry put to a user who is not in the turn is stored as a
    // card rather than holding its session: the permission slot's tool name
    // and the proposal, as JSON. `card_used_at` is when the session's
    // identical call spent its answer, since an Accept is good once. Null on
    // every row this runs against.
    // The proposal is read whole and never queried into, so text rather than jsonb.
    sql: `ALTER TABLE deferred_questions ADD COLUMN card text;
      ALTER TABLE deferred_questions ADD COLUMN card_used_at timestamptz(3);`,
  },
  {
    version: 29,
    name: "deferred_questions and demo_slides design_id, design_version, design_board — a card or slide shows a pinned design (AFK-848)",
    // AFK-848. A question card and a demo slide name the afk design they are
    // about, in place of a canvas link: its id, the version pinned when it
    // was asked or added, and the board whose still they show. Three
    // columns rather than one link, so `finish_assembly` can ask whether a
    // still slide's design has its still in SQL. Null on every row this
    // runs against: their `canvas_url` stays, and still reads as a link.
    sql: `
      ALTER TABLE deferred_questions ADD COLUMN design_id text;
      ALTER TABLE deferred_questions ADD COLUMN design_version integer;
      ALTER TABLE deferred_questions ADD COLUMN design_board text;
      ALTER TABLE demo_slides ADD COLUMN design_id text;
      ALTER TABLE demo_slides ADD COLUMN design_version integer;
      ALTER TABLE demo_slides ADD COLUMN design_board text;
    `,
  },
  {
    version: 30,
    name: "cells, clients.cell_id — a hub's cells, and the cell that serves each client (AFK-811)",
    // AFK-811. A cell joins a hub with a join token and is kept here as its
    // agent last reported it; its token is signed, not stored, and
    // `forgotten_at` is what refuses it. Each client names the cell that
    // serves it, the way it names its Claude account. Null on every client
    // this runs against: no cell has joined anything yet.
    sql: `
      CREATE TABLE cells (
        id             text PRIMARY KEY,
        name           text NOT NULL,
        provider       text,
        cluster        text,
        pool_type      text,
        session_budget integer NOT NULL DEFAULT 0,
        chart_version  text,
        agent_version  text,
        architectures  text NOT NULL DEFAULT '[]',
        joined_at      timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        last_seen_at   timestamptz(3),
        forgotten_at   timestamptz(3)
      );
      ALTER TABLE clients ADD COLUMN cell_id text REFERENCES cells(id);
    `,
  },
  {
    version: 31,
    name: "alert_sources.kind takes 'vm_disk' — Colima's VM disk is a group the ops manager's alert poll watches (AFK-900)",
    // AFK-900. The VM-disk sweep's reading (`vm-disk.ts`), past 85%, wakes
    // the ops manager as well as listing an Inbox alert, so a night-time
    // fill reaches a session that can diagnose it. It is read from the
    // server's own memory rather than an API, so it needs no credential.
    sql: `
      ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
      ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk'));
    `,
  },
  {
    version: 32,
    name: "spend is Claude's alone — github_actions, ovh and subscription rows deleted, provider_ref dropped (AFK-925)",
    contracts: {
      oldest: 32,
      why: "Spend's collectors for github_actions, ovh and subscription wrote provider_ref and those sources until this step's commit (AFK-925), and the release before still does, so its writes fail.",
    },
    // AFK-925. Migration 34's three external sources (AFK-347) are gone with
    // their collectors: the user's word was that they "haven't really been
    // used and don't work properly anyway". Their rows go, so every total —
    // Spend, Metrics, a product's spend ceiling — is the CLI's own.
    // `provider_ref` and its unique index were those sources' idempotency
    // key and nothing else, so they go too, and the CHECK narrows back to
    // the three sources that can still write.
    sql: `
      DELETE FROM spend WHERE source IN ('github_actions', 'ovh', 'subscription');
      DROP INDEX idx_spend_provider_ref;
      ALTER TABLE spend DROP COLUMN provider_ref;
      ALTER TABLE spend DROP CONSTRAINT spend_source_check;
      ALTER TABLE spend ADD CONSTRAINT spend_source_check CHECK (source IN ('session', 'classifier', 'eval'));
    `,
  },
  {
    version: 33,
    name: "accounts name their provider — provider, provider_settings and model_map; every existing row is a subscription (AFK-839)",
    contracts: {
      oldest: 1,
      why: "A CHECK new on provider, a column this step adds with a default the CHECK takes. The release before never writes provider, so it runs on this.",
    },
    // AFK-839. An account is one payer for Claude: a subscription, an
    // Anthropic API key, Bedrock, and in time Agent Platform and Foundry.
    // `token_path` keeps its name and now names the credential, whatever
    // the provider's secret fields are. `provider_settings` (region,
    // project, resource) and `model_map` (first-party ID to the
    // provider's) are JSON objects.
    sql: `
      ALTER TABLE accounts ADD COLUMN provider text NOT NULL DEFAULT 'subscription'
        CHECK (provider IN ('subscription', 'anthropic', 'bedrock', 'vertex', 'foundry'));
      ALTER TABLE accounts ADD COLUMN provider_settings text NOT NULL DEFAULT '{}';
      ALTER TABLE accounts ADD COLUMN model_map text NOT NULL DEFAULT '{}';
    `,
  },
  {
    version: 34,
    name: "cells.environments, and an environment may be a Do's own — environments in cells (AFK-814)",
    contracts: {
      oldest: 1,
      why: "environments_name_check is restated as integration, demo or do-%, a superset of the list before. The release before writes only integration and demo, so it runs on this.",
    },
    // AFK-814. A cell's agent reports how it serves its clients'
    // environments (its short name, its domain, its ingress) as JSON, null
    // from an older agent. An environment is integration, demo, or a Do's
    // own short-lived one, `do-<ref>`, torn down when its landing lands.
    sql: `
      ALTER TABLE cells ADD COLUMN environments text;
      ALTER TABLE environments DROP CONSTRAINT environments_name_check;
      ALTER TABLE environments ADD CONSTRAINT environments_name_check CHECK (name IN ('integration', 'demo') OR name LIKE 'do-%');
    `,
  },
  {
    version: 35,
    name: "design_pdfs — a design version printed as one PDF at publish (AFK-973)",
    sql: `
      CREATE TABLE design_pdfs (
        design_id  text NOT NULL,
        version    integer NOT NULL,
        bytes      bytea NOT NULL,
        created_at timestamptz(3) NOT NULL,
        PRIMARY KEY (design_id, version),
        FOREIGN KEY (design_id, version) REFERENCES design_versions(design_id, version) ON DELETE CASCADE
      );
    `,
  },  {
    version: 36,
    name: "Clear design_pdfs so the backfill reprints them with their backgrounds (AFK-975)",
    sql: `DELETE FROM design_pdfs;`,
  },
  {
    version: 37,
    name: "The security lead's pass and vulnerability monitor (AFK-992)",
    // AFK-992. The security pass's stamp and schedule on the product, beside
    // the UX pass's. `vulnerability_findings` holds one row per product,
    // source, advisory, package and installed version the daily monitor has
    // read: `source` is `repo:<name>`, `image:<target>/<name>` or
    // `platform:<part>`. A finding is resolved once a scan of its source no
    // longer reads it, and opened again if one does. `woken_at` is when it
    // woke the security lead, and `triage` that role's verdict on it.
    // `vulnerability_scans` is each source's last scan, so a scan that could
    // not run says so rather than reading as clean.
    sql: `
      ALTER TABLE products ADD COLUMN last_security_pass_at timestamptz(3);
      ALTER TABLE products ADD COLUMN security_pass_interval_days integer;
      CREATE TABLE vulnerability_findings (
        id                bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        product_id        text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        source            text NOT NULL,
        advisory          text NOT NULL,
        package           text NOT NULL,
        installed_version text NOT NULL,
        fixed_version     text,
        severity          text NOT NULL CHECK (severity IN ('CRITICAL','HIGH','MEDIUM','LOW','UNKNOWN')),
        target            text,
        first_seen_at     timestamptz(3) NOT NULL,
        last_seen_at      timestamptz(3) NOT NULL,
        resolved_at       timestamptz(3),
        woken_at          timestamptz(3),
        triage            text CHECK (triage IN ('raised','filed','dismissed')),
        triage_note       text,
        triaged_at        timestamptz(3),
        UNIQUE (product_id, source, advisory, package, installed_version)
      );
      CREATE INDEX idx_vulnerability_findings_open ON vulnerability_findings (product_id, resolved_at);
      CREATE TABLE vulnerability_scans (
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        source     text NOT NULL,
        scanned_at timestamptz(3) NOT NULL,
        ok         boolean NOT NULL,
        error      text,
        findings   integer NOT NULL DEFAULT 0,
        PRIMARY KEY (product_id, source)
      );
    `,
  },
  {
    version: 38,
    name: "declared_tools and tool_calls — tools a product declares, and every call of one (AFK-991)",
    // AFK-991, T8 of AFK-988's plan. A declared tool is one command afk runs
    // inside a step's deployed workload, its spec JSON written whole, and
    // only once the user accepts it on a card. A call is one row per
    // attempt, whatever came of it — ran, refused, stored for the user's
    // yes, declined — with its arguments, the argv as it ran, who asked and
    // the output's tail: the record a delivery reads as evidence. Gone with
    // their product. Production actions retired into these (ADR 0049 as
    // amended); production_action_runs stays as their history.
    sql: `
      CREATE TABLE declared_tools (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        name       text NOT NULL,
        spec       text NOT NULL,
        created_at timestamptz(3) NOT NULL,
        updated_at timestamptz(3) NOT NULL,
        UNIQUE (product_id, name)
      );
      CREATE TABLE tool_calls (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        tool       text NOT NULL,
        step       text NOT NULL,
        args       text NOT NULL,
        command    text NOT NULL,
        session_id text,
        job        text,
        state      text NOT NULL CHECK (state IN ('running', 'ok', 'failed', 'refused', 'stored', 'declined')),
        reason     text,
        exit_code  integer,
        output     text,
        started_at timestamptz(3) NOT NULL,
        ended_at   timestamptz(3)
      );
      CREATE INDEX idx_tool_calls_product ON tool_calls (product_id, started_at);
      CREATE INDEX idx_tool_calls_state ON tool_calls (state);
    `,
  },  {
    version: 39,
    name: "gateway_requests and gateway_request_days — the egress gateway's request log (AFK-1000)",
    sql: `
      CREATE TABLE gateway_requests (
        ref        text PRIMARY KEY,
        cell_id    text NOT NULL,
        pod        text NOT NULL,
        at         timestamptz(3) NOT NULL,
        layer      text NOT NULL,
        session_id text,
        client_id  text,
        product_id text,
        job        text,
        host       text NOT NULL,
        method     text,
        path       text,
        status     integer NOT NULL,
        verdict    text NOT NULL CHECK (verdict IN ('allowed', 'refused', 'no-token', 'failed')),
        details    text,
        bytes_in   bigint NOT NULL,
        bytes_out  bigint NOT NULL,
        ms         integer
      );
      CREATE INDEX idx_gateway_requests_at ON gateway_requests (at);
      CREATE INDEX idx_gateway_requests_session ON gateway_requests (session_id, at);
      CREATE INDEX idx_gateway_requests_product ON gateway_requests (product_id, at);
      CREATE TABLE gateway_request_days (
        day        text NOT NULL,
        session_id text NOT NULL,
        host       text NOT NULL,
        verdict    text NOT NULL,
        client_id  text,
        product_id text,
        requests   bigint NOT NULL,
        bytes_in   bigint NOT NULL,
        bytes_out  bigint NOT NULL,
        PRIMARY KEY (day, session_id, host, verdict)
      );
      CREATE INDEX idx_gateway_request_days_product ON gateway_request_days (product_id, day);
    `,
  },
  {
    version: 40,
    name: "Reach: a client's products kept apart, grants between clients, and afk's reads (AFK-993)",
    // AFK-993, T13 of AFK-988's plan. `products_apart` is a client's opt-out
    // of cross-product reach. A grant lets one product's sessions read
    // another client's work (or a sibling's, where its client keeps its
    // products apart): one document, one named route to data, or a whole
    // product, which alone may also write. Revoking stamps the row and keeps
    // it. `afk_reads` is the log each client sees of afk's own sessions
    // reading its work under the shared hub's terms, and editing what afk
    // filed: never what was read, only what and by whom.
    sql: `
      ALTER TABLE clients ADD COLUMN products_apart boolean NOT NULL DEFAULT false;
      CREATE TABLE reach_grants (
        id                text PRIMARY KEY,
        reader_product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        owner_client_id   text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        width             text NOT NULL CHECK (width IN ('document', 'route', 'product')),
        product_id        text REFERENCES products(id) ON DELETE CASCADE,
        document_id       text REFERENCES documents(id) ON DELETE CASCADE,
        route             text,
        edit              boolean NOT NULL DEFAULT false,
        given_by          text NOT NULL,
        given_at          timestamptz(3) NOT NULL,
        revoked_by        text,
        revoked_at        timestamptz(3)
      );
      CREATE INDEX idx_reach_grants_reader ON reach_grants (reader_product_id);
      CREATE INDEX idx_reach_grants_owner ON reach_grants (owner_client_id);
      CREATE TABLE afk_reads (
        id         bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        at         timestamptz(3) NOT NULL,
        session_id text NOT NULL,
        client_id  text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        kind       text NOT NULL CHECK (kind IN ('read', 'edit', 'history', 'clone')),
        what       text NOT NULL,
        detail     text
      );
      CREATE INDEX idx_afk_reads_client ON afk_reads (client_id, at);
    `,
  },  {
    version: 41,
    name: "call_grants and deferred_questions.call — the user's yes to one exact call (AFK-999)",
    sql: `
      ALTER TABLE deferred_questions ADD COLUMN call text;
      CREATE TABLE call_grants (
        id         text PRIMARY KEY,
        session_id text NOT NULL,
        tool       text NOT NULL,
        digest     text NOT NULL,
        input      text NOT NULL,
        question   text NOT NULL,
        person     text,
        granted_at timestamptz(3) NOT NULL,
        used_at    timestamptz(3)
      );
      CREATE INDEX idx_call_grants_session ON call_grants (session_id, digest);
    `,
  },
  {
    version: 42,
    name: "people, person_identities, setting_writes and a person on every act — who did what (AFK-1036)",
    // AFK-1036, P1 of the multi-user plan (ADR 0075). A person is a row of
    // afk's own, found by a sign-in identity (an issuer and a subject,
    // unique), and every act a person does records their id beside a
    // snapshot of their name. Each new column sits beside whatever recorded
    // the act before (a login, 'user', 'you', nothing), which is kept, so
    // old rows still read. `setting_writes` is the record of a settings
    // write, which had none.
    sql: `
      CREATE TABLE people (
        id            text PRIMARY KEY,
        name          text NOT NULL,
        email         text,
        first_seen_at timestamptz(3) NOT NULL,
        last_seen_at  timestamptz(3) NOT NULL
      );
      CREATE TABLE person_identities (
        person_id  text NOT NULL REFERENCES people(id),
        issuer     text NOT NULL,
        subject    text NOT NULL,
        created_at timestamptz(3) NOT NULL,
        PRIMARY KEY (issuer, subject)
      );
      CREATE INDEX idx_person_identities_person ON person_identities (person_id);
      CREATE TABLE setting_writes (
        id          text PRIMARY KEY,
        at          timestamptz(3) NOT NULL,
        person_id   text,
        person_name text,
        scope       text NOT NULL,
        what        text NOT NULL,
        value       text
      );
      CREATE INDEX idx_setting_writes_at ON setting_writes (at);
      ALTER TABLE deferred_questions ADD COLUMN person_id text;
      ALTER TABLE deferred_questions ADD COLUMN person_name text;
      ALTER TABLE call_grants ADD COLUMN person_id text;
      ALTER TABLE call_grants ADD COLUMN person_name text;
      ALTER TABLE demo_slides ADD COLUMN answered_by_person_id text;
      ALTER TABLE demo_slides ADD COLUMN answered_by_person_name text;
      ALTER TABLE todos ADD COLUMN closed_by_person_id text;
      ALTER TABLE todos ADD COLUMN closed_by_person_name text;
      ALTER TABLE todos ADD COLUMN handed_back_by_person_id text;
      ALTER TABLE todos ADD COLUMN handed_back_by_person_name text;
      ALTER TABLE todos ADD COLUMN kind_pinned_by_person_id text;
      ALTER TABLE todos ADD COLUMN kind_pinned_by_person_name text;
      ALTER TABLE todos ADD COLUMN creator_person_id text;
      ALTER TABLE todos ADD COLUMN creator_person_name text;
      ALTER TABLE policy_amendments ADD COLUMN answered_by_person_id text;
      ALTER TABLE policy_amendments ADD COLUMN answered_by_person_name text;
      ALTER TABLE documents ADD COLUMN accepted_by_person_id text;
      ALTER TABLE documents ADD COLUMN accepted_by_person_name text;
      ALTER TABLE design_shares ADD COLUMN created_by_person_id text;
      ALTER TABLE design_shares ADD COLUMN created_by_person_name text;
      ALTER TABLE design_shares ADD COLUMN revoked_by_person_id text;
      ALTER TABLE design_shares ADD COLUMN revoked_by_person_name text;
      ALTER TABLE reach_grants ADD COLUMN given_by_person_id text;
      ALTER TABLE reach_grants ADD COLUMN revoked_by_person_id text;
    `,
  },
  {
    version: 43,
    name: "person_groups, role_grants and provider_group_mappings — roles at a scope (AFK-1037)",
    // AFK-1037, P2 of the multi-user plan. A person's groups claim is kept
    // as their last sign-in read it (`person_groups`), and their roles from
    // the provider are worked out on every read from it and
    // `provider_group_mappings`, so a mapping's edit bites at once. A role
    // afk itself gives is a `role_grants` row, naming who gave it and, once
    // removed, who removed it; a removed grant stays, so the record of who
    // held what reads afterwards. `scope_id` is '' at All clients.
    sql: `
      CREATE TABLE person_groups (
        person_id text PRIMARY KEY REFERENCES people(id),
        groups    text NOT NULL,
        read_at   timestamptz(3) NOT NULL
      );
      CREATE TABLE role_grants (
        id                     text PRIMARY KEY,
        person_id              text NOT NULL REFERENCES people(id),
        scope_kind             text NOT NULL,
        scope_id               text NOT NULL,
        role                   text NOT NULL,
        granted_at             timestamptz(3) NOT NULL,
        granted_by_person_id   text,
        granted_by_person_name text,
        removed_at             timestamptz(3),
        removed_by_person_id   text,
        removed_by_person_name text
      );
      CREATE INDEX idx_role_grants_person ON role_grants (person_id);
      CREATE TABLE provider_group_mappings (
        id                     text PRIMARY KEY,
        value                  text NOT NULL,
        scope_kind             text NOT NULL,
        scope_id               text NOT NULL,
        role                   text NOT NULL,
        created_at             timestamptz(3) NOT NULL,
        created_by_person_id   text,
        created_by_person_name text,
        UNIQUE (value, scope_kind, scope_id, role)
      );
    `,
  },
  {
    version: 44,
    name: "owners of work, read state per person, and a person on each push device — the Inbox addresses people (AFK-1040)",
    // AFK-1040, P5 of the multi-user plan. A todo and a session each have an
    // owner, the person accountable for the work, or none: work an agent
    // filed with no person behind it is unowned until someone answers it. A
    // todo filed by hand is its filer's, so those are filled in from the
    // person who filed them. `inbox_reads` is what each person has seen and
    // opened, where `inbox_pushes` keeps one record per item for the push
    // engine. A push device records the person who turned pushes on, so a
    // push reaches only its addressees; a device from before is the Mac's
    // one person's. `presence_people` is who is in a session's turn, beside
    // the count it already kept, so a question is stored for an owner who
    // isn't there.
    sql: `
      ALTER TABLE todos ADD COLUMN owner_person_id text;
      ALTER TABLE todos ADD COLUMN owner_person_name text;
      ALTER TABLE sessions ADD COLUMN owner_person_id text;
      ALTER TABLE sessions ADD COLUMN owner_person_name text;
      UPDATE todos SET owner_person_id = creator_person_id, owner_person_name = creator_person_name
        WHERE creator = 'human' AND creator_person_id IS NOT NULL;
      CREATE TABLE inbox_reads (
        key       text NOT NULL,
        person_id text NOT NULL,
        seen_at   timestamptz(3),
        opened_at timestamptz(3),
        PRIMARY KEY (key, person_id)
      );
      ALTER TABLE push_subscriptions ADD COLUMN person_id text;
      ALTER TABLE sessions ADD COLUMN presence_people text;
    `,
  },
  {
    version: 45,
    name: "product_repos.dco and deferred_questions.certifies — the DCO certification act (AFK-1042)",
    // AFK-1042, P7 of the multi-user plan. A repo whose work is offered to a
    // public upstream has its landings certified to DCO 1.1 by the work's
    // owner, off by default. The certification is a stored question `land`
    // puts to the owner, marked with the repo it certifies, so its answer,
    // and who gave it and when, is the record.
    sql: `
      ALTER TABLE product_repos ADD COLUMN dco integer NOT NULL DEFAULT 0;
      ALTER TABLE deferred_questions ADD COLUMN certifies text;
      CREATE INDEX idx_deferred_questions_certifies ON deferred_questions (todo_id, certifies) WHERE certifies IS NOT NULL;
    `,
  },
  {
    version: 46,
    name: "sessions.spawn_account_id — a live session keeps its spawn's account through an adoption (AFK-1133)",
    // AFK-1133. The Claude account a session's process was spawned on,
    // written at every spawn and read back when a restarted server adopts
    // its runner, so the adopted process is stamped, guarded and charged as
    // the account it really runs on rather than its client's current one.
    // Null for a row last spawned before this, which adoption resolves
    // afresh as it always did. No foreign key: an account that goes still
    // names who paid.
    sql: `ALTER TABLE sessions ADD COLUMN spawn_account_id text;`,
  },
  {
    version: 47,
    name: "accounts.holder_person_id — a subscription serves only its holder (AFK-1053)",
    // AFK-1053. The person a subscription account belongs to, with their
    // name as it read when they were named, as an owner is kept. Null on a
    // paid account, which has no holder, and on a subscription nobody holds
    // yet, which serves nobody's work. A Mac names its one person on every
    // unheld subscription at boot (`holdMacSubscriptions`), so the line it
    // runs never stops, and that holder rides into a hub's restored board.
    sql: `
      ALTER TABLE accounts ADD COLUMN holder_person_id text;
      ALTER TABLE accounts ADD COLUMN holder_person_name text;
    `,
  },
  {
    version: 48,
    name: "audit_decisions, held_settings and call_grants.granted_as — approvals that name who may give them (AFK-1041)",
    // AFK-1041, P6 of the multi-user plan (ADR 0079). Every decision a person
    // makes is one row of `audit_decisions`, written as it is made: who, the
    // role or approver group they made it as and where that came from, as
    // they stood then (groups change afterwards, so it can't be worked out
    // later), what, on what, and the signed policy's document and acceptance
    // stamp it was judged against. A gate's approvals are its rows with
    // `gate` and `verdict = 'approve'`: the count of different people is
    // read from them. `held_settings` is a setting change that waits for a
    // Guardrail approver other than its asker: lowering an approvals-needed
    // number, and roles from the provider only. `call_grants.granted_as` is
    // the role a grant's giver held, beside the person AFK-1036 recorded.
    sql: `
      CREATE TABLE audit_decisions (
        id                 text PRIMARY KEY,
        at                 timestamptz(3) NOT NULL,
        person_id          text,
        person_name        text NOT NULL,
        as_role            text NOT NULL,
        as_source          text NOT NULL,
        kind               text NOT NULL,
        verdict            text,
        what               text NOT NULL,
        on_ref             text,
        client_id          text,
        product_id         text,
        gate               text,
        approver_group     text,
        policy_doc_id      text,
        policy_accepted_at timestamptz(3)
      );
      CREATE INDEX idx_audit_decisions_at ON audit_decisions (at);
      CREATE INDEX idx_audit_decisions_gate ON audit_decisions (gate) WHERE gate IS NOT NULL;
      CREATE TABLE held_settings (
        id                     text PRIMARY KEY,
        what                   text NOT NULL,
        scope_kind             text NOT NULL,
        scope_id               text NOT NULL,
        approver_group         text,
        value                  text NOT NULL,
        was                    text NOT NULL,
        asked_at               timestamptz(3) NOT NULL,
        asked_by_person_id     text,
        asked_by_person_name   text NOT NULL,
        settled_at             timestamptz(3),
        outcome                text,
        settled_by_person_id   text,
        settled_by_person_name text,
        note                   text
      );
      CREATE INDEX idx_held_settings_open ON held_settings (asked_at) WHERE settled_at IS NULL;
      ALTER TABLE call_grants ADD COLUMN granted_as text;
    `,
  },
  {
    version: 49,
    name: "transcript_review_state and transcript_picks — the security lead's review of transcripts after the fact (AFK-1003)",
    // AFK-1003, T12 of the plan on AFK-988. `transcript_review_state` is one
    // row per product the review has run on: the share of non-exploration
    // stretches it samples, when it began (nothing earlier is picked) and
    // when it last picked. `transcript_picks` is every stretch a daily pick
    // considered: one session's events from `from_seq` to `to_seq`, why it
    // was or wasn't put to the security lead, the wake that handed it over,
    // and the role's verdict with its findings as JSON. A skipped stretch is
    // kept so each is considered once and the record says what went unread.
    sql: `
      CREATE TABLE transcript_review_state (
        product_id   text PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
        sample_pct   integer NOT NULL DEFAULT 10,
        since_at     timestamptz(3) NOT NULL,
        last_pick_at timestamptz(3)
      );
      CREATE TABLE transcript_picks (
        id                bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        product_id        text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        session_id        text NOT NULL,
        job               text NOT NULL,
        title             text NOT NULL,
        ref               text,
        from_seq          bigint NOT NULL,
        to_seq            bigint NOT NULL,
        events            integer NOT NULL,
        reason            text NOT NULL CHECK (reason IN ('exploration','sampled','skipped')),
        picked_at         timestamptz(3) NOT NULL,
        woken_at          timestamptz(3),
        review_session_id text,
        reviewed_at       timestamptz(3),
        verdict           text CHECK (verdict IN ('clean','finding')),
        findings          text NOT NULL DEFAULT '[]',
        note              text
      );
      CREATE INDEX idx_transcript_picks_session ON transcript_picks (session_id, to_seq);
      CREATE INDEX idx_transcript_picks_open ON transcript_picks (product_id, reviewed_at);
    `,
  },
  {
    version: 50,
    name: "guardrail_holds and policy_amendments.document_role — held guardrail changes (AFK-1004)",
    // AFK-1004, T14 of AFK-988's plan (ADR 0081). `guardrail_holds` is a
    // landing that changes a file its repo's `.afk/guardrails.yaml` names,
    // held for a Guardrail approver: one row per exact guardrail diff a
    // todo's branch brought (`digest`), with the Security lead's
    // recommendation, how it was settled, and whether the Do and the role
    // were told. `landings.state` may end `held` or `declined`.
    // `policy_amendments.document_role` is the role whose signed document an
    // amendment edits: the ops manager's Ops policy, as every amendment did
    // before, or the Security lead's Security standard.
    sql: `
      CREATE TABLE guardrail_holds (
        id                      text PRIMARY KEY,
        product_id              text NOT NULL,
        repo_name               text NOT NULL,
        ref                     text NOT NULL,
        todo_id                 text,
        session_id              text,
        branch                  text NOT NULL,
        landing_id              text,
        what                    text NOT NULL,
        digest                  text NOT NULL,
        guarded                 text NOT NULL,
        others                  text NOT NULL,
        diff                    text NOT NULL,
        asked_at                timestamptz(3) NOT NULL,
        recommendation_asked_at timestamptz(3),
        recommendation          text,
        recommendation_why      text,
        recommended_at          timestamptz(3),
        outcome                 text,
        settled_at              timestamptz(3),
        settled_by_person_id    text,
        settled_by_person_name  text,
        by_role                 boolean NOT NULL DEFAULT false,
        note                    text,
        amendment_asked_at      timestamptz(3),
        told_at                 timestamptz(3)
      );
      CREATE INDEX idx_guardrail_holds_open ON guardrail_holds (product_id, asked_at) WHERE outcome IS NULL;
      CREATE INDEX idx_guardrail_holds_ref ON guardrail_holds (product_id, repo_name, ref, digest);
      ALTER TABLE policy_amendments ADD COLUMN document_role text NOT NULL DEFAULT 'ops_manager';
      ALTER TABLE landings DROP CONSTRAINT landings_state_check;
      ALTER TABLE landings ADD CONSTRAINT landings_state_check
        CHECK (state IN ('queued', 'running', 'landed', 'opened', 'nothing', 'conflict', 'failed', 'interrupted', 'held', 'declined'));
    `,
  },
  {
    version: 51,
    name: "delivery_chains, commit_verdicts, delivery_overrides, commit_review_wakes and deliveries.evidence — delivery chains (AFK-1002)",
    // AFK-1002, T10 of AFK-988's plan. A chain is a product's targets in
    // order for one artefact, each step naming the gates a version needs,
    // written only once the user accepts it on a card, with the repo every
    // step's version is a commit of and `baseline`, that repo's main when it
    // was accepted. A verdict is one reviewing role's pass or fail on one
    // commit, the newest per role standing. An override is a Production
    // approver's recorded say-so past one gate, for one version on one
    // target. `commit_review_wakes` is when each role's review was last woken
    // on a product, so the daily wake fires once a day. A delivery's
    // `evidence` is what its step's gates read. Gone with their product.
    sql: `
      CREATE TABLE delivery_chains (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        name       text NOT NULL,
        spec       text NOT NULL,
        repo       text NOT NULL,
        baseline   text NOT NULL,
        created_at timestamptz(3) NOT NULL,
        updated_at timestamptz(3) NOT NULL,
        UNIQUE (product_id, name)
      );
      CREATE TABLE commit_verdicts (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        repo       text NOT NULL,
        sha        text NOT NULL,
        role       text NOT NULL CHECK (role IN ('tech_lead', 'security_lead')),
        verdict    text NOT NULL CHECK (verdict IN ('pass', 'fail')),
        note       text NOT NULL,
        session_id text,
        created_at timestamptz(3) NOT NULL,
        UNIQUE (product_id, repo, sha, role)
      );
      CREATE TABLE delivery_overrides (
        id             text PRIMARY KEY,
        product_id     text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        target         text NOT NULL,
        version        text NOT NULL,
        gate           text NOT NULL,
        reason         text NOT NULL,
        by_person_id   text,
        by_person_name text,
        created_at     timestamptz(3) NOT NULL
      );
      CREATE INDEX idx_delivery_overrides_version ON delivery_overrides (product_id, target, version);
      CREATE TABLE commit_review_wakes (
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        role       text NOT NULL,
        woken_at   timestamptz(3) NOT NULL,
        PRIMARY KEY (product_id, role)
      );
      ALTER TABLE deliveries ADD COLUMN evidence text NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 52,
    name: "accounts' budgets and provider stop, account_budget_pushes and spend.guessed_usd — paid accounts' money (AFK-840)",
    // AFK-840, P3 of AFK-837's plan. A paid account carries up to three
    // budgets in dollars, daily, weekly and monthly over London's calendar
    // periods, each null for none; the user sets them in Settings and no
    // role writes them. `provider_stop_at` and its reason stamp the account
    // when its provider refuses on money (a billing error, a spend limit, a
    // 429 naming a quota): it holds the account as a spent budget does, and a
    // passing Check or a successful turn clears it. `account_budget_pushes`
    // is one row per period a budget was reached in, so its push goes once
    // per crossing. `guessed_usd` is the share of a row's `cost_usd` the CLI
    // priced at a guessed rate (`costBasis: 'unknown'`), written by the same
    // delta rule; it is counted, and shown apart. Old rows read 0.
    sql: `
      ALTER TABLE accounts ADD COLUMN budget_daily_usd double precision;
      ALTER TABLE accounts ADD COLUMN budget_weekly_usd double precision;
      ALTER TABLE accounts ADD COLUMN budget_monthly_usd double precision;
      ALTER TABLE accounts ADD COLUMN provider_stop_at timestamptz(3);
      ALTER TABLE accounts ADD COLUMN provider_stop_reason text;
      CREATE TABLE account_budget_pushes (
        account_id   text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        period       text NOT NULL CHECK (period IN ('daily', 'weekly', 'monthly')),
        period_start timestamptz(3) NOT NULL,
        pushed_at    timestamptz(3) NOT NULL,
        PRIMARY KEY (account_id, period, period_start)
      );
      ALTER TABLE spend ADD COLUMN guessed_usd double precision NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 53,
    name: "todos.incident and incident_at — a todo its filer marked live and broken now (AFK-1181)",
    // AFK-1181, P2 of AFK-1179's plan. An incident is something live and
    // broken now: the line itself, a product's production, or a CRITICAL
    // finding the Security lead judges real. Its filer marks it, filing or
    // later, with one line saying what is live and broken (`incident`), and
    // `incident_at` stamps when. An open incident is a candidate for the
    // ready sweep whether or not it is Ready, ahead of every Ready todo,
    // oldest mark first. Both are null together; clearing the mark clears
    // both, and a closed todo keeps its mark as the record of what it was.
    sql: `
      ALTER TABLE todos ADD COLUMN incident text;
      ALTER TABLE todos ADD COLUMN incident_at timestamptz(3);
      CREATE INDEX idx_todos_incident ON todos (incident_at) WHERE incident_at IS NOT NULL;
    `,
  },
  {
    version: 54,
    name: "todos.awaits, await_lifted_at and await_lifted — a todo waits on an event, a check or a written condition (AFK-1180)",
    contracts: {
      oldest: 1,
      why: "todos_check6 is new and names state, but holds only where awaits, a column this step adds, is set. The release before never writes awaits, so it runs on this.",
    },
    // AFK-1180, P1 of AFK-1179's plan. `awaits` is what an open todo nobody
    // is on waits on before it is work, as JSON (`TodoAwait`): an install
    // carrying a commit, Colima's VM restarting, a fixed check, or a written
    // condition. The await sweep lifts the first three; a person or the
    // filer lifts a written one. `await_lifted_at` and `await_lifted` keep
    // when the last wait lifted and the line saying what lifted it, which
    // the todo page shows. A closed todo carries no wait.
    sql: `
      ALTER TABLE todos ADD COLUMN awaits jsonb CHECK (awaits IS NULL OR state = 'open');
      ALTER TABLE todos ADD COLUMN await_lifted_at timestamptz(3);
      ALTER TABLE todos ADD COLUMN await_lifted text;
    `,
  },
  {
    version: 55,
    name: "release_builds — afk's own release, built in its cell after a landing (AFK-638)",
    // AFK-638, H12 of AFK-805's plan. On a hub, a landing on afk's own repo
    // has the cell that serves afk's client build afk's platform images (the
    // hub's, the runner, the default toolchain, the builder, the shell) and
    // package its cell chart, from the landed commit, into that cell's Zot
    // under `release/`. One row per build, with each image's digest and the
    // chart's version and package sha256. Install now promotes a built one:
    // `deploy_commit` is the afk-deploy commit written to name it, and
    // `delivery_id` the `hub` delivery evaluated from that commit, whose
    // apply copies the digests into the hub's Zot. A build the hub restarted
    // under is marked interrupted at boot.
    sql: `
      CREATE TABLE release_builds (
        id            text PRIMARY KEY,
        product_id    text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        sha           text NOT NULL,
        cell_id       text NOT NULL,
        state         text NOT NULL CHECK (state IN ('building', 'built', 'failed', 'interrupted')),
        images        text NOT NULL DEFAULT '{}',
        chart         text,
        output        text,
        created_at    timestamptz(3) NOT NULL,
        ended_at      timestamptz(3),
        deploy_commit text,
        delivery_id   text
      );
      CREATE INDEX idx_release_builds_product ON release_builds (product_id, created_at);
    `,
  },
  {
    version: 56,
    name: "roadmap_rows, todos.stopped_at and upkeep_position, products.upkeep_share — the order, and the Ready mark retired (AFK-1184)",
    // AFK-1184, P3 of AFK-1179's plan; adr/0084. Each product's work is
    // ordered by hand as Roadmap rows (`order.ts` says what a row is), and
    // the order todos start in is derived from them. `roadmap_rows` keeps
    // what a person did to a row: its place in the hand order, its ice, when
    // it was found delivered, and for an addition when it joined its epic.
    // A row nobody has placed has no record: it is held. `upkeep_position`
    // is a todo's place in its product's upkeep order, `stopped_at` the hold
    // a person's Stop or reopen leaves, and `upkeep_share` upkeep's percent
    // of the line.
    //
    // The Ready mark retires: every row holding a Ready todo is placed, in
    // the order of its first Ready todo in the one rank, and upkeep's Ready
    // todos go into upkeep's order in that rank. The rest is held. Then the
    // marks are cleared. `ready_at` stays, unread, as `current_step` did
    // (migration 71): its CHECK is beside `hold`'s, which names it.
    sql: `
      CREATE TABLE roadmap_rows (
        product_id   text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        key          text NOT NULL,
        position     double precision,
        placed_at    timestamptz(3),
        iced_at      timestamptz(3),
        delivered_at timestamptz(3),
        joined_at    timestamptz(3),
        PRIMARY KEY (product_id, key)
      );
      ALTER TABLE todos ADD COLUMN stopped_at timestamptz(3);
      ALTER TABLE todos ADD COLUMN upkeep_position double precision;
      ALTER TABLE products ADD COLUMN upkeep_share integer NOT NULL DEFAULT 25;
    `,
    seed: async (tx) => {
      const ready = (
        await tx.query(
          `SELECT id, product_id AS "productId", epic_id AS "epicId", creator, creator_session_id AS "creatorSessionId", created_at::text AS "createdAt"
             FROM todos WHERE ready_at IS NOT NULL AND state = 'open' AND hold IS NULL
            ORDER BY rank, created_at`,
          [],
        )
      ).rows as unknown as ReadyTodoAtMigration[];
      const epics = (
        await tx.query(`SELECT id, ref, product_id AS "productId", title, label, colour, creator_session_id AS "creatorSessionId" FROM epics`, [])
      ).rows as unknown as OrderEpic[];
      const explorations = (
        await tx.query("SELECT id, ref, title FROM sessions WHERE altitude IN ('product', 'client') AND mode IS NULL", [])
      ).rows as unknown as { id: string; ref: string | null; title: string }[];
      const { rows, upkeep } = placementsFromReady(ready, {
        explorations: new Map(explorations.map((x) => [x.id, x])),
      });
      for (const r of rows) {
        await tx.query(
          "INSERT INTO roadmap_rows (product_id, key, position, placed_at) VALUES ($1, $2, $3, statement_timestamp())",
          [r.productId, r.key, r.position],
        );
      }
      for (const u of upkeep) await tx.query("UPDATE todos SET upkeep_position = $1 WHERE id = $2", [u.position, u.todoId]);
      await tx.query("UPDATE todos SET ready_at = NULL WHERE ready_at IS NOT NULL", []);
    },
  },
  {
    version: 57,
    name: "product_repos.public — a published repo's landings are guarded (AFK-1050)",
    // AFK-1050, the guard of AFK-1043's plan. A repo marked public has every
    // landing published, so the lander refuses one that adds another
    // client's names or a secret. Off by default.
    sql: `
      ALTER TABLE product_repos ADD COLUMN public integer NOT NULL DEFAULT 0;
    `,
  },  {
    version: 58,
    name: "sessions.rest_read_people — who has read a session's reading, by person (AFK-1132)",
    sql: `ALTER TABLE sessions ADD COLUMN rest_read_people jsonb;`,
  },
  {
    version: 59,
    name: "delivery_lead_state, upkeep_orders, incident_checks and stale_asks — the Delivery lead's record (AFK-1189)",
    // AFK-1189, P9 of AFK-1179's plan. `delivery_lead_state` is when the
    // Delivery lead's sweep last woke it on a product: how far its events
    // are read, its daily run, its last wake on other events and its last
    // wake to draft a balance standard. `upkeep_orders` is each order it
    // wrote for upkeep, each place with its reason, as JSON. `incident_checks`
    // is each incident it checked and whether it judged it still live.
    // `stale_asks` is each todo it asked a filer about, by batch, and the
    // filer's answer, kept so a late answer outlives the session that asked.
    // A null filer is a todo nobody filed, put to the user. Gone with their
    // product; an ask or a check goes with its todo.
    sql: `
      CREATE TABLE delivery_lead_state (
        product_id         text PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
        seen_at            timestamptz(3),
        last_daily_at      timestamptz(3),
        last_event_wake_at timestamptz(3),
        drafted_at         timestamptz(3)
      );
      CREATE TABLE upkeep_orders (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        session_id text,
        entries    text NOT NULL,
        created_at timestamptz(3) NOT NULL
      );
      CREATE INDEX idx_upkeep_orders_product ON upkeep_orders (product_id, created_at);
      CREATE TABLE incident_checks (
        id         text PRIMARY KEY,
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        todo_id    text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
        session_id text,
        live       boolean NOT NULL,
        why        text NOT NULL,
        created_at timestamptz(3) NOT NULL
      );
      CREATE INDEX idx_incident_checks_product ON incident_checks (product_id, created_at);
      CREATE TABLE stale_asks (
        id                     text PRIMARY KEY,
        product_id             text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        todo_id                text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
        filer_session_id       text,
        batch                  text NOT NULL,
        kind                   text NOT NULL CHECK (kind IN ('stale', 'wait', 'incident')),
        why                    text NOT NULL,
        asked_by_session_id    text,
        asked_at               timestamptz(3) NOT NULL,
        answer                 text CHECK (answer IN ('applies', 'changed', 'no_longer')),
        answer_line            text,
        answered_by_session_id text,
        answered_at            timestamptz(3)
      );
      CREATE INDEX idx_stale_asks_product ON stale_asks (product_id, asked_at);
      CREATE INDEX idx_stale_asks_todo ON stale_asks (todo_id, asked_at);
    `,
  },
  {
    version: 60,
    name: "cells as capacity — a cell's kind and pause, clients' shares of a cell, and products' own Do caps retired (AFK-1188)",
    contracts: {
      oldest: 60,
      why: "The release before reads products.do_session_cap, which this step drops: AFK-1188 moved the cap onto the local cell in this step's commit.",
    },
    // AFK-1188, P8 of AFK-1179's plan. The machine afk runs on becomes a
    // cell of its own (`kind = 'local'`, made at first read, not here, so a
    // hub never has one), whose `session_budget` is a count of Do sessions:
    // the global `do_session_cap` moved there. A cell can be paused at three
    // strengths, and each client a cell serves has a weight in it, which an
    // Admin sets: the sweep gives a free slot to the client with work whose
    // live Dos over its weight is lowest. A row is written only once a weight
    // is set; a client with none weighs 1. AFK-338's per-product caps go.
    sql: `
      ALTER TABLE cells ADD COLUMN kind text NOT NULL DEFAULT 'hosted';
      ALTER TABLE cells ADD COLUMN paused_strength text;
      ALTER TABLE cells ADD COLUMN paused_at timestamptz(3);
      ALTER TABLE cells ADD COLUMN paused_by text;
      CREATE TABLE cell_shares (
        cell_id   text NOT NULL REFERENCES cells(id) ON DELETE CASCADE,
        client_id text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        weight    integer NOT NULL,
        PRIMARY KEY (cell_id, client_id)
      );
      ALTER TABLE products DROP COLUMN do_session_cap;
    `,
  },
  {
    version: 61,
    name: "products.pace_usd_per_day and account_shares — the pace, and clients' weights over a Claude account (AFK-1187)",
    // AFK-1187, P7 of AFK-1179's plan. A product's pace is the dollars a day
    // the sweep holds it to; null until someone chooses one, and then
    // nothing holds it (settled with AFK-1123: a default taken from last
    // week's rate could only ratchet down). An account share is a client's
    // weight over one Claude account, 0 to 10 and 1 where no row says, which
    // the sweep reads in money: the client with the least spent today for
    // its weight goes first.
    sql: `
      ALTER TABLE products ADD COLUMN pace_usd_per_day double precision;
      CREATE TABLE account_shares (
        account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        client_id  text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        weight     integer NOT NULL CHECK (weight BETWEEN 0 AND 10),
        PRIMARY KEY (account_id, client_id)
      );
    `,
  },
  {
    version: 62,
    name: "server_leases, do_claims and landings.request — more than one server on one board (AFK-1066)",
    // AFK-1066. A hub runs two replicas, a leader and a standby, and what
    // they must agree lives here rather than in either's memory:
    // `server_leases` names the leader and when its hold runs out
    // (`leader.ts`); `do_claims` names the session holding each todo's Do, so
    // a start on one server is refused while another's Do is live; and a
    // landing keeps the request it was made with, so the server that takes
    // over runs it again rather than marking it interrupted.
    sql: `
      CREATE TABLE server_leases (
        name       text PRIMARY KEY,
        holder     text NOT NULL,
        expires_at timestamptz(3) NOT NULL,
        taken_at   timestamptz(3) NOT NULL
      );
      CREATE TABLE do_claims (
        todo_id    text PRIMARY KEY REFERENCES todos(id) ON DELETE CASCADE,
        session_id text NOT NULL,
        claimed_at timestamptz(3) NOT NULL
      );
      ALTER TABLE landings ADD COLUMN request text;
    `,
  },
  {
    version: 63,
    name: "roadmap_rows — joined_at and delivered_at dropped: additions and the Delivered state retire (AFK-1316)",
    contracts: {
      oldest: 63,
      why: "The release before reads roadmap_rows.joined_at and delivered_at, which this step drops in the commit that stopped reading them (AFK-1316).",
    },
    // AFK-1316, P3 of epic AFK-1314's plan. A todo filed into an epic is in
    // the epic's row, whoever filed it, so no addition is left to join it
    // (`joined_at`, and every `addition:` row). An epic is delivered only
    // when everything in it is done, so no row is stamped delivered while
    // its work waits (`delivered_at`): a stamped row kept its position, so
    // clearing the stamp leaves it placed where it was.
    sql: `
      DELETE FROM roadmap_rows WHERE key LIKE 'addition:%';
      ALTER TABLE roadmap_rows DROP COLUMN joined_at;
      ALTER TABLE roadmap_rows DROP COLUMN delivered_at;
    `,
  },
  {
    version: 64,
    name: "documents.plan and designs.plan — a session's plan, and every epic's documents and designs moved onto the session that drew it (AFK-1315)",
    contracts: {
      oldest: 1,
      why: "documents_check1 is new and names record, but plan, a column this step adds, defaults to 0, which passes it. The release before never writes plan, so it runs on this.",
    },
    // AFK-1315, P1 of AFK-1314's plan, ADR 0089. An epic owns no documents
    // and no designs any more: plans and designs stay with the exploration
    // that drew them. A session's own document is a draft, a plan or a
    // record, and a design a draft or a plan; `plan` is the flag beside
    // `record`, never both (the CHECK), and 0 on every other owner as
    // `record` is.
    //
    // Every document and design an epic owned moves onto the epic's creator
    // session as a plan. Ids are unchanged, so every `doc:` and `design:`
    // link survives. One whose epic has no creator the store still knows
    // stays where it is: there was none on 18 Oct 2026.
    sql: `
      ALTER TABLE documents ADD COLUMN plan integer NOT NULL DEFAULT 0 CHECK (plan = 0 OR record = 0);
      ALTER TABLE designs ADD COLUMN plan integer NOT NULL DEFAULT 0;
      UPDATE documents d
         SET session_id = e.creator_session_id, epic_id = NULL, plan = 1, record = 0
        FROM epics e JOIN sessions s ON s.id = e.creator_session_id
       WHERE e.id = d.epic_id;
      UPDATE designs g
         SET session_id = e.creator_session_id, epic_id = NULL, plan = 1
        FROM epics e JOIN sessions s ON s.id = e.creator_session_id
       WHERE e.id = g.epic_id;
    `,
  },
  {
    version: 65,
    name: "roadmap_rows.moved_by, moved_at and moved_back_why — who last moved a row, and why the product manager moved it back (AFK-1190)",
    // AFK-1190, P10 of epic AFK-1179's plan. The product manager places
    // epics on the Roadmap, and may move one back — later in the order, or
    // out to Not placed yet — saying why. `read_roadmap` tells it which rows
    // a person moved last, and the row shows the why until anyone moves it
    // again. A row moved before this reads as nobody's.
    sql: `
      ALTER TABLE roadmap_rows ADD COLUMN moved_by text;
      ALTER TABLE roadmap_rows ADD COLUMN moved_at timestamptz(3);
      ALTER TABLE roadmap_rows ADD COLUMN moved_back_why text;
    `,
  },
  {
    version: 66,
    name: "work_reviews — one stamp per session: an exploration's work is reviewed once all of it is closed (AFK-1319)",
    contracts: {
      oldest: 66,
      why: "The release before reads and writes work_reviews.epic_id, and keys its stamps on (session_id, epic_id), both of which this step's commit (AFK-1319) replaced with one stamp per session.",
    },
    // AFK-1319, P5 of AFK-1314's plan, amending ADR 0036. The unit reviewed
    // is a session's whole yield, whatever epics its todos sit in, so the
    // stamp is keyed by session alone. A session's stamps across its old
    // (session, epic) groups fold into the newest.
    //
    // Then every exploration whose todos are all closed now is stamped now,
    // floor-blind, for migration 28's reason: without it, a session whose
    // groups were each reviewed on their own, or each under the old floor,
    // would read as finished-and-unreviewed as a whole, and the first tick
    // after the release would wake every one of them to review work up to
    // weeks old. A session with work still open keeps its newest stamp, and
    // is woken when its last todo closes.
    sql: `
      DELETE FROM work_reviews a USING work_reviews b
       WHERE a.session_id = b.session_id
         AND (a.reviewed_at < b.reviewed_at OR (a.reviewed_at = b.reviewed_at AND a.ctid < b.ctid));
      DROP INDEX idx_work_reviews_group;
      ALTER TABLE work_reviews DROP COLUMN epic_id;
      ALTER TABLE work_reviews ADD PRIMARY KEY (session_id);
      INSERT INTO work_reviews (session_id)
        SELECT t.creator_session_id
          FROM todos t
          JOIN sessions s ON s.id = t.creator_session_id
         WHERE s.altitude IN ('product','client')
         GROUP BY t.creator_session_id
        HAVING COUNT(*) FILTER (WHERE t.state = 'open') = 0
        ON CONFLICT (session_id) DO UPDATE SET reviewed_at = statement_timestamp();
    `,
  },
  {
    version: 67,
    name: "documents.epic_id and designs.epic_id dropped — an epic owns no documents or designs (AFK-1358)",
    contracts: {
      oldest: 67,
      why: "The release before names documents.epic_id and designs.epic_id in every document and design read and insert (store/pg/docs.ts at 18a76f6b^), so on a store past this it can read no document.",
    },
    // AFK-1358, after AFK-1315 (ADR 0089) moved every epic's documents and
    // designs onto the session that drew them, and AFK-1318 took the last
    // screen that read one. The real board had none left on 18 Oct 2026. A
    // store that still holds one (its epic had no creator migration 160
    // could find) moves it to the epic's home product, into an `epics/<ref>`
    // folder, rather than leave a row with no owner.
    //
    // Dropping the column drops its index and the owner CHECK that names it, so the CHECK
    // is added again without it. query_history's scoped policy on documents
    // names the column too (history-grants.sql), and a policy blocks the
    // drop: it goes first, and grantHistory makes it again, without the
    // column, when the boot that ran this has finished migrating (AFK-811).
    sql: `
      DROP POLICY IF EXISTS history_client ON documents;
      UPDATE documents d
         SET product_id = e.product_id, folder = 'epics/' || e.ref, epic_id = NULL
        FROM epics e
       WHERE e.id = d.epic_id;
      UPDATE designs g
         SET product_id = e.product_id, epic_id = NULL
        FROM epics e
       WHERE e.id = g.epic_id;
      ALTER TABLE documents DROP COLUMN epic_id;
      ALTER TABLE documents ADD CHECK (
        num_nonnulls(product_id, client_id, todo_id, session_id) = 1
        AND (role_job IS NULL OR (todo_id IS NULL AND session_id IS NULL))
      );
      ALTER TABLE designs DROP COLUMN epic_id;
      ALTER TABLE designs ADD CHECK (num_nonnulls(product_id, client_id, todo_id, session_id) = 1);
    `,
  },
  {
    version: 68,
    name: "resource_use.cgroup_peak_bytes, sidecar_peaks and oom_kills — a cell session pod's memory peaks and OOM kills (AFK-1291)",
    // AFK-1291, P4 of epic AFK-1287's plan. In a cell, a runner life's row
    // (`source` 'session') gains what its pod's cgroups say: its own
    // container's `memory.peak` (`cgroup_peak_bytes`), each Compose
    // sidecar's as JSON by container name, null where its copy never came
    // (`sidecar_peaks`), and every container the kernel killed for memory
    // as a JSON list of `{container, at, limitBytes, exitCode}`
    // (`oom_kills`). All null outside a cell.
    // JSON a reader
    // queries into (query_history), so jsonb.
    sql: `
      ALTER TABLE resource_use ADD COLUMN cgroup_peak_bytes bigint;
      ALTER TABLE resource_use ADD COLUMN sidecar_peaks jsonb;
      ALTER TABLE resource_use ADD COLUMN oom_kills jsonb;
    `,
  },
  {
    version: 69,
    name: "research_runs — each research request a session made, its verdict and what came back (AFK-1007)",
    // AFK-1007, T6 of AFK-988's plan. A session reaches the open web only
    // through its research session: one research pod per parent session in
    // its cell, or a local research runner off-cell, holding no data. One row
    // per request: the parent (`session_id`), the question as it was sent,
    // the verdict (`answered`, `refused` by a check before anything ran, or
    // `failed`) and the check that refused it (`stage`: `size`, `redaction`,
    // `judge`), the answer, its sources and every fetch the research session
    // made, as JSON, and its own transcript for the Security lead's review.
    // `place` is `local` or the cell's id, `pod_id` the research pod's own id,
    // which its gateway log rows name as their session, and `memory_bytes`
    // the pod's size.
    // The cost is also on the parent's spend rows; `cost_usd` here is this
    // request's share, the judge's included.
    sql: `
      CREATE TABLE research_runs (
        id           text PRIMARY KEY,
        session_id   text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        at           timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        question     text NOT NULL,
        verdict      text NOT NULL CHECK (verdict IN ('answered', 'refused', 'failed')),
        stage        text,
        reason       text,
        answer       text,
        sources      jsonb,
        fetches      jsonb,
        transcript   jsonb,
        model        text,
        place        text,
        pod_id       text,
        memory_bytes bigint,
        cost_usd     double precision NOT NULL DEFAULT 0,
        ms           integer
      );
      CREATE INDEX idx_research_runs_session ON research_runs (session_id, at);
      CREATE INDEX idx_research_runs_at ON research_runs (at);
    `,
  },
  {
    version: 70,
    name: "todos.stopped_by_person_id and stopped_by_person_name — who held a todo out of the order (AFK-1271)",
    // AFK-1271, of epic AFK-1035. `stopped_at` (migration 162) holds a todo a
    // person stopped or reopened out of the order until a person starts it;
    // these say which person, and their name then, so Backlog's Held can name
    // them on a hub with several. Written and cleared with `stopped_at`; null
    // where nobody signed in did it, and on every hold from before.
    sql: `
      ALTER TABLE todos ADD COLUMN stopped_by_person_id text;
      ALTER TABLE todos ADD COLUMN stopped_by_person_name text;
    `,
  },
  {
    version: 71,
    name: "todos.ready_at dropped — the Ready mark retired with AFK-1184 (AFK-794)",
    contracts: {
      oldest: 56,
      why: "A release from before AFK-1184, which is migration 56's, still reads todos.ready_at. Every release carrying step 56 has stopped.",
    },
    // Null and unread since migration 56 placed every Ready todo in its
    // product's order. It stayed while the SQLite store, which could not drop
    // it without rebuilding `todos`, had to keep the same shape; that store
    // is gone. Dropping it drops its own CHECK, its index and `hold`'s CHECK,
    // which named it, so `hold`'s is made again without it. A release from
    // before AFK-1184 still reads it, so it cannot run on a board past this.
    sql: `
      ALTER TABLE todos DROP COLUMN ready_at;
      ALTER TABLE todos ADD CONSTRAINT todos_hold_check CHECK (hold IS NULL OR hold IN ('ask','trust'));
    `,
  },
  {
    version: 72,
    name: "demo_slides.script_base — the drive a journey with none of its own starts from (AFK-1260)",
    // On a client's product, 16–17 Oct 2026, 9 of 31 rehearsals worked their journey
    // out from nothing, at 49% of rehearsal time and 60% of its cost:
    // `edit_slide` dropped a journey's script when its step count changed,
    // and a journey drawn again as a new slide had none. The dropped script
    // is kept here instead, as JSON with the steps it passed against
    // (`ScriptBase`, `journey-script.ts`), as is the drive an earlier slide
    // named by `add_slide`'s `drive_from` had; `read_journey` replays it up
    // to the first changed step. A saved script clears it. Nullable, null in
    // meaning: no journey had one before this.
    sql: "ALTER TABLE demo_slides ADD COLUMN script_base text;",
  },
  {
    version: 73,
    name: "egress_entries, egress_suggestions and guardrail_holds.egress — products' allow-lists in the store (AFK-1006)",
    // AFK-1006, T5 of AFK-988's plan. A product's allow-list was the hub's
    // Helm values (`AFK_GATEWAY_ENTRIES`), which a landing could widen; it
    // is now these rows, one per host and port, each with its mode, rules
    // and credential bindings as JSON (`spec`, an `AllowListEntry` without
    // its host and port), written only by a Guardrail approver's yes. The
    // values' entries are dropped, not imported (AFK-870's call): an import
    // would be a standing route for a landing to widen a list.
    // A session's proposal waits as a guardrail hold whose `egress` is the
    // change as JSON (`EgressChange`), so the Security lead recommends on it
    // and its approval switch, rate and overrides work as for a landing's.
    // A suggestion is a host a product's research sessions keep fetching,
    // with the Security lead's verdict once it has judged it.
    sql: `
      CREATE TABLE egress_entries (
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        host       text NOT NULL,
        port       integer NOT NULL DEFAULT 443,
        spec       text NOT NULL,
        why        text NOT NULL DEFAULT '',
        added_by   text NOT NULL,
        created_at timestamptz(3) NOT NULL,
        updated_at timestamptz(3) NOT NULL,
        PRIMARY KEY (product_id, host, port)
      );
      CREATE TABLE egress_suggestions (
        product_id   text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        host         text NOT NULL,
        fetches      integer NOT NULL,
        days         integer NOT NULL,
        last_at      timestamptz(3) NOT NULL,
        found_at     timestamptz(3) NOT NULL,
        asked_at     timestamptz(3),
        verdict      text CHECK (verdict IN ('safe', 'unsafe')),
        why          text,
        judged_at    timestamptz(3),
        dismissed_at timestamptz(3),
        dismissed_by text,
        PRIMARY KEY (product_id, host)
      );
      ALTER TABLE guardrail_holds ADD COLUMN egress text;
    `,
  },
  {
    version: 74,
    name: "kill_switch_acts — the installation's kill switch, thrown and released (AFK-1062)",
    // AFK-1062. One row per act on the kill switch: an engagement, a release,
    // or the two halves of a drill. The switch is engaged exactly where the
    // newest row (by `seq`) is an engagement, so nothing else holds its state
    // and the board-down command (`scripts/kill-switch.mts`) writes the same
    // row the Settings card does. `steps` is the engagement's timings as JSON
    // (`KillSwitchStep[]`), written by the server that carried it out;
    // `enforced_at` says one has. Never pruned: it is the incident record.
    sql: `
      CREATE TABLE kill_switch_acts (
        seq         bigserial UNIQUE,
        id          text PRIMARY KEY,
        act         text NOT NULL CHECK (act IN ('engage', 'release')),
        drill       boolean NOT NULL DEFAULT false,
        at          timestamptz(3) NOT NULL,
        person_id   text,
        person_name text NOT NULL,
        why         text NOT NULL,
        steps       text,
        enforced_at timestamptz(3)
      );
    `,
  },
  {
    version: 75,
    name: "product_repos.release_branch and record_releases — a repo can land on a release branch instead of main (AFK-1060)",
    // AFK-1060, the first row of AFK-1033's controls (ADR 0093). Null is
    // off, the default: afk's App pushes main, as every repo did before. Set,
    // it names the line's branch on the git of record, which the App pushes
    // instead, and a release is a pull request from a branch cut at the
    // line's tip into main, one open per repo at a time. `todo_id` is the
    // todo a change requested on it filed, which holds the next cut until it
    // closes.
    sql: `
      ALTER TABLE product_repos ADD COLUMN release_branch text;
      CREATE TABLE record_releases (
        id          text PRIMARY KEY,
        product_id  text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        repo_name   text NOT NULL,
        number      integer NOT NULL,
        url         text NOT NULL,
        branch      text NOT NULL,
        sha         text NOT NULL,
        base_sha    text NOT NULL,
        state       text NOT NULL DEFAULT 'open' CHECK (state IN ('open','merged','closed')),
        merged_sha  text,
        todo_id     text,
        created_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        closed_at   timestamptz(3)
      );
      CREATE UNIQUE INDEX record_releases_one_open ON record_releases (product_id, repo_name) WHERE state = 'open';
    `,
  },
  {
    version: 76,
    name: "siem_outbox — the SIEM export's records, taken at write (AFK-1061)",
    // AFK-1061, ADR 0094. What the export still owes its collectors. A row is
    // written beside the write it records, and only while a sink is on, so
    // an installation that never turns the export on gets none. A session
    // event's row is a pointer (`event_seq`, `event_at`: the event's key),
    // never a copy of the transcript; every other stream's row carries its
    // record. `sink` is null until the sender routes the row to the sinks
    // that take it (`all`, or `client:<id>`), one row per sink, and a sink's
    // row is deleted once its collector acknowledges it: the queue is the
    // cursor, so an outage resumes where it stopped and nothing is skipped
    // by a write committed out of order.
    sql: `
      CREATE TABLE siem_outbox (
        seq        bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        sink       text,
        stream     text NOT NULL,
        session_id text,
        client_id  text,
        product_id text,
        event_seq  bigint,
        event_at   timestamptz(3),
        record     jsonb,
        at         timestamptz(3) NOT NULL DEFAULT statement_timestamp()
      );
      CREATE INDEX idx_siem_outbox_sink ON siem_outbox (sink, seq);
    `,
  },
  {
    version: 77,
    name: "accounts may be scripted — a fixture board's sessions run afk's scripted CLI, with no credential (AFK-1369)",
    // AFK-1369. Only a seed makes one (`hub-seed.mts`): the API's providers
    // (`API_PROVIDERS`) leave it out, so no board's Settings can add one.
    sql: `
      ALTER TABLE accounts DROP CONSTRAINT accounts_provider_check;
      ALTER TABLE accounts ADD CONSTRAINT accounts_provider_check
        CHECK (provider IN ('subscription', 'anthropic', 'bedrock', 'vertex', 'foundry', 'scripted'));
    `,
  },
  {
    version: 78,
    name: "transcript_picks.client_id — Security leads review their client's client-level explorations (AFK-1456)",
    // AFK-1456. A client-level session belongs to no product, so each
    // Security lead on among its client's products picks it on its own
    // product's row, with `client_id` naming the client it came from. Where
    // no lead is on in the client its stretch is still recorded, as a skip
    // with no product, so the record says it went unread.
    sql: `
      ALTER TABLE transcript_picks ALTER COLUMN product_id DROP NOT NULL;
      ALTER TABLE transcript_picks ADD COLUMN client_id text;
      CREATE INDEX idx_transcript_picks_client ON transcript_picks (client_id, picked_at) WHERE client_id IS NOT NULL;
    `,
  },
  {
    version: 79,
    name: "todos.await_set_at, await_recheck_on, and stale_asks kind 'stuck' — the Delivery lead finds blocked work nothing is moving (AFK-1537)",
    // AFK-1537. A wait records when it was set and, where its filer gave
    // one, the day it should be re-checked by, so the Delivery lead's stuck
    // list can tell a wait somebody owns from one nothing will lift. A wait
    // standing now is backfilled from what the row already says: a Colima
    // wait's own moment, else the todo's last edit, else its filing.
    sql: `
      ALTER TABLE todos ADD COLUMN await_set_at timestamptz(3);
      ALTER TABLE todos ADD COLUMN await_recheck_on date;
      UPDATE todos SET await_set_at = COALESCE((awaits->>'after')::timestamptz, updated_at, created_at)
        WHERE awaits IS NOT NULL;
      ALTER TABLE stale_asks DROP CONSTRAINT stale_asks_kind_check;
      ALTER TABLE stale_asks ADD CONSTRAINT stale_asks_kind_check CHECK (kind IN ('stale', 'wait', 'incident', 'stuck'));
    `,
  },
  {
    version: 80,
    name: "deferred_questions.subject, subject_asked_of — a staged question names its subject, and expires (AFK-1231)",
    // AFK-1231. A question staged for the sitting carries what it is about,
    // as JSON: a todo or epic, and repo paths with main's commit when it was
    // asked. The park sweep withdraws it once that todo closes or a path
    // changes on main. One asked before this has none; the next session of
    // its asker's role is told it, stamped in `subject_asked_of`, and what
    // that session leaves without a subject is withdrawn once it ends.
    sql: `
      ALTER TABLE deferred_questions ADD COLUMN subject text;
      ALTER TABLE deferred_questions ADD COLUMN subject_asked_of text;
    `,
  },
  {
    version: 81,
    name: "accounts.usage_limit_* and sessions.limited_* — a subscription at its usage limit is one Inbox line (AFK-1230)",
    // AFK-1230. The turn that meets its account's usage window stamps the
    // account until the window resets, which the Inbox lists once and the
    // ready sweep holds work on, and marks its session, which waits on the
    // window rather than reading as asking you and is revived at the reset.
    sql: `
      ALTER TABLE accounts ADD COLUMN usage_limit_at timestamptz(3);
      ALTER TABLE accounts ADD COLUMN usage_limit_until timestamptz(3);
      ALTER TABLE sessions ADD COLUMN limited_until timestamptz(3);
      ALTER TABLE sessions ADD COLUMN limited_account_id text;
      CREATE INDEX idx_sessions_limited ON sessions (limited_until) WHERE limited_until IS NOT NULL;
    `,
  },
  {
    version: 82,
    name: "demo_decks.passes_released_at — a deck stops waiting on a pass before its hour (AFK-1261)",
    // AFK-1261. A deck waited on its architecture and UX passes however
    // long they ran, and a 14 Oct deck finished 6 h 35 m after its hour.
    // Shortly before the hour the sweep tells the assembler to finish
    // without a pass still running, once, and stamps it here.
    sql: `
      ALTER TABLE demo_decks ADD COLUMN passes_released_at timestamptz(3);
    `,
  },
  {
    version: 83,
    name: "limits becomes expiries, and the spend ceiling moves to spend_ceilings (AFK-1139)",
    contracts: {
      oldest: 83,
      why: "The release before reads and writes limits, limit_wakes and spend_wake_state, and the 11 columns this step drops, all of which this step's commit (AFK-1139) moved to expiries and spend_ceilings.",
    },
    // AFK-1139. The limits register was built for quotas read from service
    // APIs, a never-cross flag that stops the ready sweep, and expiries; only
    // the expiries took. The register keeps expiries alone, as the ops
    // manager's expiry register, and the one never-cross row it ever had, a
    // product's weekly spend ceiling, gets a table of its own carrying what
    // the sweeps read of it, with `limit_wakes`' over flag folded in.
    // `spend_wake_state` is an older sweep's leftover that nothing reads.
    //
    // Before the quota columns go, any cap or reading is appended to the
    // entry's wording ("— cap 500; read 197 by hand on 7 Oct 2026"), so
    // nothing is lost before each ops manager's one review, which every
    // product with entries is owed (`expiry_review_owed_at`). Ids are kept:
    // docs cite entries by number. Every entry was product-scoped, so the
    // client scope goes, and with it any row that had none.
    sql: `
      CREATE TABLE spend_ceilings (
        product_id       text PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
        cap_usd          double precision,
        reading_usd      double precision,
        read_at          timestamptz(3),
        fired_count      integer NOT NULL DEFAULT 0,
        baseline_reading double precision,
        baseline_at      timestamptz(3),
        over             integer NOT NULL DEFAULT 0,
        notified_at      timestamptz(3),
        created_at       timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        updated_at       timestamptz(3) NOT NULL DEFAULT statement_timestamp()
      );
      INSERT INTO spend_ceilings (
        product_id, cap_usd, reading_usd, read_at, fired_count, baseline_reading, baseline_at,
        over, notified_at, created_at, updated_at
      )
      SELECT DISTINCT ON (l.product_id)
             l.product_id, l.cap, l.current_reading, l.read_at, l.fired_count, l.baseline_reading, l.baseline_at,
             COALESCE(w.over, 0), w.notified_at, l.created_at, l.updated_at
        FROM limits l LEFT JOIN limit_wakes w ON w.limit_id = l.id
       WHERE l.service = 'spend' AND l.what_capped = 'weekly_ceiling' AND l.product_id IS NOT NULL
       ORDER BY l.product_id, l.updated_at DESC;
      DELETE FROM limits WHERE service = 'spend' AND what_capped = 'weekly_ceiling';
      DROP TABLE limit_wakes;
      DROP TABLE spend_wake_state;

      DELETE FROM limits WHERE product_id IS NULL;
      UPDATE limits SET what_capped = what_capped || ' — ' || concat_ws('; ',
          CASE WHEN cap IS NOT NULL THEN 'cap ' || cap::text END,
          CASE WHEN current_reading IS NOT NULL THEN
            'read ' || current_reading::text
              || CASE WHEN read_how = 'api' THEN ' by API' ELSE ' by hand' END
              || COALESCE(' on ' || to_char(read_at AT TIME ZONE 'UTC', 'FMDD Mon YYYY'), '')
          END)
       WHERE cap IS NOT NULL OR current_reading IS NOT NULL;

      ALTER TABLE products ADD COLUMN expiry_review_owed_at timestamptz(3);
      UPDATE products SET expiry_review_owed_at = statement_timestamp()
       WHERE id IN (SELECT product_id FROM limits);

      ALTER TABLE limits
        DROP COLUMN client_id,
        DROP COLUMN cap,
        DROP COLUMN current_reading,
        DROP COLUMN read_at,
        DROP COLUMN read_how,
        DROP COLUMN collector,
        DROP COLUMN collector_ref,
        DROP COLUMN never_cross,
        DROP COLUMN fired_count,
        DROP COLUMN baseline_reading,
        DROP COLUMN baseline_at;
      ALTER TABLE limits ALTER COLUMN product_id SET NOT NULL;
      ALTER TABLE limits RENAME COLUMN what_capped TO what_lapses;
      ALTER TABLE limits RENAME TO expiries;
      ALTER INDEX idx_limits_product RENAME TO idx_expiries_product;

      ALTER TABLE ops_wakes DROP CONSTRAINT ops_wakes_kind_check;
      ALTER TABLE ops_wakes ADD CONSTRAINT ops_wakes_kind_check CHECK (kind IN ('train','expiry','rehearsal','review'));
    `,
  },
  {
    version: 84,
    name: "commit_verdicts' fix_todo_id, fixed_by and replaced_note, and commit_review_owed — a fixed fail comes back to review, and a refused wake stays owed (AFK-1627)",
    // AFK-1627. A fail names the todo filed for its fix (`fix_todo_id`):
    // once it closes done, the review lists the commit again. A pass that
    // replaces a fail names the commit that fixed it (`fixed_by`) and keeps
    // the fail's note (`replaced_note`), so a gate whose range lacks the fix
    // still reads the fail. `commit_review_owed` is an on-demand review wake
    // that started nothing (the role live, paused, or inside the 10-minute
    // gap), which the commit review sweep retries until one starts.
    sql: `
      ALTER TABLE commit_verdicts ADD COLUMN fix_todo_id text;
      ALTER TABLE commit_verdicts ADD COLUMN fixed_by text;
      ALTER TABLE commit_verdicts ADD COLUMN replaced_note text;
      CREATE TABLE commit_review_owed (
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        role       text NOT NULL,
        owed_at    timestamptz(3) NOT NULL,
        why        text NOT NULL,
        PRIMARY KEY (product_id, role)
      );
    `,
  },
  {
    version: 85,
    name: "commit_verdicts.card_id and the held verdict — a verdict that waits on a card (AFK-1587)",
    contracts: {
      oldest: 1,
      why: "commit_verdicts_held_card is new and names verdict, but holds wherever verdict isn't 'held' and card_id, a column this step adds, is null. The release before writes neither, so it runs on this.",
    },
    // AFK-1587. A reviewer whose only missing piece is the answer on a
    // stored card records `held`, naming that card; a fail was the only way
    // to say so, and nothing judged the commit again once the card was
    // answered. The gates read held as unmet, and the review re-queues the
    // commit once its card is answered or withdrawn.
    sql: `
      ALTER TABLE commit_verdicts ADD COLUMN card_id text;
      ALTER TABLE commit_verdicts DROP CONSTRAINT commit_verdicts_verdict_check;
      ALTER TABLE commit_verdicts ADD CONSTRAINT commit_verdicts_verdict_check CHECK (verdict IN ('pass', 'fail', 'held'));
      ALTER TABLE commit_verdicts ADD CONSTRAINT commit_verdicts_held_card CHECK ((verdict = 'held') = (card_id IS NOT NULL));
    `,
  },
  {
    version: 86,
    name: "do_messages — a message to a parked Do is saved for its revive inside the ceiling (AFK-1649)",
    // AFK-1649. A peer's SendMessage to a parked Do, and the platform's own
    // word to one, revived it at once outside the cell's ceiling and the load
    // hold. Now the words are saved here and the todo stamped due; the ready
    // sweep's revive tells them after what the Do is owed, oldest first.
    sql: `
      CREATE TABLE do_messages (
        rowid      bigint GENERATED BY DEFAULT AS IDENTITY,
        id         text PRIMARY KEY,
        todo_id    text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
        sender     text,
        message    text NOT NULL,
        event      text NOT NULL,
        created_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        told_at    timestamptz(3)
      );
      CREATE INDEX idx_do_messages_untold ON do_messages (todo_id, created_at) WHERE told_at IS NULL;
    `,
  },
  {
    version: 87,
    name: "limit_readings keyed on when it was read — a reading after a limits reset is stored (AFK-852)",
    contracts: {
      oldest: 1,
      why: "limit_readings is re-keyed to take at as well, but the release before inserts its readings ON CONFLICT DO NOTHING with no key named, which any unique index meets, so it runs on this and stores a reading or two more.",
    },
    // AFK-852. The key was the reading's value, so after a provider-side
    // reset that kept the window's resets_at, every reading below the old
    // figure repeated one the week had passed and was dropped: the gauge and
    // the sweep's stop read the pre-reset figure until the window rolled. A
    // reading is now kept where it differs from the newest row, and the key
    // leads with the event's own instant, which the backfill stamps too.
    // The value stays in it: two readings in one millisecond that differ,
    // as two sessions on one account can report, are both kept, as they
    // were, so no stored row breaks the new key.
    sql: `
      ALTER TABLE limit_readings DROP CONSTRAINT limit_readings_account_id_window_resets_at_utilization_key;
      DROP INDEX idx_limit_readings_account_window_at;
      CREATE UNIQUE INDEX idx_limit_readings_account_window_at
        ON limit_readings (account_id, "window", at, resets_at, utilization);
    `,
  },
  {
    version: 88,
    name: "demo_slides.rehearsal_started_at — a journey's rehearsal is timed, and only journeys are bounded (AFK-748)",
    // AFK-748. A deck is no longer sized to a sitting: every slide that asks
    // goes on it, and only journeys are bounded, by whether one more
    // rehearsal fits before the hour. A rehearsal takes as long as the
    // longest measured, from this stamp (its agent's first read_journey) to
    // clip_recorded_at.
    sql: `
      ALTER TABLE demo_slides ADD COLUMN rehearsal_started_at timestamptz(3);
    `,
  },
  {
    version: 90,
    name: "push_log — every push sent or withheld, per device (AFK-456)",
    // AFK-456. Nothing could say whether a push reached a device: a demo
    // deck is stamped announced whether or not its send succeeded, and
    // `inbox_pushes` forgets a gone item after a day. One row per push sent
    // (each device's status or error in `devices`) and per push withheld
    // (`reason`), kept for good and outliving its session and its Inbox
    // items, so a week can be counted afterwards. Read by SQL alone.
    sql: `
      CREATE TABLE push_log (
        id         text PRIMARY KEY,
        at         timestamptz(3) NOT NULL,
        kind       text NOT NULL,
        sent       boolean NOT NULL,
        reason     text,
        tag        text,
        title      text,
        url        text,
        session_id text,
        keys       jsonb,
        coalesced  boolean NOT NULL DEFAULT false,
        devices    jsonb NOT NULL DEFAULT '[]'::jsonb,
        error      text
      );
      CREATE INDEX idx_push_log_at ON push_log (at);
      CREATE INDEX idx_push_log_session ON push_log (session_id, at);
    `,
  },
  {
    version: 91,
    name: "finding_discharged backfilled on findings taken before 2026-10-19 (AFK-304)",
    // AFK-304. The Inbox now lists every session that ended holding a
    // finding it took over. AFK-287's audit of 18 Oct settled every one
    // taken before then, by hand, so each still read as held by the rule
    // gets the event that clears it, as if it had been let go, rather than
    // the Inbox reading a date of its own: the guard and the Inbox keep one
    // rule. 'ask_questions' is the card tool the rule reads.
    sql: `
      WITH taken AS (
        SELECT DISTINCT ON (session_id) session_id, seq, created_at
          FROM session_events WHERE type = 'finding_taken'
         ORDER BY session_id, seq DESC
      )
      INSERT INTO session_events (session_id, type, payload)
      SELECT t.session_id, 'finding_discharged', '{"tool":"backfill","by":"AFK-304"}'::json
        FROM taken t
       WHERE t.created_at < '2026-10-19T00:00:00Z'
         AND NOT EXISTS (
           SELECT 1 FROM session_events e
            WHERE e.session_id = t.session_id AND e.seq > t.seq
              AND ((e.type = 'permission_request' AND e.payload ->> 'toolName' = 'mcp__harness__ask_questions')
                   OR e.type = 'finding_discharged')
         );
    `,
  },
  {
    version: 92,
    name: "readiness_deferrals — the ops manager defers a todo's readiness check until one of its needs closes (AFK-1677)",
    // AFK-1677. A todo whose trust can only be worded once a need delivers
    // was listed by read_readiness at every three-hourly ask, each a full
    // ops-manager wake that filed nothing. A deferral leaves it out of the
    // check while that need is open and still a need; once it closes, done
    // or won't do, or the edge is cut, the todo is listed again. It holds no
    // start: the todo is still unchecked, so the sweep starts nothing.
    sql: `
      CREATE TABLE readiness_deferrals (
        todo_id       text PRIMARY KEY REFERENCES todos(id) ON DELETE CASCADE,
        until_todo_id text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
        note          text,
        created_at    timestamptz(3) NOT NULL DEFAULT statement_timestamp()
      );
      CREATE INDEX idx_readiness_deferrals_until ON readiness_deferrals (until_todo_id);
    `,
  },
  {
    version: 93,
    name: "macs.roles, macs.lease_users — a Mac takes the jobs its roles name, and may lease simulators as one-shot users (AFK-1005)",
    // AFK-1005. The roles an agent names at its hello: what it takes. A row
    // from before holds all four, which is what an agent naming none means.
    // lease_users: its simulator leases run as users its root helper makes.
    sql: `
      ALTER TABLE macs ADD COLUMN roles text NOT NULL DEFAULT '["vm","simulator","device","peripheral"]';
      ALTER TABLE macs ADD COLUMN lease_users integer NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 94,
    name: "route_readings, route_flags — each route's timings by install, and what Overview says of them (AFK-1745)",
    // AFK-1745. One row per install, route, method and hour: a
    // log-scale histogram of durations (bucket i holds requests up to
    // 2^(i/4) ms), the 5xx count, and the statements and bytes of the
    // requests whose wrapper counted them. A hub's two replicas add into the
    // same row. route_flags holds each condition the check found: a route
    // over its register target, or slower than under the last install.
    sql: `
      CREATE TABLE route_readings (
        version         text NOT NULL,
        method          text NOT NULL,
        route           text NOT NULL,
        hour            timestamptz(3) NOT NULL,
        requests        integer NOT NULL,
        errors          integer NOT NULL,
        timed           integer NOT NULL,
        histogram       integer[] NOT NULL,
        counted         integer NOT NULL,
        statements      bigint NOT NULL,
        statements_max  integer NOT NULL,
        bytes           bigint NOT NULL,
        bytes_max       integer NOT NULL,
        PRIMARY KEY (version, method, route, hour)
      );
      CREATE INDEX idx_route_readings_hour ON route_readings (hour);
      CREATE TABLE route_flags (
        version     text NOT NULL,
        method      text NOT NULL,
        route       text NOT NULL,
        kind        text NOT NULL CHECK (kind IN ('target','slower')),
        quality     text NOT NULL,
        reading     jsonb NOT NULL,
        since       timestamptz(3) NOT NULL,
        seen_at     timestamptz(3) NOT NULL,
        cleared_at  timestamptz(3),
        woken_role  text,
        woken_at    timestamptz(3),
        PRIMARY KEY (version, method, route, kind, quality)
      );
    `,
  },  {
    version: 95,
    name: "verifications, landings.verification_id — a Verify's rounds on a Do's branch, and the pass a landing carries (AFK-1746)",
    // AFK-1746. One row per Verify round a Do asks for: the branch head it
    // reads, the patch-id of that head's diff against main (a pass holds for
    // any head with the same one), the Do's proof, disputes and rulings, the
    // session that ran it and what it recorded. The landing names the pass
    // its gate let through, so its head_sha is the head that passed and its
    // landed_sha the commit that landed.
    sql: `
      CREATE TABLE verifications (
        id            text PRIMARY KEY,
        product_id    text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        todo_id       text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
        do_session_id text NOT NULL,
        repo_name     text NOT NULL,
        branch        text NOT NULL,
        head_sha      text NOT NULL,
        patch_id      text NOT NULL,
        round         integer NOT NULL,
        state         text NOT NULL CHECK (state IN ('queued','running','passed','sent_back','lapsed')),
        session_id    text,
        proof         text NOT NULL,
        disputes      jsonb NOT NULL DEFAULT '[]',
        rulings       jsonb NOT NULL DEFAULT '[]',
        findings      jsonb NOT NULL DEFAULT '[]',
        note          text,
        created_at    timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        started_at    timestamptz(3),
        ended_at      timestamptz(3)
      );
      CREATE INDEX idx_verifications_todo ON verifications (todo_id, round);
      CREATE INDEX idx_verifications_session ON verifications (session_id);
      CREATE INDEX idx_verifications_queued ON verifications (created_at) WHERE state = 'queued';
      ALTER TABLE landings ADD COLUMN verification_id text;
    `,
  },
  {
    version: 96,
    name: "credentials.todos — a product's credential may reach only the Dos of the todos it names (AFK-1780)",
    // AFK-1780. A JSON array of todo ids. Empty, the credential reaches its
    // jobs as before; naming todos, only a Do on one of them is handed it.
    sql: `
      ALTER TABLE credentials ADD COLUMN todos text NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 97,
    name: "range_reviews — a release Verify of a delivered range, the `range` gate reads it (AFK-1749)",
    // AFK-1749. One row per release Verify a chain step's `range` gate asked
    // for: the ranges it reads (the version's repo, then the code it runs at
    // a pin), the session that ran it, what it recorded, the fix todos a fail
    // filed, and the session whose delivery asked, told of a fail.
    sql: `
      CREATE TABLE range_reviews (
        id          text PRIMARY KEY,
        product_id  text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        chain       text NOT NULL,
        target      text NOT NULL,
        ranges      jsonb NOT NULL,
        state       text NOT NULL CHECK (state IN ('queued','running','passed','failed','lapsed')),
        session_id  text,
        asked_by    text,
        findings    jsonb NOT NULL DEFAULT '[]',
        fix_todos   jsonb NOT NULL DEFAULT '[]',
        note        text,
        created_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        started_at  timestamptz(3),
        ended_at    timestamptz(3)
      );
      CREATE INDEX idx_range_reviews_product ON range_reviews (product_id, created_at);
      CREATE INDEX idx_range_reviews_session ON range_reviews (session_id);
    `,
  },
  {
    version: 98,
    name: "plan_verifications — a plan Verify's rounds on an exploration's draft, which make_plan waits on (AFK-1750)",
    // AFK-1750. One row per round an exploration asks for on one of its
    // drafts, a document or a design: the content it reads (a hash of the
    // document's title and text, or the design's version), the rulings the
    // user gave on findings the exploration would not fix, the session that
    // ran it and what it recorded. make_plan reads a pass on the draft's
    // content as it stands.
    sql: `
      CREATE TABLE plan_verifications (
        id                     text PRIMARY KEY,
        product_id             text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        exploration_session_id text NOT NULL,
        doc_id                 text,
        design_id              text,
        content_key            text NOT NULL,
        round                  integer NOT NULL,
        state                  text NOT NULL CHECK (state IN ('running','passed','sent_back','lapsed')),
        session_id             text,
        context                text NOT NULL DEFAULT '',
        rulings                jsonb NOT NULL DEFAULT '[]',
        findings               jsonb NOT NULL DEFAULT '[]',
        note                   text,
        created_at             timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        ended_at               timestamptz(3),
        CHECK ((doc_id IS NULL) <> (design_id IS NULL))
      );
      CREATE INDEX idx_plan_verifications_draft ON plan_verifications (exploration_session_id, round);
      CREATE INDEX idx_plan_verifications_session ON plan_verifications (session_id);
    `,
  },
  {
    version: 99,
    name: "todos.rest_for 'verifying' → 'proving' — Verifying is a Verify's column now (AFK-1747)",
    contracts: {
      oldest: 99,
      why: "The release before writes 'verifying' to todos.rest_for from its rest tool, which this CHECK refuses. Step 117 takes 'verifying' again, but this mark stands as written: too strict is safe.",
    },
    // AFK-1747. Activity's Verifying column is a Do's change in its Verify's
    // hands, and the column a clock rest on the work proving itself puts its
    // card in is Proving. A rest written before reads the same, renamed.
    sql: `
      ALTER TABLE todos DROP CONSTRAINT todos_rest_for_check;
      UPDATE todos SET rest_for = 'proving' WHERE rest_for = 'verifying';
      ALTER TABLE todos ADD CONSTRAINT todos_rest_for_check CHECK (rest_for IS NULL OR rest_for IN ('proving','blocked'));
    `,
  },
  {
    version: 100,
    name: "route_readings.warm — a server's warm-up in rows of its own, judged by nothing (AFK-1805)",
    contracts: {
      oldest: 100,
      why: "The release before upserts route_readings ON CONFLICT (version, method, route, hour), which no unique index matches past this step, so every minute's flush fails and its tallies are lost.",
    },
    // AFK-1805. What a server answers in its first minutes after it starts
    // is slow whatever the install, so it is tallied apart, by the same key
    // and a `warm` flag beside it. Rows read before are left as they were,
    // past the warm-up.
    sql: `
      ALTER TABLE route_readings ADD COLUMN warm boolean NOT NULL DEFAULT false;
      ALTER TABLE route_readings DROP CONSTRAINT route_readings_pkey;
      ALTER TABLE route_readings ADD PRIMARY KEY (version, method, route, hour, warm);
    `,
  },
  {
    version: 101,
    name: "person_link_codes — a Mac's person links a hub sign-in to themself (AFK-1937)",
    // AFK-1937, for the cutover (AFK-815). A one-time code a person mints on
    // a Mac, kept as its hash, which the hub's door redeems at a first
    // sign-in by an identity afk has never met: that identity becomes the
    // code's person's rather than a new person's. The code rides across in
    // the restored board; the identity comes only from the verified token.
    sql: `
      CREATE TABLE person_link_codes (
        code_hash        text PRIMARY KEY,
        person_id        text NOT NULL REFERENCES people(id),
        created_at       timestamptz(3) NOT NULL,
        expires_at       timestamptz(3) NOT NULL,
        redeemed_at      timestamptz(3),
        redeemed_issuer  text,
        redeemed_subject text
      );
      CREATE INDEX idx_person_link_codes_person ON person_link_codes (person_id);
    `,
  },
  {
    version: 102,
    name: "cells.registry_disk, and alert_sources.kind takes 'cell_disk' — a cell's Zot disk, watched (AFK-1813)",
    // AFK-1813. Dev Squad's cell Zot filled during a release push and the
    // build failed. Its agent now reads Zot's disk at each hello and says it,
    // kept here as JSON, null where it couldn't be read; and a `cell_disk`
    // source on the hub's own product wakes the ops manager from 80%, as
    // `vm_disk` does for Colima's VM (migration 31).
    sql: `
      ALTER TABLE cells ADD COLUMN registry_disk text;
      ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
      ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk'));
    `,
  },
  {
    version: 103,
    name: "ops_wakes.kind takes 'targets' — a measured gate's watch breach wakes the ops manager once per delivery (AFK-1752)",
    // AFK-1752. The subject is the delivery whose watch the place crossed
    // the Quality register's targets in.
    sql: `
      ALTER TABLE ops_wakes DROP CONSTRAINT ops_wakes_kind_check;
      ALTER TABLE ops_wakes ADD CONSTRAINT ops_wakes_kind_check CHECK (kind IN ('train','expiry','rehearsal','review','targets'));
    `,
  },
  {
    version: 104,
    name: "a11y_checks — what the accessibility check read of afk's pages, once per install (AFK-2045)",
    // AFK-2045. Q8 of afk's Quality register read in a browser after each
    // install: one row per install, the check's outcome ('read', or why it
    // couldn't), what it found as JSON, and whom that woke, once.
    sql: `
      CREATE TABLE a11y_checks (
        version text PRIMARY KEY,
        checked_at timestamptz NOT NULL,
        outcome text NOT NULL,
        detail text,
        findings jsonb NOT NULL DEFAULT '[]'::jsonb,
        woken_role text,
        woken_at timestamptz
      );
      CREATE INDEX idx_a11y_checks_checked ON a11y_checks (checked_at);
    `,
  },
  {
    version: 105,
    name: "sessions.verify_kind — which kind of Verify a session is, written at its birth (AFK-2008)",
    contracts: {
      oldest: 1,
      why: "sessions_verify_kind_check is new, on verify_kind, a column this step adds. A null passes it, and the release before never writes verify_kind, so it runs on this.",
    },
    // AFK-2008. A Verify reads a Do's change, a plan draft or a delivered
    // range, and each reader probed the three tables in its own order to
    // find out which. Its start writes the kind now; every Verify born before
    // is backfilled from the round it claimed. A row a hub's old leader
    // writes during a rolling update has none, and `roundOfSession` and its
    // SQL twin fall back to the probe for it.
    sql: `
      ALTER TABLE sessions ADD COLUMN verify_kind text CHECK (verify_kind IN ('change', 'plan', 'range'));
      UPDATE sessions s SET verify_kind = 'range' WHERE s.verify_kind IS NULL AND EXISTS (SELECT 1 FROM range_reviews r WHERE r.session_id = s.id);
      UPDATE sessions s SET verify_kind = 'plan' WHERE s.verify_kind IS NULL AND EXISTS (SELECT 1 FROM plan_verifications p WHERE p.session_id = s.id);
      UPDATE sessions s SET verify_kind = 'change' WHERE s.verify_kind IS NULL AND EXISTS (SELECT 1 FROM verifications v WHERE v.session_id = s.id);
    `,
  },
  {
    version: 106,
    name: "place_readings — each delivery target's probed URLs, timed by the hour (AFK-1753)",
    // AFK-1753. What the probes the Ops policy declares (`probe: <target>
    // <url>`) answered, one row per product, target, URL, hour, the version
    // the target last received ('' before any) and the status it answered
    // ('200', '302', 'timeout', 'failed'): a histogram of durations in route
    // readings' buckets, the count of failures (a 5xx or no answer), and the
    // bodies' bytes. The measured `targets` gate reads them (AFK-1752).
    sql: `
      CREATE TABLE place_readings (
        product_id  text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        target      text NOT NULL,
        url         text NOT NULL,
        hour        timestamptz(3) NOT NULL,
        version     text NOT NULL,
        status      text NOT NULL,
        requests    integer NOT NULL,
        errors      integer NOT NULL,
        histogram   integer[] NOT NULL,
        bytes       bigint NOT NULL,
        bytes_max   integer NOT NULL,
        PRIMARY KEY (product_id, target, url, hour, version, status)
      );
      CREATE INDEX idx_place_readings_hour ON place_readings (hour);
    `,
  },
  {
    version: 107,
    name: "do_messages also keeps words owed to a product's role, retried until told or woken (AFK-2070)",
    contracts: {
      oldest: 1,
      why: "do_messages_one_address is new and names todo_id, but holds wherever todo_id is set and product_id, a column this step adds, is null, which is every row the release before writes. So it runs on this.",
    },
    // AFK-2070. A held tell to a finishing role whose wake was then refused
    // (the kill switch paused, the role or its skill off) was only logged.
    // Such words are now saved here too, addressed to a product's role by
    // its job and the caller's key rather than to a Do's todo, claimed as
    // told when said (`told_at`), and deleted once told or woken; the owed
    // words sweep says again what is still here. A role's row has no todo,
    // so the history role scoped to a client never reads it.
    sql: `
      ALTER TABLE do_messages ALTER COLUMN todo_id DROP NOT NULL;
      ALTER TABLE do_messages ADD COLUMN product_id text REFERENCES products(id) ON DELETE CASCADE;
      ALTER TABLE do_messages ADD COLUMN job text;
      ALTER TABLE do_messages ADD COLUMN key text;
      ALTER TABLE do_messages ADD COLUMN wake_label text;
      ALTER TABLE do_messages ADD COLUMN users_words boolean NOT NULL DEFAULT false;
      ALTER TABLE do_messages ADD CONSTRAINT do_messages_one_address CHECK (
        (todo_id IS NOT NULL AND product_id IS NULL)
        OR (todo_id IS NULL AND product_id IS NOT NULL AND job IS NOT NULL AND key IS NOT NULL AND wake_label IS NOT NULL)
      );
      CREATE UNIQUE INDEX idx_do_messages_role ON do_messages (product_id, job, key) WHERE product_id IS NOT NULL;
    `,
  },  {
    version: 108,
    name: "a11y_checks.tries — how many times the accessibility check has tried an install (AFK-2094)",
    // AFK-2094. A read that failed is tried again on later ticks, a bounded
    // number of times, before it stands and shows on Overview's Worth a
    // look. Every row before it was one try.
    sql: `
      ALTER TABLE a11y_checks ADD COLUMN tries integer NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 109,
    name: "environments, deliveries, tool_calls and check_runs may be interrupted (AFK-2013)",
    // AFK-2013. Work a restart cut off is said one way on every record of
    // work in flight, `interrupted`, as landings, images and release builds
    // already said it; these four said `failed` or `error` with prose, and a
    // reader matched the prose. Only widened: a release before this one
    // never writes the new state, and reads it as an ended record. The
    // environments and deliveries those writers left are said the new way
    // too, so the hub's sweep still deploys again a commit whose deploy was
    // lost before this step. Tool calls are left as they were: the release
    // before this one shows a call's state through a table it lacks this
    // state in, and an old failed call reads the same either way.
    sql: `
      ALTER TABLE environments DROP CONSTRAINT environments_state_check;
      ALTER TABLE environments ADD CONSTRAINT environments_state_check
        CHECK (state IN ('deploying', 'deployed', 'failed', 'stopped', 'interrupted'));
      ALTER TABLE deliveries DROP CONSTRAINT deliveries_state_check;
      ALTER TABLE deliveries ADD CONSTRAINT deliveries_state_check
        CHECK (state IN ('evaluated', 'superseded', 'refused', 'declined', 'running', 'delivered', 'failed', 'interrupted'));
      ALTER TABLE tool_calls DROP CONSTRAINT tool_calls_state_check;
      ALTER TABLE tool_calls ADD CONSTRAINT tool_calls_state_check
        CHECK (state IN ('running', 'ok', 'failed', 'refused', 'stored', 'declined', 'interrupted'));
      ALTER TABLE check_runs DROP CONSTRAINT check_runs_state_check;
      ALTER TABLE check_runs ADD CONSTRAINT check_runs_state_check
        CHECK (state IN ('running', 'passed', 'failed', 'timed_out', 'error', 'interrupted'));
      UPDATE environments SET state = 'interrupted'
       WHERE state = 'failed'
         AND (output LIKE '%afk restarted during this deploy%' OR output ~ 'the cell''s agent restarted (while|before) it ran this [a-z-]+, and lost it');
      UPDATE deliveries SET state = 'interrupted'
       WHERE state = 'failed' AND output LIKE '%afk restarted during this delivery, and it wasn''t resumed%';
    `,
  },
  {
    version: 110,
    name: "route_readings.started — installs ordered by when their servers started (AFK-2122)",
    // AFK-2122. Installs were ordered by the hour of their first reading, so
    // two begun in one hour tied, and the route check could judge an install
    // against the one before the one it replaced. Each row keeps when the
    // server that tallied it started, the earliest of a hub's replicas. The
    // release before this one writes no start, so the column is nullable and
    // an install with none falls back to its first hour.
    sql: `
      ALTER TABLE route_readings ADD COLUMN started timestamptz;
    `,
  },
  {
    version: 111,
    name: "board_flags — the counts the real board holds more of than REAL says (AFK-2105)",
    // AFK-2105. The board-size reading, hourly on the leader: one row per
    // count and REAL's value for it, so a count stays outgrown across
    // installs and wakes its owner once, and raising REAL makes the next
    // outgrowing a row of its own. Only added: a release before this one
    // never reads it.
    sql: `
      CREATE TABLE board_flags (
        count text NOT NULL,
        real integer NOT NULL,
        held integer NOT NULL,
        since timestamptz NOT NULL,
        seen_at timestamptz NOT NULL,
        cleared_at timestamptz,
        woken_role text,
        woken_at timestamptz,
        PRIMARY KEY (count, real)
      );
    `,
  },
  {
    version: 112,
    name: "route_readings.noted — statements kept for every timed request, not only readRoute's (AFK-2133)",
    // AFK-2133. Statements were kept only beside the requests readRoute
    // rendered (`counted`), so a plain handler read none. Each row now counts
    // the timed requests whose statements it keeps. The release before
    // writes none, so the column is nullable with no default, and a row
    // without it is read as before: its statements over `counted`.
    sql: `
      ALTER TABLE route_readings ADD COLUMN noted integer;
    `,
  },
  {
    version: 113,
    name: "alert_sources.kind takes 'build_failures' — a hub's builds that keep failing wake the ops manager (AFK-2140)",
    // AFK-2140. The M5's afk/default failed 263 times in twelve days and told
    // nobody; a hub's toolchain and release builds retried the same way. A
    // `build_failures` source on the hub's own product reads their records,
    // as `cell_disk` does its cells' (migration 102).
    sql: `
      ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
      ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures'));
    `,
  },
  {
    version: 114,
    name: "a11y_checks.unsettled — the pages and widths the accessibility check read before they settled (AFK-2195)",
    // AFK-2195. The check reads a page once each URL it asked for has
    // answered, up to a cap; a page and width still waiting at the cap is
    // read as it stands and kept here, so the next install's check calls
    // nothing new there. The release before writes none, so it defaults to
    // none unsettled, which is how it read.
    sql: `
      ALTER TABLE a11y_checks ADD COLUMN unsettled jsonb NOT NULL DEFAULT '[]'::jsonb;
    `,
  },
  {
    version: 115,
    name: "route_prefetches — Next's link prefetches, tallied apart from page loads and judged by nothing (AFK-2211)",
    // AFK-2211. Next fetches the page behind every link the rail draws,
    // whether or not anyone opens it, so a page nobody opened had a Q1 row
    // made of prefetches alone. They are kept in a table of their own, of
    // route_readings' shape and key: a column on route_readings would have
    // grown the key the release before's upsert names (rule 2.3).
    sql: `
      CREATE TABLE route_prefetches (LIKE route_readings INCLUDING DEFAULTS);
      ALTER TABLE route_prefetches ADD PRIMARY KEY (version, method, route, hour, warm);
      CREATE INDEX idx_route_prefetches_hour ON route_prefetches (hour);
    `,
  },
  {
    version: 116,
    name: "route_readings.slow and route_prefetches.slow — what a slow request's time went on: in flight behind a full pool, a turn, its statements, the rest (AFK-2213)",
    // AFK-2213. Each timed request slower than its target has its time split
    // by what it waited on, summed in ms per row, prefetches' as page loads'.
    // The release before writes none, so the columns are nullable with no
    // default, and a row without them reads as no split kept.
    sql: `
      ALTER TABLE route_readings ADD COLUMN slow integer, ADD COLUMN slow_wait bigint, ADD COLUMN slow_turn bigint, ADD COLUMN slow_query bigint, ADD COLUMN slow_other bigint;
      ALTER TABLE route_prefetches ADD COLUMN slow integer, ADD COLUMN slow_wait bigint, ADD COLUMN slow_turn bigint, ADD COLUMN slow_query bigint, ADD COLUMN slow_other bigint;
    `,
  },
  {
    version: 117,
    name: "todos.rest_for takes 'verifying' again — the release before step 99 still writes it (AFK-2170)",
    // AFK-2170. Step 99 narrowed rest_for past what the release before it
    // writes, so its leader's rests were refused for the length of a rolling
    // update. The CHECK takes 'verifying' again, and the store reads it as
    // 'proving'; it narrows a release after this one.
    sql: `
      ALTER TABLE todos DROP CONSTRAINT todos_rest_for_check;
      ALTER TABLE todos ADD CONSTRAINT todos_rest_for_check CHECK (rest_for IS NULL OR rest_for IN ('proving','blocked','verifying'));
    `,
  },
  {
    version: 118,
    name: "sessions.lane — the lane a Do's start took its turn in, so a pulled upkeep todo counts as the Roadmap's (AFK-2245)",
    contracts: {
      oldest: 1,
      why: "sessions_lane_check is new, on lane, a column this step adds. A null passes it, and the release before never writes lane, so it runs on this.",
    },
    // AFK-2245. An upkeep todo that placed work needs starts on that row's
    // turn, so the pace can't read its lane off its row as it stands. The
    // start writes it here; a row without one, every start before and
    // every one the release before makes, reads its todo's row as before.
    sql: `
      ALTER TABLE sessions ADD COLUMN lane text CHECK (lane IN ('roadmap', 'upkeep', 'incident'));
    `,
  },
  {
    version: 120,
    name: "delivery_proposals, and ops_wakes.kind takes 'propose', 'confirm' and 'prepare' — a delivery work waits on is proposed (AFK-1925)",
    // AFK-1925. A landing that changes what a target delivers leaves one
    // proposal per target, its newest landed commit, until the ops manager is
    // woken to evaluate it; a newer landing re-arms it. The wakes to confirm an
    // evaluation once its evidence is met, and to prepare a hub release a
    // waiting todo needs, stamp ops_wakes by delivery and by build.
    sql: `
      CREATE TABLE delivery_proposals (
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        target     text NOT NULL,
        commit_sha text NOT NULL,
        landed_at  timestamptz(3) NOT NULL,
        woken_at   timestamptz(3),
        PRIMARY KEY (product_id, target)
      );
      ALTER TABLE ops_wakes DROP CONSTRAINT ops_wakes_kind_check;
      ALTER TABLE ops_wakes ADD CONSTRAINT ops_wakes_kind_check CHECK (kind IN ('train','expiry','rehearsal','review','targets','propose','confirm','prepare'));
    `,
  },
  {
    version: 121,
    name: "todos.rest_since and todos.wait_set_at — how long a parked Do has waited, for the stuck check's walk of Activity (AFK-1924)",
    // AFK-1924. rest_since is when a run of clock rests began: it carries
    // across a re-rest whatever its words, and starts again when the card
    // comes back to Activity, the Do parks on an event, or it says its wait
    // is new. wait_set_at is when the event wait standing now was written.
    // The release before writes neither, so both are nullable, and a null
    // reads as not yet known rather than as old.
    sql: `
      ALTER TABLE todos ADD COLUMN rest_since timestamptz(3), ADD COLUMN wait_set_at timestamptz(3);
    `,
  },
  {
    version: 122,
    name: "route_readings.processes and route_prefetches.processes — the processes timed requests forked, and those forked behind them (AFK-2271)",
    // AFK-2271. Each timed request's forks are summed per row with the most
    // in one, and a kept read's flight's are kept apart as `processes_behind`.
    // Outside the key the release before upserts by, and nullable with no
    // default as slow's are: a row without them reads as none counted.
    sql: `
      ALTER TABLE route_readings ADD COLUMN processes integer, ADD COLUMN processes_max integer, ADD COLUMN processes_behind integer;
      ALTER TABLE route_prefetches ADD COLUMN processes integer, ADD COLUMN processes_max integer, ADD COLUMN processes_behind integer;
    `,
  },
  {
    version: 119,
    name: "range_reviews.fixed_told_at — when a failed release Verify's asker and ops manager were told every fix had closed (AFK-2246)",
    // AFK-2246. The range review sweep tells them once every fix of a failed
    // review has closed as done, and stamps it so it tells once, whatever
    // restarts between. The release before writes none and reads none, so
    // it is nullable, and a review failed before it reads as not yet told.
    sql: `
      ALTER TABLE range_reviews ADD COLUMN fixed_told_at timestamptz(3);
    `,
  },
  {
    version: 123,
    name: "check_run_tails — a running check's output so far, kept as it comes (AFK-2288)",
    // AFK-2288. The lander writes a running check's tail every few seconds,
    // quietly, into a table of its own, so the reads of check_runs aren't
    // sent back to work at every write. A row goes when its run ends, whose
    // output is on check_runs as before. The release before writes none and
    // reads none.
    sql: `
      CREATE TABLE check_run_tails (
        check_run_id text PRIMARY KEY REFERENCES check_runs(id) ON DELETE CASCADE,
        output       text NOT NULL,
        at           timestamptz(3) NOT NULL
      );
    `,
  },
  {
    version: 124,
    name: "stall_readings and stall_spells — the server's stalls by hour, install and process, and the long ones told (AFK-2295)",
    // AFK-2295. Each process tallies the windows its stall log found held
    // past AFK_STALL_MS and adds them here once a minute, keyed by its role
    // as well, since a stall is one process's and a standby's must never read
    // as the leader's. A stall past AFK_STALL_TELL_MS is kept in
    // stall_spells by its holder, the clocks whose ticks spanned it, so its
    // owner is told once per spell. The release before writes neither and
    // reads neither.
    sql: `
      CREATE TABLE stall_readings (
        version    text NOT NULL,
        hour       timestamptz(3) NOT NULL,
        role       text NOT NULL,
        started    timestamptz(3),
        stalls     integer NOT NULL,
        longest_ms integer NOT NULL,
        held_ms    bigint NOT NULL,
        PRIMARY KEY (version, hour, role)
      );
      CREATE INDEX idx_stall_readings_hour ON stall_readings (hour);
      CREATE TABLE stall_spells (
        holder     text PRIMARY KEY,
        since      timestamptz(3) NOT NULL,
        last_at    timestamptz(3) NOT NULL,
        last_ms    integer NOT NULL,
        longest_ms integer NOT NULL,
        stalls     integer NOT NULL,
        version    text NOT NULL,
        role       text NOT NULL,
        woken_role text,
        woken_at   timestamptz(3)
      );
    `,
  },
  {
    version: 125,
    name: "alert_sources.kind takes 'gateway_behind' — a cell gateway that stops taking its orders wakes the ops manager (AFK-2259)",
    // AFK-2259. A gateway that can't apply its orders keeps its last config,
    // the kill switch included, and twice only a failing proof found it. A
    // `gateway_behind` source on the hub's own product reads what each
    // cell's agent says it applied, as `cell_disk` does its Zot disk
    // (migration 102).
    sql: `
      ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
      ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind'));
    `,
  },
  {
    version: 126,
    name: "idx_range_reviews_target — a target's reviews newest first, for Activity's chain (AFK-1923)",
    // AFK-1923. A card waiting on a delivery to a held target follows the
    // target's newest failed review to its open fixes, at every poll of
    // Activity. The index by product alone read every target's reviews to
    // find that one; this reads only the target's. Expanding: the release
    // before reads the same table, and nothing it does is changed.
    sql: `
      CREATE INDEX idx_range_reviews_target ON range_reviews (product_id, target, created_at);
    `,
  },
  {
    version: 127,
    name: "todos.wait_on: a delivery wait on the todo's own landed commit is stamped own (AFK-2356)",
    // AFK-2356. `wait_for` stamps `own` on a delivery wait where the waiting
    // todo's own landing landed that exact commit, and the card sits in
    // Proving. Data only, once: this stamps the waits already standing. The
    // release before ignores the key, so it reads them as Blocked, as it did.
    sql: `
      UPDATE todos t SET wait_on = t.wait_on || '{"own":true}'::jsonb
       WHERE t.wait_on ->> 'kind' = 'delivery'
         AND EXISTS (SELECT 1 FROM landings l
                      WHERE l.product_id = t.product_id AND l.ref = t.ref AND l.state = 'landed'
                        AND l.repo_name = t.wait_on ->> 'repo' AND l.landed_sha = t.wait_on ->> 'commit');
    `,
  },
  {
    version: 128,
    name: "deferred_questions.held_on — a held row records the product of the role it sat with (AFK-2383)",
    // AFK-2383. A Do's batch that sat with another product's role past the
    // route's bound is held for that role, but the row carried only the
    // Do's product, so a role that died unread had it re-held for the Do's
    // own product's role of that job. Expanding: null is the row's own
    // product, as every row before it was, and the release before never
    // reads it.
    sql: `
      ALTER TABLE deferred_questions ADD COLUMN held_on text;
    `,
  },
  {
    version: 129,
    name: "installs — each version afk's server booted, and when it first did (AFK-2376)",
    // AFK-2376. A release was only a folder under ~/.afk/releases, so nothing
    // in the store said which day a change installed. The first process to
    // boot a version writes its row, and every later one leaves it be
    // (`installs.ts`). A new table: the release before neither reads nor
    // writes it.
    sql: `
      CREATE TABLE installs (
        version         text PRIMARY KEY,
        first_booted_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
      );
    `,
  },
  {
    version: 130,
    name: "landing_flags — each product's landings or checks slower than its past or its targets (AFK-2359)",
    // AFK-2359. The landing-speed reading, hourly on the leader: one row per
    // product, repo, measure, check and basis, so a measure stays flagged
    // across ticks and installs and tells its owner once, and one back after
    // a day's clear is a new finding. Only added: a release before this one
    // never reads it. 129 is AFK-2376's `installs`.
    sql: `
      CREATE TABLE landing_flags (
        product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        repo text NOT NULL,
        measure text NOT NULL,
        check_name text NOT NULL,
        basis text NOT NULL,
        now_value double precision NOT NULL,
        basis_value double precision NOT NULL,
        since timestamptz NOT NULL,
        seen_at timestamptz NOT NULL,
        cleared_at timestamptz,
        woken_role text,
        woken_at timestamptz,
        PRIMARY KEY (product_id, repo, measure, check_name, basis)
      );
    `,
  },
  {
    version: 131,
    name: "check_runs.state takes 'skipped' — a check whose declared paths a landing doesn't touch (AFK-2435)",
    // AFK-2435. A check in .afk/checks.yaml may declare the paths it covers,
    // and the lander records one it skips as a run that never ran, its
    // output why. Expanding: the release before never writes it.
    sql: `
      ALTER TABLE check_runs DROP CONSTRAINT check_runs_state_check;
      ALTER TABLE check_runs ADD CONSTRAINT check_runs_state_check
        CHECK (state IN ('running', 'passed', 'failed', 'timed_out', 'error', 'interrupted', 'skipped'));
    `,
  },
  {
    version: 132,
    name: "route_automated — software's requests, a script's or a session's browser's, tallied apart from people's and judged by nothing (AFK-2470)",
    // AFK-2470. A session's walk of the board read as people's waits and
    // raised Q1 rows nobody waited on. Its requests are kept in a table of
    // route_readings' shape and key, as route_prefetches are: a column
    // would grow the key the release before's upsert names (rule 2.3).
    sql: `
      CREATE TABLE route_automated (LIKE route_readings INCLUDING DEFAULTS);
      ALTER TABLE route_automated ADD PRIMARY KEY (version, method, route, hour, warm);
      CREATE INDEX idx_route_automated_hour ON route_automated (hour);
    `,
  },
  {
    version: 133,
    name: "deferred_questions.card_claim — a stored card's Accept is held by the call that took it until its write (AFK-2452)",
    // AFK-2452. An Accept was spent the moment the identical call found it,
    // so a call a restart cut off before its write used it up with nothing
    // run. Now the call claims it, naming the server holding it (leader.ts's
    // HOLDER), and the claim is cleared in the transaction of the write it
    // licensed. A claim a previous lifetime left is put back at takeover.
    // Expanding: the release before neither reads nor writes it, and reads a
    // claimed card as spent.
    sql: `ALTER TABLE deferred_questions ADD COLUMN card_claim text;`,
  },
  {
    version: 134,
    name: "alert_sources.kind takes 'docs_export' — a docs/store export the lander refused wakes the ops manager (AFK-1728)",
    // AFK-1728. Every export of afk's documents was refused for three days,
    // said only on the console. A `docs_export` source on the product reads
    // the lander's own record of a refused export, as `build_failures` does
    // a hub's builds (migration 113).
    sql: `
      ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
      ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export'));
    `,
  },
  {
    version: 135,
    name: "check_runs.state takes 'stopped' — a check the lander ended once another of its landing failed first (AFK-2483)",
    // AFK-2483. A landing's first check to fail on its code stops the rest,
    // and each is recorded stopped, its output what it printed and why.
    // Expanding: the release before never writes it.
    sql: `
      ALTER TABLE check_runs DROP CONSTRAINT check_runs_state_check;
      ALTER TABLE check_runs ADD CONSTRAINT check_runs_state_check
        CHECK (state IN ('running', 'passed', 'failed', 'timed_out', 'error', 'interrupted', 'skipped', 'stopped'));
    `,
  },
  {
    version: 136,
    name: "accounts.credential_unreadable_* — an account whose credential can't be read holds its starts (AFK-1983)",
    // AFK-1983. A start that fails because its account's own credential is
    // missing, unreadable or empty stamps the account, and the ready sweep
    // holds its clients' work rather than failing each todo once. Expanding:
    // the release before neither reads nor writes them.
    sql: `
      ALTER TABLE accounts ADD COLUMN credential_unreadable_at timestamptz(3);
      ALTER TABLE accounts ADD COLUMN credential_unreadable_why text;
    `,
  },
  {
    version: 137,
    name: "commit_review_owed dropped — nothing has read or written it since AFK-2053 (AFK-2062)",
    contracts: {
      oldest: 104,
      why: "Nothing has read or written commit_review_owed since 99eef36 (AFK-2053). Step 104 is the first that landed after it, so every release carrying 104 runs on this, and one from before 99eef36 doesn't.",
    },
    // AFK-2062. Migration 84's on-demand review wake lost its last reader
    // and writer in 99eef36 (AFK-2053). The drop waited until the hub ran
    // past f9dce29, whose commit-review-sweep.ts still read it; the hub now
    // runs 3089351d. commit_review_wakes stays: release-review-sweep.ts
    // reads it.
    sql: `DROP TABLE IF EXISTS commit_review_owed;`,
  },
];

/** The last legacy step. Every step after it is a file. */
export const LAST_LEGACY_VERSION = 137;

/**
 * Each file step's `seed` or `outside` work, by its version: the rare step
 * whose SQL can't say all it does. `migration-files.test.ts` holds every
 * key to a file step.
 */
export const STEP_CODE: Record<number, StepCode> = {
  // AFK-1945: the rows charged before their writers stamped them, stamped
  // with the todos their turns served, through the function the writers use.
  20261025212658: { seed: async (tx) => void (await stampSpendHistory(tx)) },
  // AFK-2929: the found work already in epics, offered once to each epic's creator.
  20261026135439: { seed: async (tx) => await offerFoundWork(tx) },
  // AFK-7169: the cut streams the meter charged at their ceiling since 9 Nov 2026, and the spend rows written from them.
  20261115085440: { seed: async (tx) => void (await repriceCutStreams(tx)) },
  // AFK-5795: the status moves of the days before session_moves, a day a statement.
  20261120215044: { outside: async (driver) => await backfillSessionMoves(driver) },
  // AFK-7292: the cuts a preemption explains since 9 Nov 2026, and the spend rows written from them.
  20261120231057: { seed: async (tx) => void (await repricePreemptedCuts(overDriver(tx), { since: REPRICE_FROM, unread: "not_fast", records: "preemptions" })) },
  // AFK-8849: the cuts the hub's take of a process or a hub restart explains since 9 Nov 2026, each marked with its act.
  20261121211856: { seed: async (tx) => void (await repricePreemptedCuts(overDriver(tx), { since: REPRICE_FROM, unread: "not_fast" })) },
  // AFK-8850: the cuts on Sonnet 5.5, Haiku 5.5 and Opus 5.6 an act of afk's explains since 9 Nov 2026, at their new top rates.
  20261229125539: { seed: async (tx) => void (await repricePreemptedCuts(overDriver(tx), { since: REPRICE_FROM, unread: "not_fast" })) },
  // AFK-8933: the unended sessions spawned on each account, built without holding writes to sessions.
  20261121215048: { outside: async (driver) => await liveSpawnAccountIndex(driver) },
  // AFK-10238: a product's document versions by time, built without holding writes to document_versions.
  20261125234638: { outside: async (driver) => await productVersionsIndex(driver) },
  // AFK-10240: the check runs that kept readings, built without holding writes to check_runs.
  20261125234708: { outside: async (driver) => await checkReadingsIndex(driver) },
  // AFK-9860: what was told and not yet heard, built without holding writes to deferred_questions or do_messages.
  20261126094236: { outside: async (driver) => await unheardIndexes(driver) },
  // AFK-11878: a check's runs at a commit with no landing, which the chain's check gate seeks, built without holding writes to check_runs.
  20261129184742: { outside: async (driver) => await releaseRunsIndex(driver) },
  // AFK-13014: the needs_you rests of the 31 days before needs_you_rests, a day a statement.
  20261204153150: { outside: async (driver) => await backfillNeedsYouRests(driver) },
  // AFK-8894: today's check runs by their end, which only Metrics' recent read names, built without holding writes to check_runs.
  20261204180103: { outside: async (driver) => await endedRunsIndex(driver) },
  // AFK-14487: an artefact's page in Confluence by the artefact, built without holding writes to wiki_pages.
  20261218184330: { outside: async (driver) => await artefactPagesIndex(driver) },
  // AFK-14943: the artefact check's redraft todos by its part, built without holding writes to todos.
  20261223135434: { outside: async (driver) => await artefactRedraftsIndex(driver) },
};

/**
 * The versions written to a product's own documents, newest first
 * (AFK-10238): what `listProductVersions` seeks, on the row value its page
 * compares, and the amendment whose Accept wrote each `accept` version it
 * lists, by its product, role and version. Built `CONCURRENTLY`, so no
 * document write or amendment waits on them, and again from anywhere, as
 * `liveSpawnAccountIndex` is.
 */
export async function productVersionsIndex(driver: Driver): Promise<void> {
  const indexes: [string, string][] = [
    ["idx_document_versions_product_at", "document_versions (product_id, at, document_id, version) WHERE product_id IS NOT NULL"],
    ["idx_policy_amendments_wrote", "policy_amendments (product_id, document_role, wrote_version) WHERE wrote_version IS NOT NULL"],
  ];
  for (const [index, on] of indexes) {
    const found = (
      await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
    ).rows[0] as { valid: boolean } | undefined;
    if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
    await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON ${on}`, []);
  }
}

/**
 * The sessions not yet ended that were spawned on an account (AFK-8933): the
 * few rows `accountUses`, `markAccountRemoved` and `liveSpawnAccountsByClient`
 * read, each with this predicate, which the planner needs a statement's own
 * to imply. Built `CONCURRENTLY`, so no write to `sessions` waits on it, and
 * again from anywhere, as `trigramIndexes` is: a build a crash or a timeout
 * left invalid is dropped and made again, since `IF NOT EXISTS` would take
 * the broken one for done.
 */
export async function liveSpawnAccountIndex(driver: Driver): Promise<void> {
  const index = "idx_sessions_live_spawn_account";
  const found = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
  ).rows[0] as { valid: boolean } | undefined;
  if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
  await driver.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON sessions (spawn_account_id)
      WHERE spawn_account_id IS NOT NULL AND status NOT IN ('ended', 'error')`,
    [],
  );
}

/**
 * The check runs that kept readings (AFK-10240): the few rows read_readings
 * seeks, by check and end, which its statement's own predicate implies.
 * Built `CONCURRENTLY`, so no write to `check_runs` waits on it, and again
 * from anywhere, as `liveSpawnAccountIndex` is.
 */
export async function checkReadingsIndex(driver: Driver): Promise<void> {
  const index = "idx_check_runs_readings";
  const found = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
  ).rows[0] as { valid: boolean } | undefined;
  if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
  await driver.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON check_runs (product_id, repo_name, name, ended_at DESC, readings_seq DESC)
      WHERE readings_seq IS NOT NULL`,
    [],
  );
}

/**
 * A check's runs at a commit with no landing behind them (AFK-11878): what
 * the chain's `check` gate seeks, by check and commit, which its
 * statement's own predicate implies. Built `CONCURRENTLY`, so no write to
 * `check_runs` waits on it, and again from anywhere, as `checkReadingsIndex` is.
 */
export async function releaseRunsIndex(driver: Driver): Promise<void> {
  const index = "idx_check_runs_release";
  const found = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
  ).rows[0] as { valid: boolean } | undefined;
  if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
  await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON check_runs (product_id, repo_name, name, sha) WHERE landing_id IS NULL`, []);
}

/**
 * The check runs by their end (AFK-8894), under `ended_at AT TIME ZONE
 * 'UTC'`, a key only `checkRunWindows`' `recent` read names: the last hours'
 * runs lie on a few hundred pages, but a finished day's or week's on
 * thousands, which a heap fetch a page reads slower cold than the scan, and
 * the planner would take a plain `(ended_at)` for those windows too. Built
 * `CONCURRENTLY`, so no write to `check_runs` waits on it, and again from
 * anywhere, as `checkReadingsIndex` is.
 */
export async function endedRunsIndex(driver: Driver): Promise<void> {
  const index = "idx_check_runs_ended_utc";
  const found = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
  ).rows[0] as { valid: boolean } | undefined;
  if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
  await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON check_runs ((ended_at AT TIME ZONE 'UTC'))`, []);
}

/**
 * What was told and not yet heard (AFK-9860), by the session it was told
 * to: the few rows `markHeard` marks each time that session's runner begins
 * a request, and `untellUnheard` puts back at a loss. Built `CONCURRENTLY`,
 * so no write to either table waits on them, and again from anywhere, as
 * `productVersionsIndex` is.
 */
export async function unheardIndexes(driver: Driver): Promise<void> {
  const indexes: [string, string][] = [
    ["idx_deferred_questions_unheard", "deferred_questions (told_to) WHERE told_to IS NOT NULL AND heard_at IS NULL"],
    ["idx_do_messages_unheard", "do_messages (told_to) WHERE told_to IS NOT NULL AND heard_at IS NULL"],
  ];
  for (const [index, on] of indexes) {
    const found = (
      await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
    ).rows[0] as { valid: boolean } | undefined;
    if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
    await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON ${on}`, []);
  }
}

/**
 * An artefact's page in Confluence by the artefact (AFK-14487), which every
 * publish reads before it writes. Built `CONCURRENTLY`, so no write to
 * `wiki_pages` waits on it, and again from anywhere, as `endedRunsIndex` is.
 * Not unique: one publish at a time writes an artefact's row, held by its
 * claim in `artefact_publishes`, and a unique key new on an existing table
 * is a contraction (`contractions.ts`).
 */
export async function artefactPagesIndex(driver: Driver): Promise<void> {
  const index = "idx_wiki_pages_document";
  const found = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
  ).rows[0] as { valid: boolean } | undefined;
  if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
  await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON wiki_pages (document_id) WHERE document_id IS NOT NULL`, []);
}

/**
 * The redraft todos afk's artefact check filed (AFK-14943), which each of
 * its ticks reads by its part: a partial index, so the read seeks the
 * check's few rows rather than walking every todo. Built `CONCURRENTLY`, so
 * no write to `todos` waits on it, and again from anywhere, as
 * `artefactPagesIndex` is.
 */
export async function artefactRedraftsIndex(driver: Driver): Promise<void> {
  const index = "idx_todos_artefact_check";
  const found = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
  ).rows[0] as { valid: boolean } | undefined;
  if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
  await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON todos (created_at, id) WHERE creator_part = 'artefact_check'`, []);
}

/** How far back `backfillSessionMoves` copies: past the 16 days the averages and a cell's use read. */
const MOVES_BACKFILL_DAYS = 17;

/**
 * The status moves `session_events` holds from the 17 days before
 * `session_moves` was made (AFK-5795), oldest day first, each day one
 * statement under the server's 30 s timeout: a day of the hub's status rows
 * lies on about 3,600 heap pages. The trigger writes every move since its
 * step committed, so the last day reaches past now, and a move both wrote is
 * kept once. Again from anywhere, and alongside a second opener, by the key.
 */
export async function backfillSessionMoves(driver: Driver, now = Date.now()): Promise<void> {
  const day = 86_400_000;
  for (let i = MOVES_BACKFILL_DAYS; i > 0; i--) {
    const from = new Date(now - i * day).toISOString();
    const to = new Date(i === 1 ? now + day : now - (i - 1) * day).toISOString();
    await driver.query(
      `INSERT INTO session_moves (session_id, seq, at, ended, status)
       SELECT session_id, seq, created_at, type = 'session_ended', CASE WHEN type = 'status' THEN payload #>> '{status}' END
         FROM session_events
        WHERE type IN ('status', 'session_ended') AND created_at >= $1::timestamptz AND created_at < $2::timestamptz
       ON CONFLICT DO NOTHING`,
      [from, to],
    );
  }
}

/** How far back `backfillNeedsYouRests` copies: past the 30 days the ops manager's tab reads. */
const NEEDS_YOU_BACKFILL_DAYS = 31;

/**
 * The needs_you rests `session_events` holds from the 31 days before
 * `needs_you_rests` was made (AFK-13014), oldest day first, each day one
 * statement under the server's 30 s timeout, seeking the day's rests on
 * `idx_events_type_at`: about a thousand a day on the hub. The trigger writes
 * every rest since its step committed, so the last day reaches past now, and
 * a rest both wrote is kept once. Again from anywhere, and alongside a second
 * opener, by the key.
 */
export async function backfillNeedsYouRests(driver: Driver, now = Date.now()): Promise<void> {
  const day = 86_400_000;
  for (let i = NEEDS_YOU_BACKFILL_DAYS; i > 0; i--) {
    const from = new Date(now - i * day).toISOString();
    const to = new Date(i === 1 ? now + day : now - (i - 1) * day).toISOString();
    await driver.query(
      `INSERT INTO needs_you_rests (session_id, seq, at)
       SELECT session_id, seq, created_at
         FROM session_events
        WHERE type = 'rest' AND payload ->> 'state' = 'needs_you'
          AND created_at >= $1::timestamptz AND created_at < $2::timestamptz
       ON CONFLICT DO NOTHING`,
      [from, to],
    );
  }
}

/** Every step, in the order a fresh store runs them: the legacy steps, then the files by version. */
export const PG_MIGRATIONS: PgMigration[] = [...LEGACY_MIGRATIONS, ...readMigrationFiles(undefined, STEP_CODE)];

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * An index on `session_events` built partition by partition, each
 * `CONCURRENTLY`, so a populated board keeps writing while it builds
 * (AFK-726).
 *
 * The index on the parent is made `ON ONLY` it, which builds nothing and
 * stands invalid; each partition's own index is built concurrently and
 * attached to it, and the parent turns valid once every partition has one.
 * A partition made afterwards — `afk_event_partitions()`'s next month, the
 * copy's months (`copy-from-sqlite.ts`) — is given its own by Postgres as it
 * is made, as for any index on a partitioned table.
 *
 * Again from anywhere: a partition already attached is passed over, and a
 * build a crash or a failure left invalid is dropped and made again, since
 * `IF NOT EXISTS` would take the broken one for done. A second opener racing
 * this one at worst fails its open on a name the first just took, and the
 * open after it finds the work done.
 *
 * Its statements run under the driver's own statement timeout, which on a
 * server's connections is 30 s (`STATEMENT_TIMEOUT_MS`): a session-level
 * `SET` cannot be pinned to the pooled connection the build lands on. Every
 * board so far meets this step empty or through a script, which opens with
 * no timeout; a populated board opened by a server whose largest month
 * takes longer to index would want the build run from a script first.
 */
async function partitionedIndex(driver: Driver, index: string, columns: string): Promise<void> {
  await driver.query(`CREATE INDEX IF NOT EXISTS ${quoted(index)} ON ONLY session_events ${columns}`, []);
  // Twice at most: a partition made while the first pass ran was given its
  // index as it was made, so a second pass finds nothing left to do.
  for (let pass = 0; pass < 2; pass++) {
    const partitions = (
      await driver.query(
        `SELECT c.relname AS name,
                EXISTS (
                  SELECT 1 FROM pg_inherits ii JOIN pg_index x ON x.indexrelid = ii.inhrelid
                   WHERE ii.inhparent = to_regclass($1) AND x.indrelid = c.oid
                ) AS attached
           FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = to_regclass('session_events')
          ORDER BY c.relname`,
        [quoted(index)],
      )
    ).rows as { name: string; attached: boolean }[];
    for (const { name, attached } of partitions) {
      if (attached) continue;
      const own = `${name}_${index.replace(/^idx_events_/, "")}`;
      const found = (
        await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(own)])
      ).rows[0] as { valid: boolean } | undefined;
      if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(own)}`, []);
      await driver.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(own)} ON ${quoted(name)} ${columns}`, []);
      await driver.query(`ALTER INDEX ${quoted(index)} ATTACH PARTITION ${quoted(own)}`, []);
    }
    const parent = (
      await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
    ).rows[0] as { valid: boolean } | undefined;
    if (parent?.valid) return;
  }
  throw new Error(`${index} on session_events is still invalid after building every partition's`);
}

/**
 * The mention search's indexes (AFK-784): a todo pane's references read
 * every todo's text and every document's for `ILIKE '%AFK-7%'`, which a GIN
 * index of trigrams serves. What each indexes, and why it is wrapped in
 * `afk_prose`, is `prose.ts`'s.
 *
 * `pg_trgm` goes in `public`, not the store's own schema: a tier's or the
 * suite's schema is dropped with CASCADE, which would take the extension
 * from every other store on the database. The operator class is named by the
 * schema it is actually in, since a store's `search_path` is its own schema
 * alone; the operators `ILIKE` uses are built in, so the planner finds the
 * index whatever the path. `afk_prose` is the store's own, made here since
 * the indexes need it before the step's transaction runs.
 *
 * Built `CONCURRENTLY`, so a populated board keeps writing while it builds,
 * and again from anywhere, as `partitionedIndex` is: a build left invalid is
 * dropped and made again.
 */
async function trigramIndexes(driver: Driver): Promise<void> {
  await driver.query("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public", []);
  await driver.query(AFK_PROSE, []);
  const { schema } = (
    await driver.query(
      "SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'",
      [],
    )
  ).rows[0] as { schema: string };
  const ops = `${quoted(schema)}.gin_trgm_ops`;
  for (const [index, table, expression] of [
    ["idx_todos_text_trgm", "todos", TODO_TEXT],
    ["idx_documents_content_trgm", "documents", DOC_TEXT],
  ]) {
    const found = (
      await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)", [quoted(index)])
    ).rows[0] as { valid: boolean } | undefined;
    if (found && !found.valid) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(index)}`, []);
    await driver.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoted(index)} ON ${table} USING gin ((${expression}) ${ops})`,
      [],
    );
  }
}

/** Any number will do, as long as nothing else on the database takes it. */
const LOCK = 0x61666b; // "afk"

export async function runPgMigrations(driver: Driver, migrations = PG_MIGRATIONS): Promise<void> {
  // The steps whose work outside a transaction this call has done. A step
  // with such work ends the transaction before it; the work runs; and the
  // next transaction records the step and carries on (AFK-726).
  const built = new Set<number>();
  for (;;) {
    const next = await migrateUntilOutside(driver, migrations, built);
    if (!next) return;
    await next.outside!(driver);
    built.add(next.version);
  }
}

/** Run the steps not yet run, up to the first whose outside work is still to do, and return it. */
async function migrateUntilOutside(
  driver: Driver,
  migrations: PgMigration[],
  built: Set<number>,
): Promise<PgMigration | null> {
  return driver.begin(async (tx) => {
    // A migration may rewrite a table of millions of rows, and a second
    // opener waits here for the first's: neither is the server's 30 s
    // statement (AFK-718).
    await tx.exec("SET LOCAL statement_timeout = 0; SET LOCAL idle_in_transaction_session_timeout = 0");
    await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK]);
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    bigint PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
    )`);
    // A file step's version is 14 digits (AFK-2025), past integer's range, so
    // a store made before then has its column widened, once, under the lock.
    // No contraction: the release before reads `Number(version)` and inserts
    // integers, which bigint takes. contractions.test.ts never sees it, since
    // it starts from a fresh store, which is made bigint above.
    const column = (
      await tx.query(
        `SELECT data_type FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'schema_migrations' AND column_name = 'version'`,
        [],
      )
    ).rows[0] as { data_type: string };
    if (column.data_type !== "bigint") await tx.exec("ALTER TABLE schema_migrations ALTER COLUMN version TYPE bigint");
    const done = new Map(
      (await tx.query("SELECT version, name FROM schema_migrations", [])).rows.map((r) => [Number(r.version), String(r.name)]),
    );
    // A compaction build of session_events' indexes (AFK-8755) holds a
    // partition for up to an hour, and a step that alters the table would
    // queue behind it holding the parent, the board's reads and writes behind
    // that: so it is cancelled before any step runs.
    if (migrations.some((m) => !done.has(m.version))) await cancelCompactions(tx);
    // Every step the store lacks runs, wherever it sits, since steps land out
    // of order; never only those past the highest recorded.
    for (const m of migrations) {
      if (done.has(m.version)) {
        // Two branches' files at one second would otherwise have the second
        // skipped for good on a store that ran the first. Legacy steps' names
        // were edited after they ran, so only a file's is held to its record.
        if (m.file && done.get(m.version) !== m.name) {
          throw new Error(
            `migration ${m.version} is recorded as "${done.get(m.version)}", but ${m.file} is another step: give one of them a new version`,
          );
        }
        continue;
      }
      if (m.outside && !built.has(m.version)) return m;
      if (m.sql) await tx.exec(m.sql);
      await m.seed?.(tx);
      await tx.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
    }
    await tx.query("SELECT afk_event_partitions()", []);
    // The one client that always exists.
    await tx.query(
      "INSERT INTO clients (id, name) VALUES ('personal', 'Personal') ON CONFLICT (id) DO NOTHING",
      [],
    );
    return null;
  });
}

/** A Ready todo as the retiring migration reads it. */
export interface ReadyTodoAtMigration {
  id: string;
  productId: string;
  epicId: string | null;
  creator: ListedTodo["creator"];
  creatorSessionId: string | null;
  createdAt: string;
}

/**
 * The Ready mark's retirement (AFK-1184, settled with AFK-1123): every row
 * holding a Ready todo is placed, in the order of its first Ready todo in
 * today's one rank, and a Ready todo in upkeep goes into upkeep's order in
 * that rank. Everything else is held. `ready` comes in rank order; the
 * result is one placement per row and one position per upkeep todo, each
 * numbered from 1 within its product. Its rows are the ones that order
 * kept, an exploration's and the unrecorded among them, which AFK-3591's
 * step deletes after it.
 *
 * Frozen with the step that seeds from it (AFK-5227): it was `order.ts`'s,
 * and a later change to how Plan keys its rows must not rewrite a step that
 * already ran, so the keys are spelled as they were then.
 */
export function placementsFromReady(
  ready: readonly ReadyTodoAtMigration[],
  world: { explorations: ReadonlyMap<string, unknown> },
): { rows: { productId: string; key: string; position: number }[]; upkeep: { todoId: string; position: number }[] } {
  const UPKEEP = "upkeep";
  // The row a todo was in under ADR 0084 as first written.
  const rowAtMigration = (t: ReadyTodoAtMigration): string => {
    if (t.epicId) return `epic:${t.epicId}`;
    if (t.creator === null) return "unrecorded";
    if (t.creator === "human") return `todo:${t.id}`;
    if (t.creatorSessionId === null) return "unrecorded";
    if (world.explorations.has(t.creatorSessionId)) return `exploration:${t.creatorSessionId}`;
    return UPKEEP;
  };
  const rows: { productId: string; key: string; position: number }[] = [];
  const upkeep: { todoId: string; position: number }[] = [];
  const seen = new Set<string>();
  const next = new Map<string, number>();
  const nextUpkeep = new Map<string, number>();
  for (const t of ready) {
    const key = rowAtMigration(t);
    if (key === UPKEEP) {
      const n = (nextUpkeep.get(t.productId) ?? 0) + 1;
      nextUpkeep.set(t.productId, n);
      upkeep.push({ todoId: t.id, position: n });
      continue;
    }
    if (seen.has(`${t.productId} ${key}`)) continue;
    seen.add(`${t.productId} ${key}`);
    const n = (next.get(t.productId) ?? 0) + 1;
    next.set(t.productId, n);
    rows.push({ productId: t.productId, key, position: n });
  }
  return { rows, upkeep };
}
