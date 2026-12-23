-- What query_history's two roles may read (AFK-652, under AFK-856's Ops
-- policy amendment): grants and row-level security on one board's schema.
--
-- Rendered by src/lib/history/grants.ts, which fills the four names below,
-- and applied:
--   - to a tier (database afk_tier, schema tier_<port>, owner afk_tier) by
--     scripts/seed-tier.mts at every seed, as afk_tier, which owns it;
--   - to either by afk's server itself at every boot, as the schema's owner,
--     once its migrations have run and where the two roles exist
--     (grantHistory, AFK-811): a release's new table is granted on its first
--     boot.
-- The replica gets it with every other catalog change.
--
-- Applied again unchanged, it takes no lock a reader waits on (AFK-12760):
-- the grants are made again every time, which locks nothing a reader
-- conflicts with, but ENABLE ROW LEVEL SECURITY runs only on a table that
-- lacks it, and a policy is dropped and made again only where its comment
-- differs from the md5 of its CREATE statement and of the policy as the
-- catalog holds it now (its command, roles, USING and WITH CHECK). So a
-- changed file, a missing policy and a policy loosened in place with ALTER
-- POLICY are each made again. Those three take an AccessExclusiveLock on
-- their table, so the boot that carries a changed policy still takes one
-- there, waiting only briefly for it (grantHistory).
--
-- The platform role (afk_history) is a session on product afk's: the whole
-- board, but for the push key, push subscriptions and runner token hashes.
-- The scoped role (afk_history_client) is an exploration's or a role's on
-- any other product: the rows of the tables in `scoped` under the products
-- its session reaches (AFK-993: its own, its client's others unless the
-- client keeps them apart, and those a grant opens), its own client's, and
-- the documents a grant opens, held there by policies on the settings
-- afk.client_id, afk.products and afk.documents, which afk's server sets per
-- call with SET LOCAL (the role cannot call set_config: history-roles.sql
-- revokes it). It never sees product afk's sessions, whose transcripts quote
-- every client's rows: afk's server names that product in
-- afk.platform_product.
--
-- Every table is named here, readable or withheld. A table this file does
-- not name stops it before it changes anything, and
-- src/lib/history/grants.test.ts runs it against the migrated schema, so a
-- migration that adds a table cannot land until this file names it. A table
-- that holds a credential goes in `withheld`.
--
-- Nothing here binds afk's server: it owns every table, and an owner passes
-- row-level security. The block stops before changing anything if a table
-- is not the owner's, since a table with RLS the server does not own would
-- go empty for it.
DO $history$
DECLARE
  target   text := '{{schema}}';
  owner    text := '{{owner}}';
  platform text := '{{platform}}';
  scoped_role text := '{{scoped}}';
  -- The platform role reads these whole.
  readable text[] := ARRAY[
    'a11y_checks',
    'account_budget_pushes',
    'account_pool_members',
    'account_shares',
    'accounts',
    'alert_group_states',
    'alert_sources',
    'architect_state',
    'artefact_diagrams',
    'artefact_page_reads',
    'artefact_publishes',
    'artefact_reviews',
    'assets',
    'audit_decisions',
    'board_flags',
    'board_moved',
    'browser_errors',
    'browser_flags',
    'by_eye_checks',
    'by_eye_sweeps',
    'call_tells',
    'cell_agent_pods',
    'cell_releases',
    'cell_shares',
    'cell_wildcard_domains',
    'cells',
    'check_run_tails',
    'check_runs',
    'click_op_platform_tells',
    'click_op_platforms',
    'click_op_presses',
    'click_op_runs',
    'code_health_readings',
    'commit_review_wakes',
    'delivery_lead_state',
    'incident_checks',
    'stale_asks',
    'upkeep_orders',
    'upkeep_scores',
    'commit_verdicts',
    'connections',
    'connection_uses',
    'wiki_pages',
    'issue_replies',
    'consultation_asks',
    'consultations',
    'credentials',
    'declared_tools',
    'deferred_questions',
    'deliveries',
    'delivery_chains',
    'delivery_proposals',
    'delivery_overrides',
    'delivery_targets',
    'delivery_verdicts',
    'demo_deck_feedback',
    'demo_deck_passes',
    'demo_decks',
    'demo_slides',
    'design_files',
    'design_pdfs',
    'design_stills',
    'design_version_files',
    'design_versions',
    'designs',
    'do_claims',
    'document_edits',
    'client_egress_entries',
    'egress_entries',
    'egress_suggestions',
    'environments',
    'expiries',
    'exploration_latest',
    'exploration_prompts',
    'exploration_standings',
    'gateway_request_days',
    'gateway_requests',
    'github_installations',
    'guardrail_holds',
    'held_settings',
    'history_queries',
    'images',
    'inbox_assignments',
    'inbox_pushes',
    'inbox_reads',
    'inbox_stays',
    'installs',
    'journey_acceptances',
    'journey_let_throughs',
    'journey_recordings',
    'journey_redirects',
    'journey_replays',
    'journey_runs',
    'journeys',
    'kept_event_days',
    'kill_switch_acts',
    'landing_flags',
    'landings',
    'foreign_commits',
    'limit_last_reads',
    'limit_readings',
    'mac_device_clients',
    'mac_jobs',
    'macs',
    'memory_files',
    'memory_imports',
    'model_meter',
    'model_meter_hours',
    'ops_reference_reads',
    'ops_stg_seen',
    'ops_wakes',
    'people',
    'person_groups',
    'person_identities',
    'plan_verifications',
    'policy_amendments',
    'proof_session_presses',
    'proposals',
    'proposal_versions',
    'proposal_messages',
    'place_nexts',
    'product_repos',
    'provider_group_mappings',
    'reach_grants',
    'afk_reads',
    'aws_reads',
    'product_roles',
    'product_runs',
    'product_relationships',
    'production_action_runs',
    'push_log',
    'readiness_deferrals',
    'record_releases',
    'ref_counters',
    'rehearsals',
    'release_builds',
    'research_runs',
    'resource_samples',
    'roadmap_rows',
    'route_flags',
    'peer_messages',
    'route_holds',
    'route_readings',
    'route_prefetches',
    'route_automated',
    'route_refetches',
    'door_readings',
    'door_causes',
    'stall_readings',
    'stall_spells',
    'long_stalls',
    'held_wakes',
    'role_holds',
    'server_readings',
    'spawn_readings',
    'place_readings',
    'place_probes',
    'soak_events',
    'resoaks',
    'sweep_holds',
    'sweep_starts',
    'resource_use',
    'role_grants',
    -- Guest (AFK-14304): a holder named before their first sign-in, by name
    -- and email until used or lapsed, and a Guest's link to a team, as the
    -- *People* row keeps them (AFK-14317).
    'pending_guests',
    'guest_team_links',
    'role_standings',
    'runner_calls',
    'schema_migrations',
    'server_leases',
    'session_attachments',
    'held_messages',
    'session_moves',
    'needs_you_rests',
    'setting_writes',
    'spend',
    'spend_ceilings',
    'spend_shares',
    'still_answers',
    'stills',
    -- A client's teams (AFK-14294): names and roles of people outside afk,
    -- which the Security standard's *A client's teams* row keeps at client
    -- level; the platform role alone reads them, as it reads the board.
    'teams',
    'team_notes',
    'team_people',
    -- Teams a session proposed (AFK-14771): the same fields as a team row,
    -- waiting on a person's press.
    'team_proposals',
    -- The team's Inbox item and its conversations (AFK-14296): raises,
    -- answers in an outside team's words, and the lines the daily check put.
    'request_events',
    'team_conversations',
    'conversation_teams',
    'team_stalls',
    'tool_calls',
    'tool_writes',
    'transcript_picks',
    'transcript_review_state',
    'ui_usage',
    -- How long a session's page kept people waiting (AFK-14906): no person,
    -- session or words, read by the tech lead and the hub's live check.
    'page_waits',
    'vulnerability_findings',
    'range_reviews',
    'test_file_times',
    'verifications',
    'verify_asks',
    'vulnerability_scans',
    'work_reviews'
  ];
  -- Both roles read these: the platform role whole, the scoped role its own
  -- client's rows. sessions is read column by column, without
  -- runner_token_hash.
  scoped text[] := ARRAY[
    'clients',
    'products',
    'epics',
    'todos',
    'todo_needs',
    'todo_history',
    'ask_outputs',
    'ask_sent_back_outputs',
    'sessions',
    'session_events',
    'documents',
    'document_versions',
    'do_messages'
  ];
  -- The platform role reads settings but for the push key (push.vapid*).
  filtered text[] := ARRAY[
    'settings'
  ];
  -- Neither role reads these. A design share's token opens the design to
  -- anyone holding it (AFK-845), and an artefact share's opens a version
  -- of an artefact (AFK-14486). The SIEM export's queue holds copies of
  -- every client's records on their way out (AFK-1061). A link code's hash
  -- binds a hub sign-in to a person until it is spent (AFK-1937). A GitHub
  -- binding's state is what GitHub's callback is let in by (AFK-2650), and a
  -- Vercel state is what Vercel's callback is (AFK-6275), whose
  -- installations name each client's Vercel team and projects.
  withheld text[] := ARRAY[
    'push_subscriptions',
    'design_shares',
    'artefact_shares',
    'siem_outbox',
    'person_link_codes',
    'github_bindings',
    'vercel_states',
    'vercel_installations'
  ];
  named text[];
  t text;
  cols text;
  -- Each policy the block wants, as {table, policy, its CREATE statement}.
  policies text[] := '{}';
  p text[];
  -- A policy as the catalog holds it, with its comment, by table and name.
  held_sql text := 'SELECT obj_description(pol.oid, ''pg_policy''), concat_ws(''|'', pol.polcmd, pol.polpermissive,'
    ' (SELECT string_agg(r, '','' ORDER BY r) FROM (SELECT CASE o WHEN 0 THEN ''public'' ELSE pg_get_userbyid(o) END AS r'
    ' FROM unnest(pol.polroles) o) x),'
    ' coalesce(pg_get_expr(pol.polqual, pol.polrelid), ''''), coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), ''''))'
    ' FROM pg_policy pol WHERE pol.polrelid = $1 AND pol.polname = $2';
  said text;
  held text;
  client text := 'current_setting(''afk.client_id'', true)';
  reached text := 'string_to_array(current_setting(''afk.products'', true), '','')';
  granted_docs text := 'string_to_array(current_setting(''afk.documents'', true), '','')';
  afk_product text := 'current_setting(''afk.platform_product'', true)';
