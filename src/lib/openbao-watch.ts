import type { ClockSpec } from "./clock";
import type { InboxItem } from "./domain/activity";
import { nudge } from "./live";
import { bao, loadOpenBaoConfig, openBaoConfig, type OpenBaoConfig } from "./openbao";
import { log } from "./log";

/**
 * OpenBao, watched (AFK-768). Every spawn signs in to OpenBao as its
 * session, so while it is sealed or unreachable every spawn fails, the ops
 * manager's own wake among them, and no session can say so. afk's server
 * still serves, so it is the one that tells the user.
 *
 * A sweep reads `sys/seal-status` every {@link OPENBAO_WATCH_MS} and keeps
 * the reading here. Once OpenBao has been sealed or unreachable for
 * {@link OPENBAO_ALERT_AFTER_MS}, the Inbox lists one alert
 * (`openBaoAlert`), which pushes like any new item and leaves once OpenBao
 * answers unsealed. The Inbox only reads what the sweep kept, and the sweep
 * nudges it when the alert comes or goes.
 *
 * Two more things read it while OpenBao is out: the alert poll, which skips
 * its tick rather than blame every source whose key is in OpenBao
 * (`alert-poll-sweep.ts`), and the role wakes whose spawn failed on it,
 * which `whenOpenBaoOk` starts again (`session-manager.ts`).
 */

export const OPENBAO_WATCH_MS = 10_000;
/** How long OpenBao may be out before the Inbox says so: past a pod restart and its unseal. */
export const OPENBAO_ALERT_AFTER_MS = 60_000;

export type OpenBaoState = "ok" | "sealed" | "unreachable";

export interface OpenBaoReading {
  state: OpenBaoState;
  at: string;
  /** Since when it has read this state without a break: when an outage began. */
  since: string;
  /** Whether it has been out past {@link OPENBAO_ALERT_AFTER_MS}: what the Inbox lists. */
  alerting: boolean;
}

const g = globalThis as unknown as {
  __afkOpenBaoWatch?: OpenBaoReading | null;
  __afkOpenBaoOkWaiters?: (() => void)[];
};

/** The last reading the sweep took; null before one, or where this afk is not on OpenBao. */
export function openBaoReading(): OpenBaoReading | null {
  return g.__afkOpenBaoWatch ?? null;
}

/** Whether OpenBao read sealed or unreachable at the last reading, for however long. */
export function openBaoOut(reading: OpenBaoReading | null = openBaoReading()): boolean {
  return reading !== null && reading.state !== "ok";
}

/**
 * Run `fn` once, at the next reading that finds OpenBao unsealed: what a
 * wake that failed on an outage waits for. A blip too short for the sweep
 * to see still has a next reading, so nothing waits for a "back" that
 * never comes.
 */
export function whenOpenBaoOk(fn: () => void): void {
  (g.__afkOpenBaoOkWaiters ??= []).push(fn);
}

/** For tests: forget the reading and every waiter. */
export function resetOpenBaoWatchForTests(reading: OpenBaoReading | null = null): void {
  g.__afkOpenBaoWatch = reading;
  g.__afkOpenBaoOkWaiters = [];
}

/** OpenBao's state now: `sys/seal-status` answers unauthenticated, sealed or not. */
async function probe(config: OpenBaoConfig): Promise<OpenBaoState> {
  try {
    const status = await bao<{ sealed?: boolean }>("GET", "sys/seal-status", null, undefined, config);
    return status && status.sealed === false ? "ok" : "sealed";
  } catch (e) {
    return /is sealed/.test((e as Error).message) ? "sealed" : "unreachable";
  }
}

/** Take a reading and keep it, nudging the Inbox when the alert comes or goes. */
export async function readOpenBao(now = new Date(), config = openBaoConfig()): Promise<OpenBaoReading | null> {
  if (!config) return null;
  const state = await probe(config);
  const prior = openBaoReading();
  const at = now.toISOString();
  const since = prior && prior.state === state ? prior.since : at;
  const alerting = state !== "ok" && now.getTime() - Date.parse(since) >= OPENBAO_ALERT_AFTER_MS;
  const reading: OpenBaoReading = { state, at, since, alerting };
  g.__afkOpenBaoWatch = reading;
  if (prior && prior.state !== state) {
    if (state === "ok") log.info("openbao-watch", `OpenBao at ${config.addr} is unsealed again`);
    else log.error("openbao-watch", `OpenBao at ${config.addr} is ${state}`);
  } else if (!prior && state !== "ok") log.error("openbao-watch", `OpenBao at ${config.addr} is ${state}`);
  if (alerting !== (prior?.alerting ?? false) || (alerting && prior?.state !== state)) nudge();
  if (state === "ok") {
    const waiters = g.__afkOpenBaoOkWaiters ?? [];
    g.__afkOpenBaoOkWaiters = [];
    for (const fn of waiters) {
      try {
        fn();
      } catch (e) {
        log.error("openbao-watch", "a wait on OpenBao failed", e);
      }
    }
  }
  return reading;
}

/** The Inbox's alert for an outage past the minute; null otherwise. */
export function openBaoAlert(reading: OpenBaoReading | null = openBaoReading(), config = openBaoConfig()): InboxItem | null {
  if (!reading || !reading.alerting || reading.state === "ok") return null;
  const sealed = reading.state === "sealed";
  const where = config?.addr ?? "OpenBao";
  const todo = sealed
    ? `It unseals itself, so a seal that holds means it cannot reach the key for its seal. See "OpenBao" in afk's documents.`
    : `See "OpenBao" in afk's documents.`;
  return {
    key: "alert:openbao",
    kind: "alert",
    ref: null,
    title: sealed ? "OpenBao is sealed" : "OpenBao is unreachable",
    product: null,
    client: null,
    from: { lead: "afk", trail: null },
    subject: sealed ? "OpenBao sealed" : "OpenBao unreachable",
    snippet: sealed
      ? "No session can start until it is unsealed."
      : "No session can start until afk can reach it.",
    count: 1,
    at: reading.since,
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: {
      id: "openbao",
      body: [
        `OpenBao at ${where} has been ${reading.state} for over a minute. Every session signs in to it as it starts, so no session can start or be woken, the ops manager included, until it is back. The board still serves.`,
        todo,
        `This leaves the Inbox once OpenBao answers unsealed, and the role wakes that failed meanwhile start again then.`,
      ],
    },
  };
}

/**
 * One tick: `openbao.json` read again through `node:fs/promises`, so a file
 * the other replica wrote while it led reaches `openBaoConfig` within a
 * period (AFK-14248), then a reading. A file that can't be read keeps the
 * config before it, and the reading goes ahead on that.
 */
export async function openBaoWatchTick(): Promise<OpenBaoReading | null> {
  try {
    await loadOpenBaoConfig();
  } catch (e) {
    log.error("openbao-watch", "openbao.json could not be read again; the config read before stands", e);
  }
  return readOpenBao();
}

/** The watch's clock: a reading now, then every {@link OPENBAO_WATCH_MS}. One at a time, since a probe can take its 10 s timeout. */
export const openBaoWatchClock: ClockSpec = {
  name: "OpenBao watch",
  everyMs: OPENBAO_WATCH_MS,
  first: "now",
  enabled: () => !process.env.VITEST && openBaoConfig() !== null,
  tick: () => openBaoWatchTick(),
};
