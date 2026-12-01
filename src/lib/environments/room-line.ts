import type { RoomResources } from "../cells/types";
import { NO_RESOURCES, addResources } from "./room-resources";

/**
 * The line for room in a cell (AFK-5080): each copy or Do's environment
 * waiting for room takes a place, ordered by when its holder first asked,
 * and room that frees goes to the earliest. An ask is let in only where the
 * room left fits its need and every need ahead of it, so a fresh call never
 * takes room an older one waited for. A call that gave up waiting keeps its
 * place for `KEEP_PLACE_MS`, so its holder calling again at once picks up
 * where it was. A Do parked on `wait_for({ room })` keeps its place while
 * it is parked: the park sweep puts each parked holder back in its line every
 * minute (`keepParked`), at its first ask, and meets its wait once the room
 * fits it and every need ahead (`room-wait.ts`), whose revival it then has
 * `KEEP_PLACE_MS` to call again in. A place stands in the line while a call
 * of its holder waits or while its holder is parked there unmet; one that
 * does neither, a met Do whose revived pod has yet to call or a refused call
 * that hasn't come back, keeps its first ask but gives way to a call behind
 * it (`callAheadOf`, AFK-10768), so room it fitted doesn't sit idle while
 * nobody calls for it. The park sweep counts every place ahead but an
 * absent one it can tell has gone (`sweepAheadOf`, AFK-11645): one it met
 * on an earlier tick, or a refused call that hasn't come back for
 * `GONE_REFUSED_MS`. One met on this tick still counts, so one tick never
 * meets two waits with the same room.
 * The leader serves every call and runs
 * every clock, so its process keeps the line, as it keeps `underPoolLock`;
 * a parked place comes back at the sweep's next tick after a restart.
 */

/** How long a holder keeps its place once its call has stopped waiting. */
export const KEEP_PLACE_MS = 30 * 60_000;

/**
 * How long a place the park sweep met counts ahead of a parked wait, from
 * the `now` of the tick that met it: every wait a tick judges shares that
 * tick's `now`, however long its reads take, so the tick that met it still
 * counts it and the next, a minute on, doesn't.
 */
export const MET_COUNTS_MS = 30_000;

/** How long a refused call that hasn't come back counts ahead of a parked wait: a turn to call again or park. */
export const GONE_REFUSED_MS = 5 * 60_000;

interface Place {
  who: string;
  need: number;
  /** Its need by request (AFK-8179), where its cell judges one so. */
  local?: RoomResources;
  /** When its holder first asked. */
  since: number;
  /** How many of its calls are waiting now. */
  waiting: number;
  /** When its last call stopped waiting. */
  left: number;
  /** Whether its holder is parked on its turn, unmet (AFK-10768). */
  parked?: boolean;
  /** When the park sweep met its holder's wait, until its holder calls or parks again (AFK-11645). */
  metAt?: number;
}

const g = globalThis as unknown as { __afkRoomLines?: Map<string, Place[]> };
const lines = (g.__afkRoomLines ??= new Map<string, Place[]>());

function lineOf(cellId: string, now: number): Place[] {
  const line = (lines.get(cellId) ?? []).filter((p) => p.waiting > 0 || now - p.left < KEEP_PLACE_MS);
  if (line.length) lines.set(cellId, line);
  else lines.delete(cellId);
  return line;
}

/** Take `who`'s place in the cell's line, or pick up the one it kept; returns when it first asked. */
export function joinLine(cellId: string, who: string, need: number, now: number, local?: RoomResources): number {
  const line = lineOf(cellId, now);
  let place = line.find((p) => p.who === who);
  if (!place) {
    place = { who, need, since: now, waiting: 0, left: now };
    line.push(place);
    lines.set(cellId, line);
  }
  place.need = need;
  if (local) place.local = local;
  place.waiting++;
  delete place.metAt;
  return place.since;
}

function placesAhead(cellId: string, who: string, now: number): Place[] {
  const line = lineOf(cellId, now);
  const at = line.findIndex((p) => p.who === who);
  return at < 0 ? line : line.slice(0, at);
}

function sumOf(ahead: Place[]): { places: number; need: number; local: RoomResources } {
  return { places: ahead.length, need: ahead.reduce((n, p) => n + p.need, 0), local: ahead.reduce((n, p) => (p.local ? addResources(n, p.local) : n), NO_RESOURCES) };
}

/** What waits ahead of `who`: the places before its own, and their needs together, in disks and by request. */
export function aheadOf(cellId: string, who: string, now: number): { places: number; need: number; local: RoomResources } {
  return sumOf(placesAhead(cellId, who, now));
}

