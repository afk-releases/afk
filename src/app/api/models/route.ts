import { NextResponse } from "next/server";
import { kiroCatalogueNote } from "@/lib/kiro-catalogue";
import { catalogueAccount } from "@/lib/model-catalogue";
import { listModels } from "@/lib/model-list";
import { readChain, resolveDials, type ModelScope } from "@/lib/model-dials";
import { readPools } from "@/lib/pool-read";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/**
 * The model catalogue for pre-session pickers, plus the defaults the
 * free-form composer seeds from. The catalogue comes straight from the CLI's
 * init handshake via a promptless throwaway query, memoised in-process and
 * fetched again behind the look once it is an hour old — so only a look that
 * finds none held (the leader warms it as it starts) pays a process spawn.
 * Each row carries its own effort support, which
 * is what decides whether the picker draws the dial at all.
 *
 * `default` and `defaultEffort` are the Explore rung's (AFK-149): the one
 * composer that reads this heads Explorations, and whatever is typed there
 * starts an exploration. They are resolved where it will start, named by
 * `?product=<id>` or `?client=<id>` (AFK-982), since the composer sends the
 * dial it shows. Retired ids come back as null rather than seeding the picker
 * with a model that cannot start. Every rung lives behind
 * `/api/settings/models`, which is the only place any of them is written.
 */
export const GET = readRoute(async (req?: Request) => {
  const params = req ? new URL(req.url).searchParams : new URLSearchParams();
  const scope: ModelScope = { productId: params.get("product"), clientId: params.get("client") };
  // One pool world names the catalogue's account and the scope's (AFK-4109),
  // and the chain validates against the catalogue fetched beside it.
  const world = readPools();
  const from = world.then(catalogueAccount);
  const catalogue = from.then(listModels);
  // The effort as the chain nominates it, unclamped: the composer's own
  // picker clamps it to whichever model ends up chosen there.
  const dials = resolveDials(await readChain(scope, { world, catalogue }), "explore");
  // `kiro` says the catalogue is a Kiro seat's, for the composer's words (AFK-8555).
  return NextResponse.json({ models: await catalogue, default: dials.model, defaultEffort: dials.nominated, kiro: kiroCatalogueNote(await from) });
});
