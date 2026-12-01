import { NextResponse } from "next/server";
import { publicReaderApp, readReaderAppReady } from "@/lib/connections/github-reader";
import { listClients } from "@/lib/store/bound/clients";
import { listAllConnections } from "@/lib/store/bound/connections";
import { readerRepoCount } from "@/lib/connections/reader-counts";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/**
 * afk's reader App on GitHub (AFK-2650), for Settings › All clients › Apps
 * and integrations: never its key nor its client secret, and each
 * installation a client bound, with that client and how many repos GitHub
 * listed for it when it was bound (AFK-9812), read from the client's
 * connections, so the look asks GitHub nothing, and the count kept off the
 * look (`reader-counts.ts`), so it reads no key either.
 */
export const GET = readRoute(async () => {
  const app = await readReaderAppReady();
  if (!app) return NextResponse.json({ app: null, installations: [] });
  const [conns, clients] = await Promise.all([listAllConnections(), listClients()]);
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const byInstallation = new Map<number, { owner: string; repos: number | null; client: { id: string; name: string } }>();
  for (const c of conns) {
    if ((c.tool !== "github" && c.tool !== "github-issues") || c.installationId === null || byInstallation.has(c.installationId)) continue;
    // The repos the binding kept, a count alone, as read off the look; until then it reads as chosen repos.
    const repos = readerRepoCount(c.credentialRef);
    byInstallation.set(c.installationId, { owner: c.reach, repos, client: { id: c.clientId, name: names.get(c.clientId) ?? c.clientId } });
  }
  const installations = [...byInstallation.values()].sort((a, b) => a.owner.localeCompare(b.owner));
  return NextResponse.json({ app: publicReaderApp(app), installations });
});