/**
 * What a waiting call of `who`'s waits behind (AFK-10768): only the places
 * ahead that stand, a call of their holder's waiting or their holder parked
 * unmet. A met or absent place keeps its first ask, and stands again once
 * its holder calls.
 */
export function callAheadOf(cellId: string, who: string, now: number): { places: number; need: number; local: RoomResources } {
  return sumOf(placesAhead(cellId, who, now).filter((p) => p.waiting > 0 || p.parked));
}

/**
 * What a parked wait of `who`'s waits behind as the park sweep judges it
 * (AFK-11645), `now` being the tick's: every place ahead but one met on an
 * earlier tick, `MET_COUNTS_MS` or more before it, or a refused call whose
 * holder hasn't called or parked again for `GONE_REFUSED_MS`. A place met
 * on this tick still counts, so its room isn't met twice.
 */
export function sweepAheadOf(cellId: string, who: string, now: number): { places: number; need: number; local: RoomResources } {
  const stands = (p: Place) => p.waiting > 0 || p.parked || (p.metAt !== undefined ? now - p.metAt < MET_COUNTS_MS : now - p.left < GONE_REFUSED_MS);
  return sumOf(placesAhead(cellId, who, now).filter(stands));
}

/** `who`'s call stops waiting: let in, it leaves the line; refused, it keeps its place for `KEEP_PLACE_MS`. */
export function leaveLine(cellId: string, who: string, admitted: boolean, now: number): void {
  const line = lines.get(cellId) ?? [];
  const place = line.find((p) => p.who === who);
  if (!place) return;
  place.waiting = Math.max(place.waiting - 1, 0);
  place.left = now;
  place.parked = false;
  if (admitted) {
    line.splice(line.indexOf(place), 1);
    if (!line.length) lines.delete(cellId);
  }
}

/** The place `who` holds in the cell's line, where it holds one: its need, and when it first asked. */
export function placeOf(cellId: string, who: string, now: number): { need: number; local?: RoomResources; since: number } | null {
  const place = lineOf(cellId, now).find((p) => p.who === who);
  return place ? { need: place.need, ...(place.local ? { local: place.local } : {}), since: place.since } : null;
}

/**
 * Keep each parked holder's place, as the store names them (AFK-5080): one
 * already in the line keeps it, with the earlier of its two first asks; one
 * the line lost to a restart is put back, ordered by its first ask; both
 * kept for `KEEP_PLACE_MS` from now, so a holder parked no longer goes once
 * the sweep stops naming it. Each stands while it is parked.
 */
export function keepParked(cellId: string, parked: { who: string; need: number; local?: RoomResources; since: number }[], now: number): void {
  const line = lineOf(cellId, now);
  for (const k of parked) {
    let place = line.find((p) => p.who === k.who);
    if (!place) {
      place = { who: k.who, need: k.need, ...(k.local ? { local: k.local } : {}), since: k.since, waiting: 0, left: now };
      line.push(place);
    }
    place.since = Math.min(place.since, k.since);
    place.left = Math.max(place.left, now);
    place.parked = true;
    delete place.metAt;
  }
  line.sort((a, b) => a.since - b.since);
  if (line.length) lines.set(cellId, line);
}

/** `who`'s parked wait is met (AFK-10768): its place gives way to a call behind it until its holder calls again, and to a parked wait behind it from the sweep's next tick (AFK-11645). */
export function metPlace(cellId: string, who: string, now: number): void {
  const place = lines.get(cellId)?.find((p) => p.who === who);
  if (!place) return;
  place.parked = false;
  place.metAt = now;
}

/** Forget every line: a test's fresh start. */
export function clearLines(): void {
  lines.clear();
}

const ORDINAL = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** What a refused call tells its holder of its place, and how to keep it. */
export function placeWords(placesAhead: number): string {
  const nth = ORDINAL[placesAhead] ?? `number ${placesAhead + 1}`;
  return `You are ${nth} in line for its room, and keep that place for ${KEEP_PLACE_MS / 60_000} minutes: call again now to go on waiting from it, or park on wait_for({ room: true }) to be revived when your turn comes`;
}

/** How long a holder has held its place in a cell, as a refusal names it: from the row's first deploy. */
export function heldFor(row: { createdAt?: string | null; startedAt?: string | null }, now: number): string | null {
  const at = Date.parse(row.createdAt ?? row.startedAt ?? "");
  if (!Number.isFinite(at) || at > now) return null;
  const min = Math.floor((now - at) / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min`;
}
