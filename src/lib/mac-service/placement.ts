import { deviceKey, MAC_ROLE_NAMES, printerOn, roleOf, slotOf, tillOn, type Mac, type MacJob, type MacJobKind, type MacJobNeeds } from "./types";

/**
 * Where each job runs (AFK-646): pure, so the suite can hold every rule.
 *
 * A job goes to a Mac that **can take it** (its needs: an Xcode, a runtime, a
 * device type, a device to clone, a named Mac), that is **online and not
 * draining**, and that has **a free slot** of the job's kind: builds and tests
 * share a Mac's build slots, simulator leases its simulator slots. Among those
 * it prefers the **warm** one (the Mac its session's device is on, or where
 * its repo last built), then the one with most slots free.
 *
 * The queue is first come, first served per kind of slot: a job waiting for a
 * simulator never holds up a build. Within a kind, a job no free Mac can take
 * yet (it needs the one busy Mac with its Xcode) does not hold up the next one
 * that another Mac can.
 *
 * A printer lease (AFK-644) takes no slot of a Mac's: the printer is its own
 * slot, one session at a time across the pool, since two Macs on one network
 * reach the same printer. It goes to a Mac that reaches it, and waits in a
 * line of its own for that printer. A till lease (AFK-645) is the same,
 * on the Mac the till is paired with.
 *
 * A Mac takes only the kinds of job its roles name (AFK-1005): builds and
 * tests go to a VM host, simulator leases to a simulator host, till leases to
 * a device host and printer leases to a peripheral host. A role its agent
 * says can't run now (`unready`, AFK-2550) takes none of them until it can:
 * like a Mac offline, that holds a job in the queue rather than refusing it,
 * and the Macs card says why. A simulator lease that asks for Appium also
 * waits out a Mac whose agent says WebDriverAgent can't start (`unready.appium`,
 * AFK-5012), while that Mac's other leases are placed as before.
 *
 * A Mac that isn't a board's own and runs no root helper (its hello says no
 * `leaseUsers`) takes no build, test, agent or simulator job, whatever its
 * roles and slots say (AFK-9550): it would run them in a person's own macOS
 * account. Its agent refuses them too; here they wait, as for a role that
 * can't run now, so a helper Mac's restart holds its jobs rather than failing them.
 * A Do's environment's agent in its throwaway VM is let through (`guest`),
 * read from this board's record of its join, never from its hello.
 */

/** How long since its last poll a Mac still counts as connected. An agent polls at least every 25 s. */
export const ONLINE_MS = 60_000;

export type MacState = "connected" | "draining" | "offline";

export function macState(mac: Mac, now = Date.now()): MacState {
  const seen = mac.lastSeenAt ? Date.parse(mac.lastSeenAt) : 0;
  if (now - seen > ONLINE_MS) return "offline";
  return mac.draining ? "draining" : "connected";
}

/** "26.3" matches "26.3", "26.3.1" and, asked for "26", any 26.x. */
export function versionMatches(have: string, want: string): boolean {
  const h = have.split(".").filter(Boolean);
  const w = want.trim().split(".").filter(Boolean);
  if (w.length === 0) return true;
  return w.every((part, i) => h[i] === part || (h[i] === undefined && part === "0"));
}

/** "iOS 26.2" → { platform: "iOS", version: "26.2" }; "26.2" → no platform. */
function parseRuntime(want: string): { platform: string | null; version: string } {
  const m = /^\s*([A-Za-z]+)\s+(\S+)\s*$/.exec(want);
  return m ? { platform: m[1], version: m[2] } : { platform: null, version: want.trim() };
}

/** Whether a Mac has the runtime asked for, or a device is on it: "iOS 27.2" is "iOS 27" and "27", and a blank is none. The agent's `isRuntime` must answer the same (mac-agent/lease-runtime-words.test.ts). */
export function runtimeMatches(have: { platform: string; version: string }, want: string): boolean {
  const r = parseRuntime(want);
  return !!r.version && (!r.platform || have.platform.toLowerCase() === r.platform.toLowerCase()) && versionMatches(have.version, r.version);
}

