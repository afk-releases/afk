import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getMac, listMacs, macJobsOfSession } from "../store/bound/macs";
import { askMac, stopJob, submit } from "./coordinator";
import { assertLeaseServed, poolForSession } from "./device-clients";
import { tillOn, printerKey, type MacJob, type TillOp } from "./types";

/**
 * A session's tills (AFK-645): the iPhones and iPads paired with a Mac in
 * the pool, leased as printers are (AFK-644). A Mac's agent finds them at
 * each hello (`devicectl list devices`); a session leases one, and the
 * coordinator places the lease on the Mac it is paired with. A lease is the
 * session's alone: a second session asking for the same till waits in line.
 *
 * Through it a session installs a device build (`install_app`, signed by
 * the build's own job with development signing it never holds), launches
 * and terminates apps, and sees the screen as a still that refreshes. Taps
 * stay with a person at the venue: nothing here drives the screen. A
 * session never runs `devicectl` itself.
 *
 * A session sees, leases and acts on only the tills that serve its client
 * (AFK-4143, `device-clients.ts`).
 */

const LIVE = new Set(["queued", "running", "leased"]);

/** How long one screenshot serves every viewer of a till, so watching it never queues a picture per viewer. */
const STILL_FRESH_MS = 2_500;

/** Every till paired with a Mac in the pool that serves the session's client, by name, with the Macs it is paired with. */
export async function poolTills(sessionId: string): Promise<{ name: string; model: string | null; macs: string[] }[]> {
  const byKey = new Map<string, { name: string; model: string | null; macs: string[] }>();
  for (const mac of await poolForSession(await listMacs(), sessionId)) {
    for (const d of mac.network) {
      if (d.kind !== "till") continue;
      const seen = byKey.get(printerKey(d.name)) ?? { name: d.name, model: d.model ?? null, macs: [] };
      seen.macs.push(mac.name);
      byKey.set(printerKey(d.name), seen);
    }
  }
  return [...byKey.values()];
}

/** Ask for a till: the one named, or the pool's only one. One this session already holds or waits for is answered again. */
export async function requestTill(sessionId: string, till?: string): Promise<MacJob> {
  const tills = await poolTills(sessionId);
  let name: string;
  if (till?.trim()) {
    name = tills.find((t) => printerKey(t.name) === printerKey(till))?.name ?? till.trim();
  } else if (tills.length === 1) {
    name = tills[0].name;
  } else if (tills.length === 0) {
    throw new Error("no Mac in afk's pool has a till paired with it that serves this session's client: pairing one (Developer Mode on, trusted over the cable) and setting on Settings › Macs which client it serves are a person's acts");
  } else {
    throw new Error(`name the till: the pool's Macs have ${tills.map((t) => t.name).join(", ")}`);
  }
  const held = (await macJobsOfSession(sessionId)).find((j) => j.kind === "till" && LIVE.has(j.state) && printerKey(j.needs.till ?? "") === printerKey(name));
  if (held) return held;
  return submit({ kind: "till", sessionId, label: `Till · ${name}`, needs: { till: name }, spec: { sessionId } });
}

/** One of the session's leased tills: the one named, else its newest. */
export async function tillLeaseOf(sessionId: string, leaseId?: string): Promise<MacJob> {
  const leased = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "till" && j.state === "leased");
  const lease = leaseId ? leased.find((j) => j.id === leaseId) : leased.at(-1);
  if (!lease) throw new Error(leaseId ? `no till lease ${leaseId} is yours and up` : "you have no till leased: open_till first");
  return lease;
}

/**
 * The lease's Mac and the till's devicectl identifier there, or why not: every act on a leased till
 * comes through here, and is refused where the till no longer serves the session's client (AFK-4143).
 */
export async function tillOfLease(lease: MacJob): Promise<{ macId: string; device: string; name: string }> {
  const mac = lease.macId ? await getMac(lease.macId) : null;
  const till = mac ? tillOn(mac, lease.needs.till ?? "") : null;
  if (!mac || !till?.id) throw new Error(`${lease.needs.till} is no longer paired with its Mac`);
  await assertLeaseServed(lease, till);
  return { macId: mac.id, device: till.id, name: till.name };
}

