import { readArchitecture } from "./architecture";
import { acceptedArchitecture } from "./architecture-accepted";
import type { ClockSpec } from "./clock";
import type { Product } from "./domain/products";
import { log } from "./log";
import { opsHeard, roleTeller, type OpsTell } from "./ops-tell";
import { adoptedVersion, STARTERS, type Starter } from "./starter-texts";
import { getDoc, policyDocsFor } from "./store/bound/docs";
import { listProducts } from "./store/bound/products";
import { deleteSetting, getSetting, setSettingQuietly } from "./store/bound/settings";
import { withStamp } from "./told-stamp";
import { starterWaveTask, type StarterWave, type StarterWaveSection } from "./wakes";

/**
 * The retrofit wave (AFK-3338, P7 of AFK-3284's plan): a starter text newer
 * than the version a product's Verification standard adopted wakes that
 * product's tech lead with it, and with what changed, so the tech lead
 * adapts the section and brings existing code in line file by file. Adopting
 * a text's first version is every product's first wave.
 *
 * A product's wave waits for three things: its tech lead on, a Verification
 * standard to write the sections into (a first pass drafts one,
 * `FIRST_STANDARD_PASS_TASK`), and its architect's accepted views marking
 * its edges, an Edge column in their tables (Decided 10; AFK-3284's answer
 * of 9 Nov 2026), since the Test shape section links them.
 *
 * Told once for each set of afk's versions: the stamp is the versions told,
 * so a raised version tells again with whatever is then behind. A refusal
 * stamps nothing and the next tick tries again; a session that never comes
 * up puts the stamp back, here or at a restart's boot (AFK-5305). A start
 * that failed here holds the next try off for longer each time, to a day
 * (`retryGapMs`, rule 2.35), until a wake comes up.
 */

/** An hour: a version lands with an install, and nobody waits on the wave by the minute. */
export const STARTER_WAVE_MS = 60 * 60 * 1000;

/** The setting holding the versions last told to a product's tech lead. */
export const waveToldKey = (productId: string) => `starter_wave_told:${productId}`;

/** The setting holding a product's failed starts since its last wake came up: `<count> <ISO of the last>`. */
export const waveFailedKey = (productId: string) => `starter_wave_failed:${productId}`;

/** After a failed start, the next try waits an hour, doubling with each failure, to a day at most (rule 2.35). */
export function retryGapMs(failures: number): number {
  return Math.min(STARTER_WAVE_MS * 2 ** Math.max(0, failures - 1), 24 * STARTER_WAVE_MS);
}

/** Whether a product's failed starts hold its next try at `now`. */
function backingOff(failed: string | null, now: Date): boolean {
  if (!failed) return false;
  const [count, at] = failed.split(" ");
  return now.getTime() < Date.parse(at) + retryGapMs(Number(count));
}

/** afk's versions as one stamp: every starter, so a raise of any one tells again. */
export function versionsStamp(starters: readonly { title: string; version: number }[]): string {
  return starters
    .map((s) => `${s.title} ${s.version}`)
    .sort()
    .join("; ");
}

/** What the wave reads of the world, which the suite stands in for. */
export interface StarterWaveWorld {
  products: () => Promise<Product[]>;
  /** The product's Verification standard, accepted or not, or null. */
  standardOf: (productId: string) => Promise<{ id: string; content: string } | null>;
  /** Its accepted Architecture, or null. */
  architectureOf: (productId: string) => Promise<{ id: string; content: string } | null>;
  starters: () => readonly { starter: Starter; version: number; text: string }[];
  getSetting: (key: string) => Promise<string | null>;
  setSetting: (key: string, value: string) => Promise<void>;
  deleteSetting: (key: string) => Promise<void>;
  tell: OpsTell;
}

/** Why a product's tech lead isn't woken now, or the wave it is due. */
export type WaveReading = { waits: "tech lead off" | "no standard" | "views not accepted" | "edges unmarked" | "adopted" } | { wave: StarterWave; stamp: string };

