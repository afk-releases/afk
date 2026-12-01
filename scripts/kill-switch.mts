/**
 * The kill switch from a shell (AFK-1062, ADR 0092), for when the board
 * itself is down: it writes the same record the Settings card does, straight
 * to afk's store, and a running server carries it out within seconds of the
 * write's NOTIFY. A server that boots with it engaged refuses to start or
 * adopt anything.
 *
 *   kill-switch status
 *   kill-switch engage  --as "<your name>" --why "<why>"
 *   kill-switch release --as "<your name>" --why "<why>"
 *   kill-switch drill   --as "<your name>"
 *
 * On a hub it runs bundled in the server's image, beside it:
 *   kubectl exec deploy/afk-hub -- node seed/kill-switch.mjs engage --as … --why …
 * which reads the server's own HARNESS_DB and AFK_PG_PASSWORD_FILE. On a Mac:
 *   HARNESS_DB=<the board's postgres:// URL> AFK_PG_PASSWORD_FILE=… npx tsx scripts/kill-switch.mts …
 *
 * **While the hub's server is down, nothing reaches the cells.** Their
 * gateways keep the orders they last had, so they keep accepting tokens
 * until the server is back. Where that can't wait, scale each cell's gateway
 * to zero, which refuses everything its sessions send:
 *   kubectl -n <cell namespace> scale deploy/afk-gateway --replicas=0
 */
import { parseArgs } from "node:util";

const HELP = `usage: kill-switch status | engage --as NAME --why WHY | release --as NAME --why WHY | drill --as NAME

While the hub's server is down its cells get no new orders, so their gateways keep
accepting tokens until it is back. Where that can't wait, scale each cell's gateway
to zero: kubectl -n <cell namespace> scale deploy/afk-gateway --replicas=0`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { as: { type: "string" }, why: { type: "string" }, help: { type: "boolean", short: "h" } },
});
const [command] = positionals;
if (values.help || !command || !["status", "engage", "release", "drill"].includes(command)) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}
if (!/^postgres(ql)?:\/\//.test(process.env.HARNESS_DB ?? "")) {
  console.error("kill-switch: HARNESS_DB must name the board's store, a postgres:// URL");
  process.exit(2);
}

const ks = await import("../src/lib/kill-switch");
const db = { ...(await import("../src/lib/store/bound/kill-switch")), ...(await import("../src/lib/store/bound/sessions")) };

function show(a: Awaited<ReturnType<typeof ks.latestAct>>): void {
  if (!a) return;
  console.log(`${a.at} ${a.drill ? "drill " : ""}${a.act === "engage" ? "engaged" : "released"} by ${a.personName || "an operator"}: ${a.why}`);
  for (const s of a.steps) console.log(`  ${s.step.padEnd(9)} ${s.held ? `${(s.ms / 1000).toFixed(1)} s` : `over ${ks.KILL_SWITCH_STATED_MS / 1000} s`}  ${s.note}`);
}

/** Wait for a running server to carry out an engagement and write its timings. */
async function carriedOut(id: string, ms = ks.KILL_SWITCH_STATED_MS + 30_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await db.getKillSwitchAct(id))?.enforcedAt) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

const personName = values.as?.trim() ?? "";
if (command !== "status" && !personName) {
  console.error("kill-switch: say who you are with --as, for the record");
  process.exit(2);
}

try {
  if (command === "status") {
    const view = await ks.killSwitchView();
    console.log(view.engaged ? "ENGAGED: the line is stopped" : "released: the line runs");
    for (const t of view.rested) console.log(`  revived on release: ${t.ref} ${t.title}`);
    for (const a of view.history.slice(0, 10)) show(a);
  } else if (command === "engage" || command === "release") {
    const a = await ks.recordKillSwitch({ act: command, person: null, personName, why: values.why ?? "" });
    console.log(`kill-switch: ${command === "engage" ? "engaged" : "released"}, recorded as ${a.id}`);
    if (command === "engage") {
      console.log("kill-switch: waiting for the server to carry it out…");
      if (await carriedOut(a.id)) show(await db.getKillSwitchAct(a.id));
      else console.log("kill-switch: no server has carried it out yet. One that boots will; see --help for the cells meanwhile.");
    }
  } else {
    const live = await db.sessionsWithRunner();
    if (live.length > 0) throw new ks.KillSwitchConflict(`a drill runs only on a quiet installation, and ${live.length} session(s) are live`);
    const a = await ks.recordKillSwitch({ act: "engage", drill: true, person: null, personName, why: "a drill" });
    const done = await carriedOut(a.id);
    await ks.recordKillSwitch({ act: "release", drill: true, person: null, personName, why: "the drill's release" });
    if (!done) throw new Error("no server carried the drill out within its time, so it was released untimed: is the server running?");
    show(await db.getKillSwitchAct(a.id));
  }
} catch (e) {
  console.error(`kill-switch: ${(e as Error).message}`);
  process.exit(1);
}
process.exit(0);
