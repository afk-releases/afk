import { NextResponse } from "next/server";
import { askedPacking, changedPathsTar, offeredTree, treeArchive } from "@/lib/cells/checks";
import { agentCell, refused } from "@/lib/cells/http";
import { kitArchive } from "@/lib/cells/recording";

export const dynamic = "force-dynamic";

const TREE_TYPES = { tar: "application/x-tar", gzip: "application/gzip" } as const;

/**
 * A commit's tree, as a tar, for the cell it was offered to (AFK-812): the
 * candidate a check's pod checks, or another repo it mounts. Asked with
 * `?packed=gzip`, a commit's tree comes as that tar gzipped (AFK-13362),
 * which a cell agent that never asks doesn't get. The hub offers
 * a tree only to the cell that serves the product's client, for one task, so
 * a cell names nothing here but the token it was handed. A record run's
 * pod is offered afk's kit the same way (AFK-3519), and a check's pod its
 * landing's changed paths (AFK-3257).
 */
export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const { token } = await ctx.params;
  const tree = offeredTree(who.cellId, token);
  if (!tree) return refused(404, "no such tree is offered to this cell");
  if ("paths" in tree) return new Response(new Uint8Array(changedPathsTar(tree.paths)), { headers: { "content-type": "application/x-tar" } });
  if ("kitDir" in tree) return new Response(new Uint8Array(await kitArchive(tree.kitDir)), { headers: { "content-type": "application/x-tar" } });
  const packing = askedPacking(req.url);
  return new Response(treeArchive(tree.gitDir, tree.sha, packing), { headers: { "content-type": TREE_TYPES[packing] } });
}
