import { NextResponse } from "next/server";
import {
  claimCredentialChange,
  endCredentialChange,
  getCredential,
  listClientCredentials,
  markCredentialWritten,
  moveCredentialReach,
  removeCredential,
  settleCredentialReach,
} from "@/lib/store/bound/credentials";
import { narrowCredential, readPastedCredential, ReachMoved, removeCredentialRow, replaceCredentialContent } from "@/lib/credential-files";
import { readCredentialJobs, toCredentialViews } from "@/lib/credential-view";
import type { CredentialJob } from "@/lib/domain/credentials";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; credentialId: string }> };

/**
 * Change one of a client's credentials (AFK-607), as a product's is changed:
 * `jobs` sets what it reaches on every product the client owns, and
 * `content` replaces its file in place. Answers with the client's whole list.
 * A change of jobs moves the row and its copies as a product's Change reach
 * does (`narrowCredential`), and either is refused while another write of
 * the variable is under way (AFK-12591).
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id, credentialId } = await params;
  const credential = await getCredential(credentialId);
  if (!credential || credential.clientId !== id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const body = await req.json().catch(() => ({}));

  const asked = readChange(body);
  if ("error" in asked) return NextResponse.json({ error: asked.error }, { status: 400 });
  const { jobs, content } = asked;
  try {
    // In OpenBao each job reads its own copy (AFK-643): the copies follow the jobs.
    if (jobs) {
      await narrowCredential({
        credential,
        jobs,
        move: (from, to, change) => moveCredentialReach(credentialId, from, to, change),
        settle: (failed) => settleCredentialReach(credentialId, failed),
        end: endCredentialChange,
      });
    }
    if (content !== undefined) {
      const now = (await getCredential(credentialId))!;
      await replaceCredentialContent(now, content, { claim: (change) => claimCredentialChange(credentialId, change), end: endCredentialChange });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 409 });
  }
  if (content !== undefined) await markCredentialWritten(credentialId);
  // Who changed it (AFK-1036): the variable and its jobs, and that its contents were replaced — never them.
  await noteSettingWrite(req, `client:${id}`, "client.credential.update", {
    id: credentialId,
    envVar: credential.envVar,
    jobs: body.jobs !== undefined ? body.jobs : undefined,
    contentReplaced: body.content !== undefined || undefined,
  });
  return NextResponse.json({ credentials: await toCredentialViews(await listClientCredentials(id)) });
}

/** The jobs and the content a request sets, each where it sets it, or what is wrong with them. */
function readChange(body: { jobs?: unknown; content?: unknown }): { jobs?: CredentialJob[]; content?: string } | { error: string } {
  const jobs = body.jobs !== undefined ? readCredentialJobs(body.jobs) : { jobs: undefined };
  if ("error" in jobs) return jobs;
  const pasted = body.content !== undefined ? readPastedCredential(body.content) : { content: undefined };
  if ("error" in pasted) return pasted;
  return { jobs: jobs.jobs, content: pasted.content };
}

/** Remove a client's credential and its file, from every product's next spawn: refused while another write of the variable is under way (AFK-12591). */
export async function DELETE(req: Request, { params }: Params) {
  const { id, credentialId } = await params;
  const credential = await getCredential(credentialId);
  if (!credential || credential.clientId !== id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  try {
    await removeCredentialRow(credential, { claim: (change) => claimCredentialChange(credentialId, change), remove: removeCredential });
  } catch (err) {
    if (!(err instanceof ReachMoved)) throw err;
    return NextResponse.json({ error: err.message }, { status: 409 });
  }
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, `client:${id}`, "client.credential.remove", { id: credentialId, envVar: credential.envVar });
  return NextResponse.json({ credentials: await toCredentialViews(await listClientCredentials(id)) });
}
