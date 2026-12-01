import { NextResponse } from "next/server";
import {
  claimCredentialChange,
  endCredentialChange,
  getCredential,
  listCredentials,
  markCredentialWritten,
  moveCredentialReach,
  removeCredential,
  settleCredentialReach,
} from "@/lib/store/bound/credentials";
import { narrowCredential, readPastedCredential, ReachMoved, removeCredentialRow, replaceCredentialContent } from "@/lib/credential-files";
import { readCredentialJobs, readCredentialTodos, toCredentialViews } from "@/lib/credential-view";
import type { Credential, CredentialJob } from "@/lib/domain/credentials";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; credentialId: string }> };

/**
 * Change one credential (AFK-438): `jobs` sets what it reaches, `todos` the
 * todos whose Dos and their Verifies alone it reaches (AFK-1780, refs; empty for none), and
 * `content` replaces its file in place. Either reaches the next spawn, never
 * a running session. A change of reach revives a retired row (AFK-11139),
 * and one that fails leaves it retired (AFK-12112), its row settled where
 * its copies are (AFK-12590). Either is refused while another write of the
 * variable is under way (AFK-12591).
 * Answers with the product's whole list.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id, credentialId } = await params;
  const credential = await getCredential(credentialId);
  if (!credential || credential.productId !== id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const body = await req.json().catch(() => ({}));

  let content: string | undefined;
  if (body.content !== undefined) {
    const pasted = readPastedCredential(body.content);
    if ("error" in pasted) return NextResponse.json({ error: pasted.error }, { status: 400 });
    content = pasted.content;
  }
  const reach = readReach(body, credential);
  if (reach && "error" in reach) return NextResponse.json({ error: reach.error }, { status: 400 });
  // In OpenBao each job, or each todo it names, reads its own copy (AFK-643,
  // AFK-1780): the row changes first, the copies follow it, and new content
  // is written only where the row now reaches (AFK-2102).
  try {
    if (reach) {
      await narrowCredential({
        credential,
        ...reach,
        content,
        move: (from, to, change) => moveCredentialReach(credentialId, from, to, change),
        settle: (failed) => settleCredentialReach(credentialId, failed),
        end: endCredentialChange,
      });
    } else if (content !== undefined) {
      await replaceCredentialContent(credential, content, { claim: (change) => claimCredentialChange(credentialId, change), end: endCredentialChange });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 409 });
  }
  if (content !== undefined) await markCredentialWritten(credentialId);
  // Who changed it (AFK-1036): the variable and its jobs, and that its contents were replaced — never them.
  await noteSettingWrite(req, `product:${id}`, "product.credential.update", {
    id: credentialId,
    envVar: credential.envVar,
    jobs: body.jobs !== undefined ? body.jobs : undefined,
    todos: body.todos !== undefined ? body.todos : undefined,
    contentReplaced: body.content !== undefined || undefined,
  });
  return NextResponse.json({ credentials: await toCredentialViews(await listCredentials(id)) });
}

/** The reach a request sets, its jobs and its todos as sent, or what is wrong with them; null where it sets none. */
function readReach(body: { jobs?: unknown; todos?: unknown }, credential: Credential): { jobs: CredentialJob[]; todos?: string[] } | { error: string } | null {
  if (body.jobs === undefined && body.todos === undefined) return null;
  const jobs = body.jobs !== undefined ? readCredentialJobs(body.jobs) : { jobs: credential.jobs };
  if ("error" in jobs) return jobs;
  const todos = body.todos !== undefined ? readCredentialTodos(body.todos) : { todos: undefined };
  if ("error" in todos) return todos;
  return { jobs: jobs.jobs, todos: todos.todos };
}

/**
 * Remove a credential and its file. The next spawn of every job it reached
 * goes without it. Refused while another write of the variable is under way
 * (AFK-12591).
 */
export async function DELETE(req: Request, { params }: Params) {
  const { id, credentialId } = await params;
  const credential = await getCredential(credentialId);
  if (!credential || credential.productId !== id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  try {
    await removeCredentialRow(credential, { claim: (change) => claimCredentialChange(credentialId, change), remove: removeCredential });
  } catch (err) {
    if (!(err instanceof ReachMoved)) throw err;
    return NextResponse.json({ error: err.message }, { status: 409 });
  }
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, `product:${id}`, "product.credential.remove", { id: credentialId, envVar: credential.envVar });
  return NextResponse.json({ credentials: await toCredentialViews(await listCredentials(id)) });
}
