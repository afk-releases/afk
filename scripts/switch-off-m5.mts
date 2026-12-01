/**
 * The switch's stop on the M5 (AFK-3354, `src/lib/moved-mark.ts`): the last
 * step on the M5 before its data leaves it. Laurence runs it from his command
 * card, on the M5, from afk's checkout:
 *
 *   HARNESS_DB=postgres://afk@127.0.0.1:5442/afk AFK_PG_PASSWORD_FILE=~/.afk/secrets/afk-pg.password \
 *     npx tsx scripts/switch-off-m5.mts --hub <the hub's AFK_URL> --as "<your name>"
 *
 * It refuses, naming what stands, while any session is live, mid-turn or idle
 * on a background task, or no unredeemed link code has a day left to run.
 * Then it disables afk's launchd agent and boots it out, checks the sessions
 * again, writes the moved mark naming the hub as the store's last write,
 * waits until afk-pg's archiver has the segment holding it, and prints
 * `FINAL LSN <lsn>`, which the hub's promote waits for (AFK-3355). From then
 * on no server serves this store but that hub's. Run again, it finishes a
 * stop that timed out at the archive.
 *
 * Never against a store that isn't the one being switched: on any other
 * store, the mark stops that board too. `--launchd-label` names another
 * agent, for a rehearsal's own.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { parseArgs, promisify } from "node:util";

const HELP = `usage: switch-off-m5 --hub URL --as NAME [--launchd-label LABEL] [--archive-wait MINUTES]

--hub           the hub's AFK_URL, which the moved mark names
--as            who is running the switch, written into the mark
--archive-wait  how long to wait for the archiver to take the mark's segment (default 10)`;

const { values } = parseArgs({
  options: {
    hub: { type: "string" },
    as: { type: "string" },
    "launchd-label": { type: "string" },
    "archive-wait": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help || !values.hub || !values.as?.trim()) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}
// A store in memory of its own would mark nothing anyone reads.
if (!/^(postgres(ql)?:\/\/|pglite:.)/.test(process.env.HARNESS_DB ?? "")) {
  console.error("switch-off-m5: HARNESS_DB must name the board's store, a postgres:// URL");
  process.exit(2);
}
const waitMinutes = Number(values["archive-wait"] ?? "10");
if (!(waitMinutes > 0)) {
  console.error("switch-off-m5: --archive-wait is a number of minutes");
  process.exit(2);
}
// What the store's modules log goes to stderr, so stdout is the switch's own lines.
console.log = console.info = console.warn = console.error;

const run = promisify(execFile);
const label = values["launchd-label"] ?? "com.laurence79.afk";
const domain = `gui/${process.getuid?.()}`;
const plist = `${homedir()}/Library/LaunchAgents/${label}.plist`;
const launchctl = async (...args: string[]) => {
  try {
    await run("launchctl", args);
  } catch (e) {
    // Booting out an agent that isn't loaded is the state asked for.
    if (args[0] === "bootout" && /No such process|Could not find|not find service|3: /.test(`${(e as { stderr?: string }).stderr ?? ""}`)) return;
    throw e;
  }
};

const mark = await import("../src/lib/moved-mark");
const db = { ...(await import("../src/lib/store/bound/moved-mark")) };
try {
  const code = await mark.switchOff(values.hub, values.as.trim(), {
    archiveWaitMs: waitMinutes * 60_000,
    movedMark: db.movedMark,
    writeMovedMark: db.writeMovedMark,
    currentWalLsn: db.currentWalLsn,
    sessionsAtStop: mark.sessionsAtStop,
    linkCodesWaiting: db.linkCodesWaiting,
    walFileOf: db.walFileOf,
    walArchived: db.walArchived,
    stopServer: async () => {
      // Disabled first, so nothing bootstraps it between the two.
      await launchctl("disable", `${domain}/${label}`);
      await launchctl("bootout", `${domain}/${label}`);
    },
    startServer: async () => {
      await launchctl("enable", `${domain}/${label}`);
      await launchctl("bootstrap", domain, plist);
    },
    now: () => new Date(),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    say: (line) => process.stdout.write(`${line}\n`),
  });
  process.exit(code);
} catch (e) {
  process.stdout.write(`✗ switch-off-m5: ${(e as Error).message}\n`);
  process.exit(1);
}
