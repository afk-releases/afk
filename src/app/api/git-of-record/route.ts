import { NextResponse } from "next/server";
import { listProducts } from "@/lib/store/bound/products";
import { listAllConnections, listUses } from "@/lib/store/bound/connections";
import type { LandUseRow } from "@/lib/store/connections";
import { listClients } from "@/lib/store/bound/clients";
import {
  checksInstalls,
  githubRepoOf,
  gitOfRecordOwners,
  installations,
  installationsElsewhere,
  installationsReadAt,
  keptInstallations,
  publicApp,
  publishedRepos,
  publishReachOf,
  reachOf,
  readAppReady,
  recordRoute,
  type AppLand,
} from "@/lib/git-of-record";
import { appRoutesOf } from "@/lib/connections/app-routes";
import { startAppMove } from "@/lib/connections/app-move";
import { optInThroughUses } from "@/lib/connections/app-claims";
import { ConnectionRefused } from "@/lib/connections/types";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

/**
 * afk's GitHub App (AFK-649, ADR 0057), for Settings › All clients › Apps
 * and integrations and for the rulesets script: the App without its key or
 * client secret, each installation with the client that holds it
 * (AFK-9812), and the route each product repo on GitHub lands by. A look
 * answers from the App's installations as the server last read them, of
 * any age, and reads them again off the look where that reading is past its
 * five minutes (AFK-5336); it waits on GitHub only where the server holds no
 * reading yet. `?refresh=1`, the card's look as its tab comes back, starts a
 * fresh reading off the look, and `refreshing` says one is in flight, so the
 * card looks again once it lands. `readAt` is when the reading was taken,
 * null where none is held, so the card can say its age. `?fresh=1`, the
 * rulesets script's, waits for GitHub's own answer. Each repo says whether
 * an installation its client holds reaches it, whether a land use names it
 * (`listed`), its route, and the route it would take once one does.
 * `published` lists each repo a `publish` target names (AFK-1652): main
 * reaches it only by that delivery, and the rulesets script locks its main
 * to the App too. The look starts the move of the installations off the
 * request (`startAppMove`), and reads what is stored.
 */
