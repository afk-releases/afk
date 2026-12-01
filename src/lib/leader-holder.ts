import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

/**
 * This process, as the lease names it: its pod, its pid and a nonce, so a
 * restarted container never reads as its predecessor. Apart from
 * `leader.ts`, so the server's readings name it without loading the lease
 * that writes them (AFK-5214).
 */
export const HOLDER = `${process.env.POD_NAME ?? hostname()}/${process.pid}/${randomUUID().slice(0, 8)}`;

/** Whether this server stands for a lease: the hub chart sets it, and a Mac's one server boots without (here since AFK-11490, for the runner's calls). */
export function leaseOn(): boolean {
  return process.env.AFK_LEADER_LEASE === "1";
}