/** What a Mac lacks for these needs, in words; empty where it has everything. Ignores whether it is online or busy. */
export function lacks(mac: Mac, kind: MacJobKind, needs: MacJobNeeds): string[] {
  const missing: string[] = [];
  const role = roleOf(kind);
  if (!mac.roles.includes(role)) missing.push(`the ${MAC_ROLE_NAMES[role]} role`);
  if (needs.mac && needs.mac !== mac.id && needs.mac.toLowerCase() !== mac.name.toLowerCase()) missing.push(`it is not ${needs.mac}`);
  if (needs.xcode && !mac.xcodes.some((x) => versionMatches(x.version, needs.xcode!))) missing.push(`Xcode ${needs.xcode}`);
  if (needs.runtime && !mac.runtimes.some((x) => runtimeMatches(x, needs.runtime!))) missing.push(`the ${needs.runtime} runtime`);
  if (needs.deviceType && !mac.deviceTypes.some((t) => t.toLowerCase() === needs.deviceType!.toLowerCase())) {
    missing.push(`the device type ${needs.deviceType}`);
  }
  if (needs.device && !mac.devices.some((d) => d.udid.toUpperCase() === needs.device!.toUpperCase() || d.name === needs.device)) {
    missing.push(`a device named ${needs.device}`);
  }
  if (kind === "printer") {
    if (!needs.printer) missing.push("the printer it names");
    else if (!printerOn(mac, needs.printer)) missing.push(`a printer named ${needs.printer} on its network`);
    return missing;
  }
  if (kind === "till") {
    if (!needs.till) missing.push("the till it names");
    else if (!tillOn(mac, needs.till)) missing.push(`a till named ${needs.till} paired with it`);
    return missing;
  }
  // A Do's environment's agent runs its branch's code, so only in a VM (AFK-1683): never on a Mac whose builds run on the host.
  if (kind === "agent" && !mac.xcodes.some((x) => x.path?.startsWith("tart:"))) missing.push("a VM image, since a branch's agent runs only in a VM");
  // A role that can't run now offers no slots (AFK-2550), which its job waits out rather than being refused for.
  if ((slotOf(kind) === "builds" ? mac.buildSlots : mac.simSlots) < 1 && canRunNow(mac, kind)) missing.push(`a ${slotOf(kind) === "builds" ? "build" : "simulator"} slot`);
  return missing;
}

/**
 * What the pool has, in words, for a refusal: "Xcode 26.3 and iOS 26.2 on MacBook Pro". Only the Macs holding the
 * role this kind of job needs are named (AFK-11455), so a build's refusal lists no Xcode a device host has; a VM
 * host's images' Xcodes are among its own.
 */
export function poolHas(macs: Mac[], kind: MacJobKind): string {
  if (macs.length === 0) return "the pool has no Macs: add one on Settings";
  const role = roleOf(kind);
  const holders = macs.filter((m) => m.roles.includes(role));
  if (holders.length === 0) return `the pool has no ${MAC_ROLE_NAMES[role]}`;
  return (
    "the pool has " +
    holders
      .map((m) => {
        const xcodes = [...new Set(m.xcodes.map((x) => `Xcode ${x.version}`))];
        const runtimes = m.runtimes.map((r) => `${r.platform} ${r.version}`);
        const devices = m.network.map((d) => `the ${d.kind} ${d.name}`);
        return `${[...xcodes, ...runtimes, ...devices].join(", ") || "nothing reported yet"} on ${m.name}`;
      })
      .join("; ")
  );
}

/**
 * Why no Mac in the pool can ever take this job, or null where one can.
 * Online or not and busy or not do not count: a job one Mac could take
 * waits for it.
 */
export function whyNoMacCanTake(macs: Mac[], kind: MacJobKind, needs: MacJobNeeds): string | null {
  if (macs.length === 0) return "no Mac is in afk's pool yet: add one with Add a Mac… on Settings";
  const nearest = macs.map((m) => lacks(m, kind, needs)).sort((a, b) => a.length - b.length)[0];
  if (nearest.length === 0) return null;
  return `no Mac can take this: none has ${nearest.join(" and ")}; ${poolHas(macs, kind)}`;
}

/**
 * Whether the role this kind of job needs can run on the Mac now (AFK-2550): one its agent never said of reads as able, as before.
 * A build, test, agent or simulator job never runs on a Mac that isn't a board's own, has no lease users and didn't join
 * as a Do's environment's VM (AFK-9550).
 * Given the job's spec, a lease asking for Appium needs the Mac's Appium too (AFK-5012).
 */
