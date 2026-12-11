import { NextResponse } from "next/server";
import { isProofSessionPerson, pressedByFrom } from "@/lib/proof-session";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { getSetting } from "@/lib/store/bound/settings";
import { SEED_STAMP_KEY } from "@/lib/hub-seed-keep";
import { listProofSessionPressesOf, listSettingWritesPressedBy } from "@/lib/store/bound/proof-session-records";

export const dynamic = "force-dynamic";

/**
 * How many of each record one read sends, newest first. It bounds the
 * answer and the read, never a proof: a lease lives two hours, and a proof
 * presses as Proof session tens of times in one, each read of this route
 * among them, so 500 holds a whole lease's presses several times over.
 */
const READ_CAP = 500;

/**
 * What a proof's steps pressed as Proof session on staging's fixture board,
 * read back by the same steps (AFK-13874, the Security standard's amendment
 * AFK-13882): the `proof_session_presses` rows of the leasing session's ref,
 * and the `setting_writes` rows Proof session wrote with that ref as
 * `pressedBy`, each matched whole, so a live check reads the record its
 * press left rather than the hub log's line. The ref is the one the proxy
 * took from the lease's token (`PRESSED_BY_HEADER`), never the caller's:
 * only steps carrying a ref reach this (`PROOF_SESSION_NAMED`), and every
 * other driver is refused it (`STAGING_DRIVER_NEVER`). Nothing of another
 * ref or of a person's writes is answered, and a board without the fixture
 * seed's stamp answers nothing.
 */
export async function GET(req: Request) {
  const ref = pressedByFrom(req);
  const personId = await proofSessionOf(req);
  if (!ref || !personId) return refuse("only steps that carry the ref of the session that leased them read back what they pressed as Proof session");
  if (!(await getSetting(SEED_STAMP_KEY))) return refuse("a proof's steps read their records on a fixture board alone, and this board's store holds no fixture seed's stamp");
  const [presses, settingWrites] = await Promise.all([listProofSessionPressesOf(ref, READ_CAP), listSettingWritesPressedBy(personId, ref, READ_CAP)]);
  return NextResponse.json({ ref, presses, settingWrites });
}

/** The person the proxy named for this request, where it is Proof session; else null. */
async function proofSessionOf(req: Request): Promise<string | null> {
  const personId = personIdOf(personFrom(req));
  return personId && (await isProofSessionPerson(personId)) ? personId : null;
}

const refuse = (error: string) => NextResponse.json({ error: `afk refused this request: ${error}.` }, { status: 403 });
