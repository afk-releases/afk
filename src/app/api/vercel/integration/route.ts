import { NextResponse } from "next/server";
import { installationToken, readVercelInstallations, readVercelInstallationsBehind, vercelReadBehind, vercelReading } from "@/lib/connections/vercel-binding";
import {
  publicVercelIntegration,
  readVercelIntegrationReady,
  suggestedVercelSlug,
  VERCEL_CONSOLE_URL,
  VERCEL_READ_MS,
  VERCEL_SCOPES,
  VERCEL_SLUG,
  vercelCallbackUrl,
  writeVercelIntegration,
} from "@/lib/connections/vercel-integration";
import { OpenBaoError } from "@/lib/openbao";
import { noteSettingWrite } from "@/lib/people";
import { listClients } from "@/lib/store/bound/clients";
import { listVercelInstallations } from "@/lib/store/bound/vercel";
import type { VercelInstallationRow } from "@/lib/store/vercel";

export const dynamic = "force-dynamic";

/** How long the projects afk last read stand before a look reads Vercel again, and before a look that asks afresh does. */
const READ_MS = 5 * 60_000;
const FRESH_MS = 60_000;

/**
 * afk's integration on Vercel (AFK-6275), for All clients › Settings' Apps
 * and integrations card (AFK-9817): the integration without its client id or secret, what registering
 * it takes (the name and URL slug afk suggests, its redirect URL, its
 * scopes), and each Vercel team that installed it, with the client it serves
 * and its projects. The projects are read again through each installation's
 * token on afk's server where the last read is over five minutes old, behind
 * the answer, which shows the projects last read (AFK-7830); or, waited on,
 * where `?fresh=1` asks and the last read is over a minute old. A failed read
 * is stamped as a good one is, so it is asked again no sooner. The whole read
 * ends within `VERCEL_READ_MS` of the look, and a read that fails or runs
 * out of time keeps the projects last read and says why in `error`. The
 * answer says whether a read runs behind it (`reading`), when the oldest
 * team was last read (`readAt`) and when that reading passes its five
 * minutes (`staleAt`), so the card looks again and says the reading's age.
 */
export async function GET(req: Request) {
  try {
    return NextResponse.json(await view(req, new URL(req.url).searchParams.get("fresh") === "1"));
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
}

async function view(req: Request, fresh: boolean) {
  const integration = await readVercelIntegrationReady();
  let rows: VercelInstallationRow[] = await listVercelInstallations();
  const olderThanMs = fresh ? FRESH_MS : READ_MS;
  if (integration && rows.some((r) => !r.readAt || Date.now() - Date.parse(r.readAt) >= olderThanMs)) {
    const readToken = installationToken;
    if (fresh) {
      // After any read a look left running, so only what that left over a minute old is read again,
      // and both by one deadline taken as the look arrived.
      const by = Date.now() + VERCEL_READ_MS;
      await vercelReadBehind();
      rows = await readVercelInstallations(readToken, { olderThanMs, by });
    } else readVercelInstallationsBehind(readToken, { olderThanMs });
  }
  const oldest = rows.map((r) => r.readAt).reduce<string | null>((at, r) => (r && (!at || Date.parse(r) < Date.parse(at)) ? r : at), null);
  const names = new Map((await listClients()).map((c) => [c.id, c.name]));
  const callback = vercelCallbackUrl(req);
  return {
    integration: integration ? publicVercelIntegration(integration) : null,
    register: { slug: suggestedVercelSlug(new URL(callback).host), redirectUrl: callback, scopes: [...VERCEL_SCOPES], console: VERCEL_CONSOLE_URL },
    teams: rows.map((r) => ({ slug: r.teamSlug, clientId: r.clientId, client: names.get(r.clientId) ?? r.clientId, projects: r.projects.length })),
    error: rows.find((r) => r.readError)?.readError ?? null,
    reading: vercelReading(),
    readAt: oldest,
    staleAt: oldest ? new Date(Date.parse(oldest) + READ_MS).toISOString() : null,
  };
}

/**
 * Register it (AFK-6275): the URL slug, client id and client secret a
 * person pasted from Vercel's Integrations Console. They go from the
 * browser to afk's own secrets and through no session, and afk never shows
 * the id or the secret again. Saving again writes over them.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { slug?: unknown; clientId?: unknown; clientSecret?: unknown };
  const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
  if (!VERCEL_SLUG.test(slug)) return NextResponse.json({ error: "the URL slug is lower-case letters, digits and hyphens, as Vercel shows it" }, { status: 400 });
  if (!/^[A-Za-z0-9_-]{4,200}$/.test(clientId)) return NextResponse.json({ error: "paste the integration's Client ID, as Vercel shows it" }, { status: 400 });
  if (!clientSecret || clientSecret.length > 500 || /\s/.test(clientSecret)) return NextResponse.json({ error: "paste the integration's Client secret, as Vercel shows it" }, { status: 400 });
  try {
    await writeVercelIntegration({ slug, clientId, clientSecret, createdAt: new Date().toISOString() });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who changed it (AFK-1036): its slug, never its id or secret.
  await noteSettingWrite(req, "all", "vercel.integration.write", { slug });
  return NextResponse.json(await view(req, false), { status: 201 });
}