export type { TillOp } from "./types";

/** Launch or terminate an app on a leased till, or list what is installed, through its Mac. */
export async function onTill(sessionId: string, r: { lease?: string; op: TillOp; bundleId?: string }): Promise<Record<string, unknown>> {
  const lease = await tillLeaseOf(sessionId, r.lease);
  const till = await tillOfLease(lease);
  if (r.op !== "apps" && !r.bundleId) throw new Error(`name the app to ${r.op} by its bundle id`);
  const result = await askMac(till.macId, "till", { device: till.device, op: r.op, ...(r.bundleId ? { bundleId: r.bundleId } : {}) }, 180_000);
  return { lease: lease.id, till: till.name, ...result };
}

type Still = { at: number; png: Buffer; taken: string; via: string | null; pending?: Promise<void> };
/**
 * Each lease's latest still. On globalThis, since the two screenshot routes that read it and the till tool
 * whose closeTill forgets it are bundled apart (AFK-3100, Verification standard 2.15).
 */
const stills = ((globalThis as unknown as { __afkTillStills?: Map<string, Still> }).__afkTillStills ??= new Map<string, Still>());

/**
 * The till's screen now, as a PNG: one screenshot through its Mac
 * (pymobiledevice3), shared by every viewer for a couple of seconds. A
 * phone whose display is asleep reads as black.
 */
export async function tillStill(lease: MacJob): Promise<{ png: Buffer; taken: string; via: string | null }> {
  // Asked before a kept still is shown too, so a till that stops serving the session's client shows it nothing more.
  const till = await tillOfLease(lease);
  const kept = stills.get(lease.id);
  if (kept && Date.now() - kept.at < STILL_FRESH_MS) return kept;
  if (kept?.pending) {
    await kept.pending;
    return stills.get(lease.id)!;
  }
  const entry = kept ?? { at: 0, png: Buffer.alloc(0), taken: "", via: null };
  entry.pending = (async () => {
    try {
      const said = await askMac(till.macId, "till", { device: till.device, op: "screenshot" }, 180_000);
      entry.png = Buffer.from(String(said.png ?? ""), "base64");
      entry.taken = typeof said.at === "string" ? said.at : new Date().toISOString();
      entry.via = typeof said.via === "string" ? said.via : null;
      entry.at = Date.now();
    } finally {
      entry.pending = undefined;
    }
  })();
  stills.set(lease.id, entry);
  await entry.pending;
  if (entry.png.length === 0) throw new Error(`${till.name} sent no picture`);
  return entry;
}

/** A screenshot of a leased till, written where the session can read it: its path, and when it was taken. */
export async function tillScreenshot(sessionId: string, leaseId?: string): Promise<Record<string, unknown>> {
  const lease = await tillLeaseOf(sessionId, leaseId);
  const still = await tillStill(lease);
  const dir = path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-tills", sessionId);
  mkdirSync(dir, { recursive: true });
  const file = path.join(/*turbopackIgnore: true*/ dir, `${lease.id}-${Date.now()}.png`);
  writeFileSync(file, still.png);
  return { lease: lease.id, till: lease.needs.till, path: file, taken: still.taken, via: still.via };
}

/** Give one till back, or every one the session holds or waits for. */
export async function closeTill(sessionId: string, leaseId?: string): Promise<string[]> {
  const live = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "till" && LIVE.has(j.state));
  const which = leaseId ? live.filter((j) => j.id === leaseId) : live;
  if (leaseId && which.length === 0) throw new Error(`no till lease ${leaseId} is yours`);
  for (const j of which) {
    await stopJob(j.id);
    stills.delete(j.id);
  }
  return which.map((j) => j.needs.till ?? j.id);
}

/** The session's process ended: its tills go back, and its places in line are given up. What it held, by name. */
export async function stopTills(sessionId: string): Promise<string[]> {
  return closeTill(sessionId);
}
