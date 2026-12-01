import { NextResponse } from "next/server";
import { createChangingCredential, endCredentialChange, removeCredential, listClientCredentials, listCredentials } from "@/lib/store/bound/credentials";
import { getProduct } from "@/lib/store/bound/products";
import { addCredential, readEnvVar, readPastedCredential } from "@/lib/credential-files";
import { OpenBaoError } from "@/lib/openbao";
import { readCredentialJobs, readCredentialTodos, toCredentialViews } from "@/lib/credential-view";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * This product's credentials (AFK-438), for its Overview: each one's
 * variable, the jobs it reaches and when its file was written, and beside
 * them its client's (AFK-607), which reach its sessions too and are changed
 * on the client's page. Never the file's contents, and never its path.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({
    credentials: await toCredentialViews(await listCredentials(id)),
    client: await toCredentialViews(await listClientCredentials(product.clientId)),
  });
}, { memo: true });

/**
 * Add a credential: a variable, the jobs it reaches, the todos whose Dos
 * alone it reaches where it names any (AFK-1780), and the file's pasted
 * contents. The file is written at mode 600 (or into OpenBao, AFK-643) and never sent back. A row that
 * cannot be written (a variable already given to one of those jobs) takes
 * its file with it, so a refused add leaves nothing on disk.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));

  const named = readEnvVar(body.envVar);
  if ("error" in named) return NextResponse.json({ error: named.error }, { status: 400 });
  const jobs = readCredentialJobs(body.jobs);
  if ("error" in jobs) return NextResponse.json({ error: jobs.error }, { status: 400 });
  const todos = readCredentialTodos(body.todos);
  if ("error" in todos) return NextResponse.json({ error: todos.error }, { status: 400 });
  const pasted = readPastedCredential(body.content);
  if ("error" in pasted) return NextResponse.json({ error: pasted.error }, { status: 400 });

  try {
    await addCredential({
      owner: { productId: id },
      ownerName: product.slug,
      envVar: named.envVar,
      jobs: jobs.jobs,
      content: pasted.content,
      create: (filePath, change) => createChangingCredential({ owner: { productId: id }, envVar: named.envVar, jobs: jobs.jobs, filePath, todos: todos.todos }, change),
      remove: removeCredential,
      end: endCredentialChange,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 409 });
  }
  // Who changed it (AFK-1036): the variable and its jobs, never the contents.
  await noteSettingWrite(req, `product:${id}`, "product.credential.add", {
    envVar: named.envVar,
    jobs: jobs.jobs,
    todos: todos.todos.length > 0 ? todos.todos : undefined,
  });
  return NextResponse.json({ credentials: await toCredentialViews(await listCredentials(id)) }, { status: 201 });
}