export function canRunNow(mac: Mac, kind: MacJobKind, spec?: MacJob["spec"]): boolean {
  if (mac.unready?.[roleOf(kind)]) return false;
  if (!mac.local && !mac.leaseUsers && !mac.guest && slotOf(kind) !== "device") return false;
  return !(kind === "simulator" && spec?.appium === true && mac.unready?.appium);
}

/** How many of a Mac's slots of each kind its live jobs take. */
export function slotsTaken(macId: string, jobs: MacJob[]): { builds: number; sims: number } {
  const taken = { builds: 0, sims: 0 };
  for (const j of jobs) {
    if (j.macId !== macId || (j.state !== "running" && j.state !== "leased")) continue;
    const slot = slotOf(j.kind);
    if (slot !== "device") taken[slot]++;
  }
  return taken;
}

/** The printers and tills a live lease holds, wherever in the pool, by `deviceKey`. */
export function devicesLeased(jobs: MacJob[]): Set<string> {
  return new Set(jobs.filter((j) => j.state === "running" || j.state === "leased").map(deviceKey).filter((k): k is string => k !== null));
}

/**
 * The assignments to make now: each queued job, in order, to the best Mac
 * that can take it with a slot free, counting the slots this pass has
 * already handed out. A till or printer lease goes only to a Mac whose
 * device `servedOn` says serves the lease's session (AFK-4143): none, unless
 * the caller says.
 */
export function place(macs: Mac[], jobs: MacJob[], now = Date.now(), servedOn: (job: MacJob, mac: Mac) => boolean = () => false): { jobId: string; macId: string }[] {
  const open = macs.filter((m) => !m.forgottenAt && macState(m, now) === "connected");
  const taken = new Map(open.map((m) => [m.id, slotsTaken(m.id, jobs)]));
  const devices = devicesLeased(jobs);
  const out: { jobId: string; macId: string }[] = [];
  for (const job of jobs) {
    if (job.state !== "queued") continue;
    const slot = slotOf(job.kind);
    if (slot === "device") {
      const key = deviceKey(job)!;
      if (devices.has(key)) continue;
      const reach = open.filter((m) => canRunNow(m, job.kind, job.spec) && lacks(m, job.kind, job.needs).length === 0 && servedOn(job, m));
      if (reach.length === 0) continue;
      const best = reach.find((m) => m.id === job.needs.preferMac) ?? reach[0];
      devices.add(key);
      out.push({ jobId: job.id, macId: best.id });
      continue;
    }
    const free = open.filter((m) => {
      const t = taken.get(m.id)!;
      const total = slot === "builds" ? m.buildSlots : m.simSlots;
      return t[slot] < total && canRunNow(m, job.kind, job.spec) && lacks(m, job.kind, job.needs).length === 0;
    });
    if (free.length === 0) continue;
    const freeOf = (m: Mac) => (slot === "builds" ? m.buildSlots : m.simSlots) - taken.get(m.id)![slot];
    const best = free.sort((a, b) => {
      const warm = Number(b.id === job.needs.preferMac) - Number(a.id === job.needs.preferMac);
      return warm || freeOf(b) - freeOf(a);
    })[0];
    taken.get(best.id)![slot]++;
    out.push({ jobId: job.id, macId: best.id });
  }
  return out;
}

/** A queued job's place in line among the queued jobs for the same kind of slot: 1 is next. */
export function placeInLine(job: MacJob, jobs: MacJob[]): number {
  const slot = slotOf(job.kind);
  const same = (j: MacJob) =>
    slot === "device" ? deviceKey(j) === deviceKey(job) : slotOf(j.kind) === slot;
  const ahead = jobs.filter((j) => j.state === "queued" && same(j));
  return ahead.findIndex((j) => j.id === job.id) + 1;
}

/** What a queued job waits for, in words: "a simulator", "a build slot", "HP ENVY 4520". */
export function waitingFor(job: MacJob): string {
  if (job.kind === "printer") return job.needs.printer ?? "a printer";
  if (job.kind === "till") return job.needs.till ?? "a till";
  return job.kind === "simulator" ? "a simulator" : "a build slot";
}

/** "next", "2nd", "3rd", "11th". */
export function ordinal(n: number): string {
  if (n <= 1) return "next";
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}
