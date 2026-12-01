/**
 * Room on a repo's train of landings (AFK-4435, plan 077fa2fd part A).
 *
 * Where a repo's checks run in a cell, the lander adds the next landing to
 * the train whenever the checks place has room for it, rather than up to a
 * number: a `depth:` the repo declares is only a ceiling. Room is read from
 * the train's own check pods, as their cell says each stands:
 *
 * - A landing joins only while every landing on the train has asked its
 *   cell for its pods and heard where each stands, no pod of the train wants
 *   room, and no pod of the train fell back to the cell's own pool. A pod
 *   waiting for a node the autoscaler is making doesn't want room.
 * - A landing's pods are made only once every pod of the landings ahead of
 *   it is placed, so an earlier landing's pods are always placed first.
 * - Only the head's pods fall back to the cell's pool, their five minutes
 *   counted from when it became the head, and only time with no landing
 *   ahead counts toward a check's deadlines for room.
 *
 * An agent that says nothing of where a pod stands leaves its landing's room
 * unknown, so nothing joins behind it: the train stays one landing deep.
 */

/**
 * Where one of a landing's check pods stands. `unasked`: it will run, and
 * hasn't been asked of its cell yet. `asked`: its cell has it, and hasn't
 * said where it stands. `node`: Pending for a node the cluster's autoscaler
 * is adding. `room`: Pending on the checks pool for room the pool can't
 * make. `quota`: refused by the checks namespace's quota, and asking again.
 * `placed`: on a node. `ended`.
 */
export type PodRoom = "unasked" | "asked" | "node" | "room" | "quota" | "placed" | "ended";

/** What a landing on the train holds of its room. */
export interface RoomCar {
  /** Each of its check pods, by its check (and shard), as its cell last said. */
  pods: Map<string, PodRoom>;
  /** Whether its checks are asked: until then, what room it needs is unknown. */
  checking: boolean;
  /** When it became the train's head, null while a landing is ahead of it. */
  headAt: number | null;
  /** Whether a pod of it fell back to the cell's own pool. */
  fellBack: boolean;
  /** What hears it become the head. */
  heads: Set<(at: number) => void>;
}

/** A landing's room as it joins the train: nothing asked, not the head. */
export function freshRoom(): RoomCar {
  return { pods: new Map(), checking: false, headAt: null, fellBack: false, heads: new Set() };
}

/** Its room forgotten, as it rebases to be checked again: it asks for every pod afresh. */
export function resetRoom(car: RoomCar): void {
  car.pods.clear();
  car.checking = false;
  car.fellBack = false;
}

/** A pod that wants room: Pending for room the checks pool can't make, or refused by the quota. */
export const wantsRoom = (p: PodRoom) => p === "room" || p === "quota";

/** Whether a landing's room is known: its pods asked, each said to stand somewhere. */
const known = (car: RoomCar) => car.checking && ![...car.pods.values()].some((p) => p === "unasked" || p === "asked");

/** Whether every pod of a landing is placed, or has ended. */
export const placed = (car: RoomCar) => car.checking && [...car.pods.values()].every((p) => p === "placed" || p === "ended");

/**
 * Whether another landing may join the train: always onto an empty one;
 * otherwise only below `ceiling` (a declared `depth:`, else the most the
 * lander checks at once), while every landing on it has its room known, no
 * pod wants room and none fell back.
 */
export function joins(cars: readonly RoomCar[], ceiling: number): boolean {
  if (cars.length === 0) return true;
  if (cars.length >= ceiling) return false;
  return cars.every((c) => !c.fellBack && known(c) && ![...c.pods.values()].some(wantsRoom));
}

/**
 * Whether a train waits only for a node its pool is adding (AFK-4037's rule
 * 3, AFK-7973): a pod of it is Pending for one, and none wants room. While
 * it does, none of its landings holds a new Do back.
 */
export function growing(cars: readonly RoomCar[]): boolean {
  const pods = cars.flatMap((c) => [...c.pods.values()]);
  return pods.includes("node") && !pods.some(wantsRoom);
}

/** Whether every pod of the landings ahead of `car` is placed, so its own may be made. */
export function placedAhead(cars: readonly RoomCar[], car: RoomCar): boolean {
  const at = cars.indexOf(car);
  return cars.slice(0, at < 0 ? cars.length : at).every(placed);
}

/** Its landing is the head now, where it wasn't: stamped once, and told to whatever listens. */
export function becameHead(car: RoomCar, now = Date.now()): void {
  if (car.headAt !== null) return;
  car.headAt = now;
  for (const fn of [...car.heads]) fn(now);
}

/** What a landing's checks in a cell hold of its place on the train. */
export interface TrainSeat {
  /** Its checks are asked: each of these pods will run, none asked yet. */
  checking(pods: readonly string[]): void;
  /** Whether a pod of the landings ahead isn't placed yet, so this landing's wait. */
  waitsAhead(): boolean;
  /** Until this landing's pods may be made: every pod of the landings ahead is placed. */
  turn(signal?: AbortSignal): Promise<void>;
  /** Where one of its pods stands, as its cell or its quota said. */
  pod(name: string, room: PodRoom): void;
  /** One of its pods fell back to the cell's own pool. */
  fellBack(): void;
  /** When its landing became the head, or null while a landing is ahead of it. */
  headAt(): number | null;
  /** Hears its landing become the head; the return stops it. */
  onHead(fn: (at: number) => void): () => void;
  /** Its place on the train, 0 for the head: what orders its asks again for room. */
  place(): number;
}

/** A train as the seat reads it: its landings in order, and how it says and hears that one changed. */
export interface RoomTrain<C extends RoomCar> {
  cars: C[];
  moved(): void;
  change(): Promise<void>;
}

/** The seat of one landing on its train. */
export function seatOf<C extends RoomCar>(train: RoomTrain<C>, car: C): TrainSeat {
  const set = (name: string, room: PodRoom) => {
    // A pod's end is final: a late word from its cell never brings it back.
    if (car.pods.get(name) === "ended" || car.pods.get(name) === room) return;
    car.pods.set(name, room);
    train.moved();
  };
  return {
    checking(pods) {
      for (const p of pods) car.pods.set(p, "unasked");
      car.checking = true;
      train.moved();
    },
    waitsAhead: () => !placedAhead(train.cars, car),
    async turn(signal) {
      while (!placedAhead(train.cars, car) && !signal?.aborted) {
        const next = train.change();
        if (signal) await Promise.race([next, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
        else await next;
      }
    },
    pod: set,
    fellBack() {
      if (car.fellBack) return;
      car.fellBack = true;
      train.moved();
    },
    headAt: () => car.headAt,
    onHead(fn) {
      car.heads.add(fn);
      return () => car.heads.delete(fn);
    },
    place: () => Math.max(0, train.cars.indexOf(car)),
  };
}
