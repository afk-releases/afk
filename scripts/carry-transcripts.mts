/**
 * Resting M5 sessions' CLI transcripts, carried to the hub at the switch
 * (AFK-2539, `src/lib/cells/transcript-carry.ts`). Run once, after every
 * session has rested and the hub's store is promoted, before any revive:
 *
 *   HARNESS_DB=<the M5 board's postgres:// URL> AFK_PG_PASSWORD_FILE=… \
 *     npx tsx scripts/carry-transcripts.mts export [--days 30] [--session <id>]… \
 *   | kubectl --context <the hub's> -n afk exec -i deploy/afk-hub -- node seed/carry-transcripts.mjs import
 *
 * `export` refuses, before it reads a transcript, until the M5's store holds
 * the moved mark (AFK-3354), and while any session is live, mid-turn or idle
 * on a background task, naming each (AFK-3356). With `--session`, a
 * rehearsal's shape, it skips the mark with a warning and refuses only the
 * named sessions that are live. Then it reads the store for the sessions a
 * revive could resume (revivable, with a CLI conversation, active in the last
 * `--days`), or only those `--session` names, and writes each transcript,
 * redacted with the board's rules, as a frame on stdout. `import` runs beside
 * the hub's server, reading its HARNESS_DB and AFK_HOME, and keeps each frame
 * whose hash holds and whose session and CLI conversation the restored store
 * has. A whole carry lets the restored board's held revives go, and each
 * session it couldn't keep stays held by name (AFK-3342). Transcripts hold
 * secrets: both halves print counts and session ids to stderr and nothing of
 * a transcript, and stdout carries only the frames. Exits 1 where any
 * transcript was refused or not sent, or the stream came short.
 */
import { parseArgs } from "node:util";

const HELP = `usage: carry-transcripts export [--days N] [--session ID]… | carry-transcripts import

export: on the M5, writes resting sessions' transcripts to stdout as frames
import: beside the hub's server, keeps the frames read from stdin`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { days: { type: "string" }, session: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
});
const [command] = positionals;
if (values.help || !command || !["export", "import"].includes(command)) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}
// A store in memory of its own would hold no session, and carry nothing.
if (!/^(postgres(ql)?:\/\/|pglite:.)/.test(process.env.HARNESS_DB ?? "")) {
  console.error("carry-transcripts: HARNESS_DB must name the board's store, a postgres:// URL");
  process.exit(2);
}
const days = Number(values.days ?? "30");
if (!Number.isInteger(days) || days < 1) {
  console.error("carry-transcripts: --days is a whole number of days");
  process.exit(2);
}
// stdout is the frames alone: whatever the store's modules log goes to stderr.
console.log = console.info = console.warn = console.error;

const carry = await import("../src/lib/cells/transcript-carry");
const db = { ...(await import("../src/lib/store/bound/moved-mark")), ...(await import("../src/lib/store/bound/retention")), ...(await import("../src/lib/store/bound/sessions")) };
const { redactJsonl } = await import("../src/lib/redaction");
const { currentRules } = await import("../src/lib/redaction-rules");
const rules = await currentRules();
const redact = (text: string) => redactJsonl(text, rules).text;
const transcripts = (n: number) => `${n} transcript${n === 1 ? "" : "s"}`;

try {
  if (command === "export") {
    const named = values.session?.length ? values.session : null;
    const { sessionsAtStop } = await import("../src/lib/moved-mark");
    const hold = carry.exportHold(await db.movedMark(), await sessionsAtStop(), named);
    for (const line of hold.warnings) console.error(`carry-transcripts: ${line}`);
    if (hold.refusals.length) {
      console.error("carry-transcripts: nothing exported, since");
      for (const line of hold.refusals) console.error(`  ${line}`);
      process.exit(1);
    }
    const since = new Date(Date.now() - days * 24 * 3600_000);
    const sessions = await db.sessionsToCarry(since, named);
    const write = (chunk: Buffer) =>
      new Promise<void>((resolve, reject) => process.stdout.write(chunk, (e) => (e ? reject(e) : resolve())));
    const out = await carry.exportTranscripts(sessions, write, redact);
    console.error(`carry-transcripts: sent ${transcripts(out.sent)} of ${sessions.length} sessions, ${out.bytes} bytes`);
    for (const id of out.missing) console.error(`  no transcript on this disk: ${id}`);
    for (const id of out.tooLarge) console.error(`  past what the hub keeps, not sent: ${id}`);
    if (values.session?.length) {
      const picked = new Set(sessions.map((s) => s.sessionId));
      for (const id of values.session) if (!picked.has(id)) console.error(`  not a resting session with a CLI conversation: ${id}`);
    }
  } else {
    const known = async (id: string, cli: string) => (await db.getSession(id))?.cliSessionId === cli;
    const out = await carry.importTranscripts(process.stdin, known, redact);
    console.error(`carry-transcripts: kept ${transcripts(out.kept)}, ${out.bytes} bytes`);
    for (const r of out.refused) console.error(`  refused ${r.session}: ${r.why}`);
    for (const r of out.unsent) console.error(`  not sent ${r.session}: ${r.why}`);
    if (!out.complete) console.error("carry-transcripts: the stream ended short; run the export again, since each kept transcript is whole");
    // The restored board's hold on revives (AFK-3342): a whole carry lets
    // them go, and whatever it couldn't keep stays held by name.
    const { settleAfterCarry } = await import("../src/lib/revive-hold");
    const held = await settleAfterCarry({ complete: out.complete, kept: out.keptSessions, uncarried: [...out.refused, ...out.unsent] });
    if (!out.complete) console.error("carry-transcripts: revives stay held until a carry comes whole");
    else if (held) console.error(`carry-transcripts: revives go, but ${held.uncarried.length} session${held.uncarried.length === 1 ? " stays" : "s stay"} held, each named above`);
    else console.error("carry-transcripts: revives go");
    if (out.refused.length || out.unsent.length || !out.complete) process.exit(1);
  }
} catch (e) {
  console.error(`carry-transcripts: ${(e as Error).message}`);
  process.exit(1);
}
process.exit(0);
