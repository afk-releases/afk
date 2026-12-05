import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

const g = globalThis as unknown as { __afkLeaderHolder?: string };

/**
 * This process, as the lease names it: its pod, its pid and a nonce, so a
 * restarted container never reads as its predecessor. Drawn once per
 * process on `globalThis`, so every bundle's copy of this module names one
 * holder, and the calls one copy starts are the calls another hands over
 * (AFK-13186); a new process still draws a new nonce. Apart from
 * `leader.ts`, so the server's readings name it without loading the lease
 * that writes them (AFK-5214).
 */
export const HOLDER: string = (g.__afkLeaderHolder ??= `${process.env.POD_NAME ?? hostname()}/${process.pid}/${randomUUID().slice(0, 8)}`);

/** Whether this server stands for a lease: the hub chart sets it, and a Mac's one server boots without (here since AFK-11490, for the runner's calls). */
export function leaseOn(): boolean {
  return process.env.AFK_LEADER_LEASE === "1";
}
