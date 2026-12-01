import { readFileSync, statSync } from "node:fs";
import { getMac, listMacs, macJobsOfSession } from "../store/bound/macs";
import { askMac, stopJob, submit } from "./coordinator";
import { assertLeaseServed, poolForSession } from "./device-clients";
import { stopTills } from "./tills";
import { printerKey, printerOn, type MacJob } from "./types";

/**
 * A session's printers (AFK-644), leased from the Mac service as its
 * simulators are. A Mac's agent finds the printers on its network at each
 * hello; a session leases one, and the coordinator places the lease on a
 * Mac that reaches it. A lease is the session's alone: a second session
 * asking for the same printer waits in line for it, so two sessions' pages
 * never interleave. Printing goes through the lease's Mac, never from the
 * session itself: by CUPS (`lp`, for a printer CUPS offers driverless, such
 * as an AirPrint one) or as raw bytes on its socket (`raw`, port 9100, for
 * ESC/POS receipt printers). A lease ends with `close_printer`, or when the
 * session's process does. A session sees, leases and prints on only the
 * printers that serve its client (AFK-4143, `device-clients.ts`).
 */

/** The most a print may carry: a receipt is a few KB, a page a few MB. */
export const PRINT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The most copies one print asks for: a printer on a client's own network,
 * shared with its people, is kept from a slip of a script running it out of
 * paper. A bound on one input that its caller meets at once and in words
 * (rule 2.47), so a session that wants more prints again.
 */
export const PRINT_MAX_COPIES = 10;

const LIVE = new Set(["queued", "running", "leased"]);

/** Every printer the pool's Macs reach that serves the session's client, by name, with the Macs that reach it. */
export async function poolPrinters(sessionId: string): Promise<{ name: string; macs: string[]; ways: string[] }[]> {
  const byKey = new Map<string, { name: string; macs: string[]; ways: Set<string> }>();
  for (const mac of await poolForSession(await listMacs(), sessionId)) {
    for (const d of mac.network) {
      if (d.kind !== "printer") continue;
      const key = printerKey(d.name);
      const seen = byKey.get(key) ?? { name: d.name, macs: [], ways: new Set<string>() };
      seen.macs.push(mac.name);
      if (d.destination) seen.ways.add("lp");
      if (d.host && d.port) seen.ways.add("raw");
      byKey.set(key, seen);
    }
  }
  return [...byKey.values()].map((p) => ({ name: p.name, macs: p.macs, ways: [...p.ways] }));
}

/**
 * Ask for a printer: the one named, or the pool's only one. A lease this
 * session already holds or waits for on that printer is answered again
 * rather than asked for twice.
 */
export async function requestPrinter(sessionId: string, printer?: string): Promise<MacJob> {
  const printers = await poolPrinters(sessionId);
  const listed = printers.map((p) => p.name).join(", ");
  let name: string;
  if (printer?.trim()) {
    const found = printers.find((p) => printerKey(p.name) === printerKey(printer));
    // Not found is refused by the coordinator, saying what the pool has.
    name = found?.name ?? printer.trim();
  } else if (printers.length === 1) {
    name = printers[0].name;
  } else if (printers.length === 0) {
    throw new Error("no Mac in afk's pool has found a printer on its network that serves this session's client: which client each printer serves is a person's setting on Settings › Macs");
  } else {
    throw new Error(`name the printer: the pool's Macs reach ${listed}`);
  }
  const held = (await macJobsOfSession(sessionId)).find(
    (j) => j.kind === "printer" && LIVE.has(j.state) && printerKey(j.needs.printer ?? "") === printerKey(name),
  );
  if (held) return held;
  return submit({ kind: "printer", sessionId, label: `Printer · ${name}`, needs: { printer: name }, spec: { sessionId } });
}

/** One of the session's leased printers: the one named, else its newest. */
async function leaseOf(sessionId: string, leaseId?: string): Promise<MacJob> {
  const leased = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "printer" && j.state === "leased");
  const lease = leaseId ? leased.find((j) => j.id === leaseId) : leased.at(-1);
  if (!lease) throw new Error(leaseId ? `no printer lease ${leaseId} is yours and up` : "you have no printer leased: open_printer first");
  return lease;
}

