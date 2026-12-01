import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PgMigration } from "./migration-types";

/**
 * The store's migrations as files (AFK-2025).
 *
 * Every step once appended to one array, and every Do picked the next number
 * itself, so two branches each adding a step met at the array's tail: the
 * commonest conflict on afk. A step is now a file of its own,
 * `<YYYYMMDDHHMMSS>_<slug>.sql`, named by the UTC second its author made it,
 * which no parallel branch's file conflicts with. Its version is that
 * 14-digit number, so it sorts after every legacy step (1 to
 * `LAST_LEGACY_VERSION`) and reads like one wherever a version is compared.
 *
 * Read from `process.cwd()`, as the plugin is: the standalone build carries
 * the directory by an `outputFileTracingIncludes` glob (`next.config.ts`),
 * and the hub's image copies the standalone build. The reads say
 * `turbopackIgnore`, since tracing them would carry the whole project.
 */
export const MIGRATIONS_DIR = path.join(/*turbopackIgnore: true*/ process.cwd(), "src", "lib", "store", "pg-migrations");

/** A file step's `seed` or `outside` work, which SQL can't carry, registered by version in `STEP_CODE`. */
export type StepCode = Pick<PgMigration, "seed" | "outside">;

const FILE = /^(\d{14})_([a-z0-9][a-z0-9-]*)\.sql$/;
const CONTRACTS = /^--\s*contracts:(.*)$/;
const CONTRACTS_MARK = /^\s*(\d+)\s+(\S.*)$/;

/** True where `stamp`, YYYYMMDDHHMMSS, is a real UTC second. */
function realSecond(stamp: string): boolean {
  const [y, mo, d, h, mi, s] = [0, 4, 6, 8, 10, 12].map((at, i) => Number(stamp.slice(at, i === 0 ? 4 : at + 2)));
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === s
  );
}

/**
 * A file's AFK-2024 mark: a line `-- contracts: <oldest> <why>`. A line that
 * starts so but doesn't read throws, so the suite fails on it rather than
 * the step passing unmarked.
 */
function contractsMark(file: string, sql: string): PgMigration["contracts"] {
  let mark: PgMigration["contracts"];
  for (const line of sql.split("\n")) {
    const header = CONTRACTS.exec(line.trim());
    if (!header) continue;
    const parsed = CONTRACTS_MARK.exec(header[1]);
    if (!parsed) throw new Error(`${file}: a contracts line reads "-- contracts: <oldest step's version> <why>", not "${line.trim()}"`);
    if (mark) throw new Error(`${file}: has more than one contracts line`);
    mark = { oldest: Number(parsed[1]), why: parsed[2].trim() };
  }
  return mark;
}

/**
 * Every `.sql` file in `dir`, in version order, as steps. A missing
 * directory throws rather than reading as no steps, since a build that
 * dropped it would otherwise serve a store short of them; the directory's
 * README keeps it in git.
 */
export function readMigrationFiles(dir = MIGRATIONS_DIR, code: Record<number, StepCode> = {}): PgMigration[] {
  if (!existsSync(/*turbopackIgnore: true*/ dir)) {
    throw new Error(`the store's migration files are missing: no ${dir} (is process.cwd() the release's root?)`);
  }
  const steps: PgMigration[] = [];
  for (const file of readdirSync(/*turbopackIgnore: true*/ dir).sort()) {
    if (!file.endsWith(".sql")) continue;
    const named = FILE.exec(file);
    if (!named || !realSecond(named[1])) {
      throw new Error(`${file}: a migration file is named <YYYYMMDDHHMMSS>_<slug>.sql, a UTC second and a lower-case slug`);
    }
    const version = Number(named[1]);
    const sql = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, file), "utf8");
    steps.push({ version, name: file.slice(0, -".sql".length), sql, file, contracts: contractsMark(file, sql), ...code[version] });
  }
  return steps;
}
