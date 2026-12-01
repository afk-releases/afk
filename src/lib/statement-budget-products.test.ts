import { beforeAll, describe, it } from "vitest";
import { macPerson } from "./people";
import { GET as status } from "@/app/api/status/route";
import { localCell } from "./capacity";
import { GET as inbox } from "@/app/api/inbox/route";
import { GET as activity } from "@/app/api/activity/route";
import { GET as products } from "@/app/api/products/route";
import { GET as explorations } from "@/app/api/explorations/route";
import { GET as overview } from "@/app/api/overview/route";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { forgetPoolRates } from "./projection-pool-read";
import {
  addUnits,
  boardProduct,
  expectGrowth,
  measure,
  warmOverview,
  type BoardProduct,
  type Measure,
} from "./statement-budget";

/**
 * The cross-product routes' second axis (AFK-720): the board grows by
 * products, each carrying the same units, from P to 2P. A route that reads
 * one product at a time grows here where `statement-budget.test.ts`, whose
 * products are fixed, cannot see it. Its own file, because the routes read
 * the process's one store, and the other axis's board would be in this one.
 */
const P = 2;
const UNITS = 2;

type Path = {
  name: string;
  call: () => Promise<unknown>;
  growth: number;
  by?: string;
  /** What a poll would find already done, run before each measure and not counted. */
  warm?: () => Promise<void>;
};

const req = (url: string) => new Request(`http://x${url}`);
/** Overview's read (AFK-979, AFK-981), with This week kept: at All its rows are clients, at a client products. */
const overviewAt = (name: string, url: string, growth = 0, by?: string): Path => ({
  name,
  call: () => overview(req(url)),
  warm: () => warmOverview(() => overview(req(url))),
  growth,
  by,
});

const PATHS: Path[] = [
  // A Mac's one person is made at boot; its first read is not the read's (AFK-1040).
  // The local cell is made the first time anything asks (AFK-1188).
  {
    name: "/api/status",
    call: () => status(),
    growth: 0,
    warm: async () => {
      await macPerson();
      await localCell();
    },
  },
  // An amendment's approval is read once per item (the unit's amendment, AFK-2105).
  { name: "/api/inbox", call: () => inbox(), growth: 0 },
  // Each pooled subscription's rate is kept an hour whatever the products (AFK-3144): read cold at each size.
  { name: "/api/activity", call: () => activity(), growth: 0, warm: async () => forgetPoolRates() },
  { name: "/api/products", call: () => products(), growth: 0 },
  { name: "/api/explorations", call: () => explorations(new Request("http://x/api/explorations")), growth: 0 },
  // Needs you reads the chrome's Inbox summary, never the Inbox itself (AFK-2107).
  overviewAt("/api/overview", "/api/overview"),
  overviewAt("/api/overview?client=", `/api/overview?client=${PERSONAL_CLIENT_ID}`),
];

describe("statement budgets: the products grow", () => {
  const small = new Map<string, Measure>();
  const large = new Map<string, Measure>();

  beforeAll(async () => {
    const board: BoardProduct[] = [];
    const grow = async () => {
      for (let i = 0; i < P; i++) {
        const p = await boardProduct(`Budget ${board.length + 1}`);
        await addUnits(p, UNITS);
        board.push(p);
      }
    };
    await grow();
    for (const path of PATHS) {
      await path.warm?.();
      small.set(path.name, await measure(path.call));
    }
    await grow();
    for (const path of PATHS) {
      await path.warm?.();
      large.set(path.name, await measure(path.call));
    }
  }, 120_000);

  for (const path of PATHS) {
    it(`${path.name} makes as many statements at 2P products as at P`, () => {
      expectGrowth(path.name, small.get(path.name)!, large.get(path.name)!, path);
    });
  }
});