export interface PrintRequest {
  lease?: string;
  /** Plain text, printed as it is: a test receipt. */
  text?: string;
  /** A file on this machine: a PDF, an image, or the bytes a raw print sends. */
  path?: string;
  /** The bytes themselves, as a script sends them (`/api/macs/jobs/<lease>/print`). */
  data?: Buffer;
  /** Send the bytes raw to the printer's socket (ESC/POS, PCL), not through CUPS. */
  raw?: boolean;
  title?: string;
  copies?: number;
}

/**
 * Print on a leased printer, through the Mac that reaches it. Its answer
 * says how it went: CUPS's request id for `lp`, the bytes sent for `raw`.
 */
export async function printOn(sessionId: string, r: PrintRequest): Promise<Record<string, unknown>> {
  if ([r.text, r.path, r.data].filter((x) => x !== undefined).length !== 1) throw new Error("print either text or a file's path, one of them");
  const copies = r.copies ?? 1;
  if (!Number.isInteger(copies) || copies < 1 || copies > PRINT_MAX_COPIES) throw new Error(`copies is a whole number from 1 to ${PRINT_MAX_COPIES}`);
  let data: Buffer;
  if (r.data !== undefined) {
    data = r.data;
  } else if (r.path !== undefined) {
    const size = statSync(/*turbopackIgnore: true*/ r.path).size;
    if (size > PRINT_MAX_BYTES) throw new Error(`${r.path} is ${size} bytes; a print carries at most ${PRINT_MAX_BYTES}`);
    data = readFileSync(/*turbopackIgnore: true*/ r.path);
  } else {
    data = Buffer.from(r.text!.endsWith("\n") ? r.text! : `${r.text}\n`, "utf8");
  }
  if (data.length === 0) throw new Error("there is nothing to print");
  if (data.length > PRINT_MAX_BYTES) throw new Error(`a print carries at most ${PRINT_MAX_BYTES} bytes`);
  const lease = await leaseOf(sessionId, r.lease);
  const mac = lease.macId ? await getMac(lease.macId) : null;
  const printer = mac ? printerOn(mac, lease.needs.printer ?? "") : null;
  if (!mac || !printer) throw new Error(`${lease.needs.printer} is no longer on the network of its Mac`);
  await assertLeaseServed(lease, printer);
  const way = r.raw ? "raw" : printer.destination ? "lp" : printer.host && printer.port ? "raw" : null;
  if (way === "raw" && !(printer.host && printer.port)) throw new Error(`${printer.name} takes no raw prints: print without raw, through CUPS`);
  if (!way) throw new Error(`${printer.name} has no way to print that its Mac found`);
  const result = await askMac(mac.id, "print", {
    printer: printer.name,
    way,
    destination: printer.destination ?? null,
    host: printer.host ?? null,
    port: printer.port ?? null,
    data: data.toString("base64"),
    title: r.title?.slice(0, 200) ?? null,
    copies,
  });
  return { lease: lease.id, printer: printer.name, mac: mac.name, way, bytes: data.length, ...result, ...(typeof lease.result?.fence === "string" ? { fence: lease.result.fence } : {}) };
}

/** Give one printer back, or every one the session holds or waits for. */
export async function closePrinter(sessionId: string, leaseId?: string): Promise<string[]> {
  const live = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "printer" && LIVE.has(j.state));
  const which = leaseId ? live.filter((j) => j.id === leaseId) : live;
  if (leaseId && which.length === 0) throw new Error(`no printer lease ${leaseId} is yours`);
  for (const j of which) await stopJob(j.id);
  return which.map((j) => j.needs.printer ?? j.id);
}

/**
 * The session's process ended, or its account's usage window holds it
 * (AFK-2072): its printers and its tills (AFK-645) go back, and its places in
 * line are given up. What it held, by name.
 */
export async function stopPrinters(sessionId: string): Promise<{ printers: string[]; tills: string[] }> {
  const printers = await closePrinter(sessionId);
  return { printers, tills: await stopTills(sessionId) };
}