/** What a product's wave would say now, with no stamp read. */
export async function readWave(product: Product, world: StarterWaveWorld): Promise<WaveReading> {
  if (!product.rolesOn.includes("tech_lead")) return { waits: "tech lead off" };
  const standard = await world.standardOf(product.id);
  if (!standard) return { waits: "no standard" };
  const architecture = await world.architectureOf(product.id);
  if (!architecture) return { waits: "views not accepted" };
  if (!readArchitecture(architecture.content).edgeColumn) return { waits: "edges unmarked" };
  const starters = world.starters();
  const sections: StarterWaveSection[] = [];
  for (const { starter, version, text } of starters) {
    const from = adoptedVersion(standard.content, starter.title);
    if (from !== null && from >= version) continue;
    const changes: string[] = [];
    if (from !== null) for (let v = from + 1; v <= version; v++) changes.push(starter.changes[v] ?? "changed (no line on what).");
    sections.push({ title: starter.title, from, to: version, text, changes });
  }
  if (sections.length === 0) return { waits: "adopted" };
  return {
    wave: { product: { id: product.id, name: product.name }, standard: { docId: standard.id }, architecture: { docId: architecture.id }, sections },
    stamp: versionsStamp(starters.map((s) => ({ title: s.starter.title, version: s.version }))),
  };
}

/**
 * Tell one product's tech lead its wave, where one is due and these
 * versions weren't told before. Whether it was told or woken.
 */
export async function tellWave(product: Product, world: StarterWaveWorld, now: Date = new Date()): Promise<boolean> {
  const first = await readWave(product, world);
  if (!("wave" in first)) return false;
  const key = waveToldKey(product.id);
  const failedKey = waveFailedKey(product.id);
  if ((await world.getSetting(key)) === first.stamp) return false;
  const failed = await world.getSetting(failedKey);
  if (backingOff(failed, now)) return false;
  let heard = false;
  await world.tell(
    product.id,
    { key: "starter-wave", label: "Starter wave", scheduled: true, waitsForMoney: true },
    async () => {
      // Read again as the words go: a run held for a turn end says what stands then.
      const now = await readWave(product, world);
      if (!("wave" in now) || (await world.getSetting(key)) === now.stamp) return null;
      return {
        message: starterWaveTask(now.wave),
        event: withStamp("starter_wave", { sections: now.wave.sections.map(({ title, from, to }) => ({ title, from, to })) }, { kind: "setting", key, value: now.stamp }),
      };
    },
    async (r) => {
      if ("refused" in r && r.refused === "start-failed") {
        if ((await world.getSetting(key)) === first.stamp) await world.deleteSetting(key);
        const count = Number((failed ?? "0").split(" ")[0]) + 1;
        await world.setSetting(failedKey, `${count} ${now.toISOString()}`);
        log.warn("starter-wave", `${product.slug}: the tech lead woken for its wave never came up (${count} in a row); next try in ${retryGapMs(count) / STARTER_WAVE_MS} h`);
        return;
      }
      if (!opsHeard(r)) return;
      heard = true;
      if (failed) await world.deleteSetting(failedKey);
      log.info("starter-wave", `${product.slug}: ${"told" in r ? `told the live tech_lead ${r.told}` : `woke tech_lead ${r.woke ?? "(quietly)"}`} of ${first.stamp}`);
      await world.setSetting(key, first.stamp);
    },
  );
  return heard;
}

/** One tick: each active product's wave, each wrapped so one failing never stops the rest. */
export async function sweepStarterWaves(world: StarterWaveWorld = platformWorld, now: Date = new Date()): Promise<number> {
  let told = 0;
  for (const product of await world.products()) {
    try {
      if (await tellWave(product, world, now)) told++;
    } catch (e) {
      log.error("starter-wave", `${product.slug}'s wave failed`, e);
    }
  }
  return told;
}

/** Read once a process: a version changes only with an install, which restarts the server, so no tick reads the disk. */
let startersRead: { starter: Starter; version: number; text: string }[] | undefined;

const platformWorld: StarterWaveWorld = {
  products: async () => await listProducts("active"),
  standardOf: async (productId) => {
    const meta = (await policyDocsFor(productId)).find((d) => d.title.toLowerCase() === "verification standard");
    const doc = meta ? await getDoc(meta.id) : null;
    return doc ? { id: doc.id, content: doc.content } : null;
  },
  architectureOf: acceptedArchitecture,
  starters: () => (startersRead ??= STARTERS.map((starter) => ({ starter, ...starter.read() }))),
  getSetting,
  setSetting: setSettingQuietly,
  deleteSetting,
  tell: roleTeller("tech_lead"),
};

export const starterWaveClock: ClockSpec = {
  name: "starter wave",
  everyMs: STARTER_WAVE_MS,
  tick: async (now) => await sweepStarterWaves(platformWorld, now),
};
