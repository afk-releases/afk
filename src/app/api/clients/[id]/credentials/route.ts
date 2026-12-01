import { NextResponse } from "next/server";
import path from "node:path";
import { getClient } from "@/lib/store/bound/clients";
import { createChangingCredential, endCredentialChange, removeCredential, listClientCredentials } from "@/lib/store/bound/credentials";
import { addCredential, readEnvVar, readPastedCredential } from "@/lib/credential-files";
import { OpenBaoError } from "@/lib/openbao";
import { readCredentialJobs, toCredentialViews } from "@/lib/credential-view";
import { CREDENTIALS_DIR } from "@/lib/repo-path";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * This client's credentials (AFK-607), for its page: the product route's
 * answer one altitude up. Each reaches its jobs on every product the client
 * owns. Never the file's contents, and never its path.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!await getClient(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ credentials: await toCredentialViews(await listClientCredentials(id)) });
});

/**
 * Add a client's credential, as a product's is added. Its file goes under
 * `clients/<client-slug>/`. A variable one of the client's products already
 * gives to one of these jobs is refused, naming that product, and takes its
 * file with it.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const client = await getClient(id);
  if (!client) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));

  const named = readEnvVar(body.envVar);
  if ("error" in named) return NextResponse.json({ error: named.error }, { status: 400 });
  const jobs = readCredentialJobs(body.jobs);
  if ("error" in jobs) return NextResponse.json({ error: jobs.error }, { status: 400 });
  const pasted = readPastedCredential(body.content);
  if ("error" in pasted) return NextResponse.json({ error: pasted.error }, { status: 400 });

  try {
    await addCredential({
      owner: { clientId: id },
      ownerName: client.name,
      envVar: named.envVar,
      jobs: jobs.jobs,
      content: pasted.content,
      dir: path.join(/*turbopackIgnore: true*/ CREDENTIALS_DIR, "clients"),
      create: (filePath, change) => createChangingCredential({ owner: { clientId: id }, envVar: named.envVar, jobs: jobs.jobs, filePath }, change),
      remove: removeCredential,
      end: endCredentialChange,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 409 });
  }
  // Who changed it (AFK-1036): the variable and its jobs, never the contents.
  await noteSettingWrite(req, `client:${id}`, "client.credential.add", { envVar: named.envVar, jobs: jobs.jobs });
  return NextResponse.json({ credentials: await toCredentialViews(await listClientCredentials(id)) }, { status: 201 });
}