export const GET = readRoute(async (req: Request) => {
  startAppMove();
  const app = await readAppReady();
  const params = new URL(req.url).searchParams;
  let error: string | null = null;
  let refreshing = false;
  let readAt: number | null = null;
  let installs: Awaited<ReturnType<typeof installations>> = [];
  let elsewhere: ReturnType<typeof installationsElsewhere> = [];
  if (app && params.get("fresh") === "1") {
    installs = await installations({ app, fresh: true }).catch((e: Error) => {
      error = e.message;
      return [];
    });
    readAt = installationsReadAt();
    elsewhere = installationsElsewhere();
  } else if (app) {
    const look = await keptInstallations({ app, refresh: params.get("refresh") === "1" }).catch((e: Error) => {
      error = e.message;
      return null;
    });
    if (look) ({ installs, elsewhere, error, refreshing, at: readAt } = look);
  }
  // Every connection and use in two reads, whatever the board's size (Verification standard 2.7), grouped by product below.
  const [conns, clients, uses] = await Promise.all([listAllConnections(), listClients(), listUses(null)]);
  const byId = new Map(conns.map((c) => [c.id, c]));
  const landUses = uses.flatMap((u): LandUseRow[] => {
    const c = byId.get(u.connectionId);
    return c && c.tool === "github-app" && u.purpose === "land" ? [{ useId: u.id, purpose: "land", productId: u.productId, scope: u.scope, connection: c }] : [];
  });
  const clientName = new Map(clients.map((c) => [c.id, c.name]));
  // Which client holds each installation (AFK-9812), by its connection.
  const holder = new Map(conns.filter((c) => c.tool === "github-app" && c.installationId !== null).map((c) => [c.installationId!, c.clientId]));
  const repos = [];
  for (const { product, repo: r, github } of await githubRepos()) {
    const lands: AppLand[] = appRoutesOf(
      landUses.filter((u) => u.connection.clientId === product.clientId && (u.productId === null || u.productId === product.id)),
      "",
    );
    const held = installs.filter((i) => holder.get(i.id) === product.clientId);
    const gr = githubRepoOf(r.remoteUrl)!;
    // The land use it would take: one more repo on the client's installation on its owner.
    const inst = held.find((i) => i.owner.toLowerCase() === gr.owner.toLowerCase());
    const listed = lands.some((l) => l.owner.toLowerCase() === gr.owner.toLowerCase() && l.repos.includes(gr.repo.toLowerCase()));
    const ifListed: AppLand[] = inst ? [...lands, { installationId: inst.id, owner: inst.owner, repos: [gr.repo.toLowerCase()] }] : lands;
    repos.push({
      product: product.name,
      productSlug: product.slug,
      repo: r.name,
      github,
      reached: !!reachOf(r.remoteUrl, held),
      optedIn: listed,
      listed,
      route: recordRoute(r, installs, lands),
      routeIfOptedIn: recordRoute(r, installs, ifListed),
    });
  }
  const declared = await publishedRepos();
  const named = await gitOfRecordOwners();
  const published = declared.map((p) => ({ ...p, reached: !!publishReachOf(p.github, declared.map((d) => d.github), installs) }));
  const client = (id: number) => {
    const c = holder.get(id);
    return c ? { id: c, name: clientName.get(c) ?? c } : null;
  };
  return NextResponse.json({
    app: app ? publicApp(app) : null,
    installUrl: app ? `https://github.com/apps/${app.slug}/installations/new` : null,
    // Whether a client's Admin can claim an installation through GitHub's checked flow (AFK-9812).
    checksInstalls: checksInstalls(app),
    owners: [
      ...named.map((owner) => {
        const inst = installs.find((i) => i.owner === owner);
        if (inst) return { owner, installed: true, id: inst.id, selection: inst.selection, repos: inst.repos.length, names: inst.repos.map((r) => `${inst.owner}/${r}`).sort(), client: client(inst.id) };
        // An installation given since the reading listed it elsewhere (AFK-12686) stays on its row as listed there until a fresh reading lists its repos.
        const given = elsewhere.find((e) => e.owner.toLowerCase() === owner.toLowerCase() && client(e.id));
        return given ? { owner, installed: true, id: given.id, selection: given.selection, named: false, client: client(given.id) } : { owner, installed: false };
      }),
      // Where the App is installed but no product names the owner (AFK-8605):
      // no count, since afk mints no token there.
      // Split against the owners as the reading found them, so an owner a
      // product has named since shows once, under its name.
      ...elsewhere
        .filter((e) => !named.some((o) => o.toLowerCase() === e.owner.toLowerCase()))
        .sort((a, b) => a.owner.localeCompare(b.owner))
        .map((e) => ({ owner: e.owner, installed: true, id: e.id, selection: e.selection, named: false, client: client(e.id) })),
    ],
    repos,
    published,
    // The clients an installation may be given to (AFK-9812).
    clients: clients.map((c) => ({ id: c.id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name)),
    error,
    refreshing,
    readAt: readAt === null ? null : new Date(readAt).toISOString(),
  });
});

/** Every active product's live repo on GitHub, with its `owner/repo`. */
async function githubRepos() {
  return (await listProducts())
    .filter((p) => p.status === "active")
    .flatMap((product) =>
      product.repos.flatMap((repo) => {
        const gr = githubRepoOf(repo.remoteUrl);
        return gr ? [{ product, repo, github: `${gr.owner}/${gr.repo}` }] : [];
      }),
    );
}

/**
 * Opt repos in to landing through afk's App (AFK-649): `{ "repos":
 * ["owner/repo", …] }`. The rulesets script calls it for the repos its
 * `--only … --apply` names, before it locks their main, so a product's
 * briefings move with its rulesets. Each becomes a land use of its client's
 * installation on the owner (AFK-9812). Only ever adds,
 * as the rulesets only ever widen: a repo whose main is locked to the App
 * must keep landing through it. Refuses a repo no product holds, and one
 * whose client holds no installation on its owner.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { repos?: unknown };
  const wanted = Array.isArray(body.repos) ? body.repos.filter((x): x is string => typeof x === "string") : [];
  if (wanted.length === 0) return NextResponse.json({ error: "Name the repos to opt in, as owner/repo." }, { status: 400 });
  const known = new Map((await githubRepos()).map((r) => [r.github.toLowerCase(), r.github]));
  const unknown = wanted.filter((w) => !known.has(w.toLowerCase()));
  if (unknown.length > 0) {
    return NextResponse.json({ error: `No product holds ${unknown.join(", ")}.` }, { status: 400 });
  }
  try {
    await optInThroughUses(wanted.map((w) => known.get(w.toLowerCase())!));
  } catch (e) {
    if (e instanceof ConnectionRefused) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
  const optedIn = wanted.map((w) => known.get(w.toLowerCase())!);
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, "all", "git-of-record", { optedIn });
  return NextResponse.json({ optedIn: [...new Set(optedIn.map((w) => w.toLowerCase()))].sort() });
}