BEGIN
  named := readable || scoped || filtered || withheld;

  -- Every table, named. Partitions are read through their parent, and
  -- neither role is granted one.
  FOR t IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
     ORDER BY 1
  LOOP
    IF NOT t = ANY (named) THEN
      RAISE EXCEPTION 'history-grants: table %.% is not named: add it to readable, scoped, filtered or withheld', target, t;
    END IF;
  END LOOP;
  -- A named table this schema doesn't have yet is skipped: the board's
  -- server may be a release behind this file. (grants.test.ts holds every
  -- name to a table of the migrated schema.)
  readable := ARRAY(SELECT x FROM unnest(readable) x WHERE to_regclass(format('%I.%I', target, x)) IS NOT NULL);
  scoped := ARRAY(SELECT x FROM unnest(scoped) x WHERE to_regclass(format('%I.%I', target, x)) IS NOT NULL);
  named := readable || scoped || filtered || withheld;
  FOREACH t IN ARRAY named LOOP
    IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = format('%I.%I', target, t)::regclass) <> owner THEN
      RAISE EXCEPTION 'history-grants: %.% is not owned by %, so row-level security would hide it from afk''s server', target, t, owner;
    END IF;
  END LOOP;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I, %I', target, platform, scoped_role);
  -- Start from nothing, so a table moved to withheld loses its grant.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I, %I', target, platform, scoped_role);

  FOREACH t IN ARRAY readable LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO %I', target, t, platform);
  END LOOP;

  FOREACH t IN ARRAY scoped LOOP
    IF t = 'sessions' THEN
      SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
        FROM information_schema.columns
       WHERE table_schema = target AND table_name = 'sessions' AND column_name <> 'runner_token_hash';
      EXECUTE format('GRANT SELECT (%s) ON %I.sessions TO %I, %I', cols, target, platform, scoped_role);
    ELSIF t = 'document_versions' THEN
      -- A version's text (a delta or a snapshot) is read by other products'
      -- sessions only through read_doc and doc_history, which redact the
      -- text each version rebuilds to (AFK-1969). A delta row on its own can
      -- carry part of a secret no rule matches, so the scoped role reads
      -- every column but the text. The platform role reads it whole.
      SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
        FROM information_schema.columns
       WHERE table_schema = target AND table_name = 'document_versions' AND column_name NOT IN ('content', 'delta');
      EXECUTE format('GRANT SELECT ON %I.document_versions TO %I', target, platform);
      EXECUTE format('GRANT SELECT (%s) ON %I.document_versions TO %I', cols, target, scoped_role);
    ELSE
      EXECUTE format('GRANT SELECT ON %I.%I TO %I, %I', target, t, platform, scoped_role);
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('%I.%I', target, t)::regclass) THEN
      EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', target, t);
    END IF;
    policies := policies || ARRAY[ARRAY[t, 'history_platform',
      format('CREATE POLICY history_platform ON %I.%I FOR SELECT TO %I USING (true)', target, t, platform)]];
  END LOOP;

  -- The scoped role's rows: those of the products its session reaches, and
  -- its client's own. Each policy reads the tables above it, whose own
  -- policies have already narrowed them.
  policies := policies || ARRAY[ARRAY['products', 'history_client', format(
    'CREATE POLICY history_client ON %I.products FOR SELECT TO %I USING (id = ANY (%s))',
    target, scoped_role, reached)]];
  policies := policies || ARRAY[ARRAY['clients', 'history_client', format(
    'CREATE POLICY history_client ON %I.clients FOR SELECT TO %I USING (id = %s OR id IN (SELECT client_id FROM %I.products))',
    target, scoped_role, client, target)]];
  policies := policies || ARRAY[ARRAY['epics', 'history_client', format(
    'CREATE POLICY history_client ON %I.epics FOR SELECT TO %I USING (product_id IN (SELECT id FROM %I.products))',
    target, scoped_role, target)]];
  policies := policies || ARRAY[ARRAY['todos', 'history_client', format(
    'CREATE POLICY history_client ON %I.todos FOR SELECT TO %I USING (product_id IN (SELECT id FROM %I.products))',
    target, scoped_role, target)]];
  policies := policies || ARRAY[ARRAY['todo_needs', 'history_client', format(
    'CREATE POLICY history_client ON %I.todo_needs FOR SELECT TO %I USING (todo_id IN (SELECT id FROM %I.todos))',
    target, scoped_role, target)]];
  -- A todo's history (AFK-3142) is read as its todo is.
  policies := policies || ARRAY[ARRAY['todo_history', 'history_client', format(
    'CREATE POLICY history_client ON %I.todo_history FOR SELECT TO %I USING (todo_id IN (SELECT id FROM %I.todos))',
    target, scoped_role, target)]];
  -- What a command printed on an ask's step (AFK-10868), already redacted, is read as its todo is.
  policies := policies || ARRAY[ARRAY['ask_outputs', 'history_client', format(
    'CREATE POLICY history_client ON %I.ask_outputs FOR SELECT TO %I USING (todo_id IN (SELECT id FROM %I.todos))',
    target, scoped_role, target)]];
  -- What a command printed, sent back with Can't do this… (AFK-10869), already redacted, is read as its todo is.
  policies := policies || ARRAY[ARRAY['ask_sent_back_outputs', 'history_client', format(
    'CREATE POLICY history_client ON %I.ask_sent_back_outputs FOR SELECT TO %I USING (todo_id IN (SELECT id FROM %I.todos))',
    target, scoped_role, target)]];
  -- A session is its client's by its altitude, and never product afk's.
  policies := policies || ARRAY[ARRAY['sessions', 'history_client', format(
    'CREATE POLICY history_client ON %I.sessions FOR SELECT TO %I USING ('
    '(altitude = ''client'' AND attach_id = %s)'
    ' OR (altitude = ''product'' AND attach_id IN (SELECT id FROM %I.products) AND attach_id IS DISTINCT FROM %s)'
    ' OR (altitude = ''todo'' AND attach_id IN (SELECT id FROM %I.todos WHERE product_id IS DISTINCT FROM %s)))',
    target, scoped_role, client, target, afk_product, target, afk_product)]];
  policies := policies || ARRAY[ARRAY['session_events', 'history_client', format(
    'CREATE POLICY history_client ON %I.session_events FOR SELECT TO %I USING (session_id IN (SELECT id FROM %I.sessions))',
    target, scoped_role, target)]];
  -- A message saved for a parked Do (AFK-1649) carries whatever its sender
  -- wrote, as session_events do: the scoped role reads those of the Dos its
  -- sessions may see. Words owed to a product's role (AFK-2070) have no
  -- todo, so the scoped role never reads them.
  policies := policies || ARRAY[ARRAY['do_messages', 'history_client', format(
    'CREATE POLICY history_client ON %I.do_messages FOR SELECT TO %I USING (todo_id IN (SELECT attach_id FROM %I.sessions WHERE altitude = ''todo''))',
    target, scoped_role, target)]];
  policies := policies || ARRAY[ARRAY['documents', 'history_client', format(
    'CREATE POLICY history_client ON %I.documents FOR SELECT TO %I USING ('
    'client_id = %s'
    ' OR id = ANY (%s)'
    ' OR product_id IN (SELECT id FROM %I.products)'
    ' OR todo_id IN (SELECT id FROM %I.todos)'
    ' OR session_id IN (SELECT id FROM %I.sessions))',
    target, scoped_role, client, granted_docs, target, target, target)]];
  -- A document's versions (AFK-1969) are read as the document is, but by
  -- the owner each version was written under rather than the document's
  -- owner now: text written before a document moved away from a product
  -- stays that product's, and a deleted document's versions keep its last.
  -- A document grant opens only the versions written under the owner the
  -- document has now, since its owner gave the grant, not the one before.
  -- The subquery names the version's columns in full: a bare product_id there
  -- reads the documents row's own, and the check passes every row.
  policies := policies || ARRAY[ARRAY['document_versions', 'history_client', format(
    'CREATE POLICY history_client ON %I.document_versions FOR SELECT TO %I USING ('
    'client_id = %s'
    ' OR product_id IN (SELECT id FROM %I.products)'
    ' OR todo_id IN (SELECT id FROM %I.todos)'
    ' OR session_id IN (SELECT id FROM %I.sessions)'
    ' OR (document_id = ANY (%s) AND EXISTS (SELECT 1 FROM %I.documents d WHERE d.id = document_versions.document_id'
    ' AND d.product_id IS NOT DISTINCT FROM document_versions.product_id AND d.client_id IS NOT DISTINCT FROM document_versions.client_id'
    ' AND d.todo_id IS NOT DISTINCT FROM document_versions.todo_id AND d.session_id IS NOT DISTINCT FROM document_versions.session_id)))',
    target, scoped_role, client, target, target, target, granted_docs, target)]];

  -- settings: everything but the push key, for the platform role alone.
  EXECUTE format('GRANT SELECT ON %I.settings TO %I', target, platform);
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('%I.settings', target)::regclass) THEN
    EXECUTE format('ALTER TABLE %I.settings ENABLE ROW LEVEL SECURITY', target);
  END IF;
  policies := policies || ARRAY[ARRAY['settings', 'history_platform',
    format('CREATE POLICY history_platform ON %I.settings FOR SELECT TO %I USING (key NOT LIKE ''push.vapid%%'')', target, platform)]];

  -- A policy is replaced only where it differs from the one wanted: its
  -- comment, the md5 of the CREATE statement that made it and of the policy
  -- the catalog read back after, says which. A policy changed in place keeps
  -- its comment but no longer reads back the same, so it is made again too.
  -- ENABLE ROW LEVEL SECURITY, DROP POLICY and CREATE POLICY each take an
  -- AccessExclusiveLock on their table, which queues every reader of it, while
  -- GRANT, REVOKE and COMMENT take none a reader waits on (AFK-12760). So a
  -- boot whose file and schema are as the last one left them takes no lock
  -- that queues a reader.
  FOREACH p SLICE 1 IN ARRAY policies LOOP
    CONTINUE WHEN to_regclass(format('%I.%I', target, p[1])) IS NULL;
    EXECUTE held_sql INTO said, held USING format('%I.%I', target, p[1])::regclass, p[2];
    CONTINUE WHEN said = md5(p[3] || '|' || held);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', p[2], target, p[1]);
    EXECUTE p[3];
    EXECUTE held_sql INTO said, held USING format('%I.%I', target, p[1])::regclass, p[2];
    EXECUTE format('COMMENT ON POLICY %I ON %I.%I IS %L', p[2], target, p[1], md5(p[3] || '|' || held));
  END LOOP;
END
$history$;
