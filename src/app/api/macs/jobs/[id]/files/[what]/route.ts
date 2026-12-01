import { refused, sessionOfRequest } from "@/lib/mac-service/http";
import { JOB_FILES, fetchJobFile, type JobFile } from "@/lib/mac-service/files";
import { sessionJob } from "@/lib/mac-service/session-jobs";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; what: string }> };

/**
 * One of a session's job's files, from whichever Mac holds it (AFK-695):
 * `app`, a build's app as a .tar.gz; `xcresult`, a test's result bundle as a
 * .tar.gz; `testing-interop`, a lease's Mac's Xcode's lib_TestingInterop.dylib.
 * Streamed as the Mac sends it; nothing is kept on afk's side.
 */
export async function GET(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id, what } = await params;
  if (!JOB_FILES.includes(what as JobFile)) return refused(404, `a job's files are ${JOB_FILES.join(", ")}`);
  try {
    const job = await sessionJob(sessionId, id);
    const file = await fetchJobFile(job, what as JobFile);
    return new Response(file.body, {
      headers: { "content-type": file.contentType, "content-disposition": `attachment; filename="${file.name}"`, "x-afk-file": file.name },
    });
  } catch (e) {
    return refused(409, (e as Error).message);
  }
}
