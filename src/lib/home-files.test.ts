import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkHomeFiles, countsLine, HOME_FILE_KINDS, missingLines, MISSING_IDS_NAMED, namedFiles, type HomeFilesReport } from "./home-files";
import { AFK_HOME } from "./repo-path";
import { openPgDb, type PgDb } from "./store/connection";
import { pgliteDriver } from "./store/driver";
import { makeHomeFiles } from "./store/home-files";
import { makeRetention } from "./store/retention";
import { runPgMigrations } from "./store/migrations";
import { scanGuard } from "./store/scan-guard";

function open(): PgDb {
  return openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
}

const made: string[] = [];
function put(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  made.push(file);
}
afterEach(() => {
  for (const f of made.splice(0)) rmSync(f, { force: true });
});

/** A board with one of each kind a row names, each file written where its row says. */
async function board() {
  const db = open();
  const u = randomUUID();
  const ids = { journey: `j-${u}`, recording: `r-${u}`, deck: `d-${u}`, slide: `sl-${u}`, still: `st-${u}`, session: randomUUID(), cli: randomUUID(), repo: `repo-${u}`, credential: `c-${u}`, outside: `c2-${u}` };
  const slug = `p-${u}`;
  await db.exec(`
    INSERT INTO products (id, name, slug) VALUES ('p', 'P', '${slug}');
    INSERT INTO product_repos (id, product_id, name) VALUES ('${ids.repo}', 'p', 'app');
    INSERT INTO product_repos (id, product_id, name, archived_at) VALUES ('archived-${u}', 'p', 'old', now());
    INSERT INTO journeys (id, ref, product_id, title, why) VALUES ('${ids.journey}', 'J-1', 'p', 'A journey', 'why');
    INSERT INTO journey_recordings (id, journey_id, repo_name, state, file, cast_file, har_file)
      VALUES ('${ids.recording}', '${ids.journey}', 'app', 'recorded', 'clip.mp4', 'run.cast', 'run.har');
    INSERT INTO journey_recordings (id, journey_id, repo_name, state) VALUES ('pruned-${u}', '${ids.journey}', 'app', 'recorded');
    INSERT INTO demo_decks (id, product_id) VALUES ('${ids.deck}', 'p');
    INSERT INTO demo_slides (id, deck_id, position, kind, title, line, clip_file) VALUES ('${ids.slide}', '${ids.deck}', 0, 'journey', 't', 'l', '${ids.slide}.mp4');
    INSERT INTO demo_slides (id, deck_id, position, kind, title, line, clip_file, clip_deleted_at) VALUES ('gone-${u}', '${ids.deck}', 1, 'journey', 't', 'l', 'gone.mp4', now());
    INSERT INTO stills (id, product_id, todo_id, todo_ref, repo_name, state, file) VALUES ('${ids.still}', 'p', 't', 'P-1', 'app', 'taken', '${ids.still}.png');
    INSERT INTO sessions (id, altitude, attach_id, title, status, cli_session_id) VALUES ('${ids.session}', 'product', 'p', 's', 'ended', '${ids.cli}');
    INSERT INTO credentials (id, product_id, env_var, jobs, file_path) VALUES
      ('${ids.credential}', 'p', 'KEY', 'do', '${path.join(AFK_HOME, "credentials", slug, "KEY")}'),
      ('${ids.outside}', 'p', 'BAO', 'do', 'openbao:working/p/KEY#1');
  `);
  const rows = await makeHomeFiles(db, makeRetention(db)).homeFileRows();
  for (const f of namedFiles(rows)) put(f.path);
  return { rows, ids };
}

const missing = (r: HomeFilesReport) => Object.fromEntries(HOME_FILE_KINDS.filter((k) => r[k].missing.length).map((k) => [k, r[k].missing]));

/* AFK-4950: the files afk-pg's rows name under AFK_HOME, looked for by kind. */
describe("the files the rows name under the home", () => {
  it("lists each kind a row names, leaving out deleted clips, archived repos and what isn't on the home volume", async () => {
    const { rows, ids } = await board();
    const kinds = namedFiles(rows).map((f) => `${f.kind} ${f.id}`).sort();
    expect(kinds).toEqual(
      [
        `journey clips ${ids.recording}`,
        `journey casts ${ids.recording}`,
        `journey HARs ${ids.recording}`,
        `demo clips ${ids.slide}`,
        `stills ${ids.still}`,
        `transcripts ${ids.session}`,
        `git remote ${ids.repo}`,
        `checkouts ${ids.repo}`,
        `credential files ${ids.credential}`,
      ].sort(),
    );
  });

  it("reports none missing from a whole home", async () => {
    const { rows } = await board();
    const report = await checkHomeFiles(rows);
    expect(missing(report)).toEqual({});
    expect(report["demo clips"].present).toBe(1);
    expect(countsLine(report)).toContain("journey clips 1 present, 0 missing");
    expect(missingLines(report)).toEqual([]);
  });

  it("reports exactly the journey clip, demo clip and still removed", async () => {
    const { rows, ids } = await board();
    const files = namedFiles(rows);
    const gone = new Set(files.filter((f) => ["journey clips", "demo clips", "stills"].includes(f.kind)).map((f) => f.path));
    for (const p of gone) rmSync(p);
    const report = await checkHomeFiles(rows);
    expect(missing(report)).toEqual({ "journey clips": [ids.recording], "demo clips": [ids.slide], stills: [ids.still] });
    expect(report["journey casts"]).toEqual({ present: 1, missing: [] });
    expect(missingLines(report)).toEqual([
      `1 journey clips missing from the home, by row id: ${ids.recording}`,
      `1 demo clips missing from the home, by row id: ${ids.slide}`,
      `1 stills missing from the home, by row id: ${ids.still}`,
    ]);
  });

  it("counts an idle session's transcript neither present nor missing, since its live runner puts it on the hub only at its end (AFK-10889)", async () => {
    const { rows: before, ids } = await board();
    const db = open();
    const idle = randomUUID();
    await db.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p-${idle}');
      INSERT INTO sessions (id, altitude, attach_id, title, status, cli_session_id) VALUES
        ('${ids.session}', 'product', 'p', 's', 'ended', '${ids.cli}'),
        ('${idle}', 'product', 'p', 'i', 'idle', '${randomUUID()}');
    `);
    const rows = await makeHomeFiles(db, makeRetention(db)).homeFileRows();
    expect(rows.transcripts).toEqual(before.transcripts);
    expect(rows.transcripts.map((t) => t.id)).not.toContain(idle);
    const report = await checkHomeFiles(rows);
    expect(report.transcripts).toEqual({ present: 1, missing: [] });
  });

  it("names at most MISSING_IDS_NAMED rows in a warning, and says how many more", () => {
    const report = Object.fromEntries(HOME_FILE_KINDS.map((k) => [k, { present: 0, missing: [] as string[] }])) as HomeFilesReport;
    report.transcripts.missing = Array.from({ length: MISSING_IDS_NAMED + 3 }, (_, i) => `s${i}`);
    const [line] = missingLines(report);
    expect(line).toMatch(/^53 transcripts missing from the home, by row id: s0, s1, /);
    expect(line).toContain(`s${MISSING_IDS_NAMED - 1} and 3 more`);
    expect(line).not.toContain(`s${MISSING_IDS_NAMED},`);
  });
});
