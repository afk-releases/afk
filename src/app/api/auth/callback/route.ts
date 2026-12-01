import { NextResponse, type NextRequest } from "next/server";
import { COOKIE_OPTIONS, decodePending, ownSignIn, PENDING_COOKIE, provider, redeem, signInConfig, tokenCookies } from "@/lib/own-sign-in";

export const dynamic = "force-dynamic";

/**
 * The provider's answer to a sign-in afk started (AFK-1210,
 * `own-sign-in.ts`): its state checked against the cookie's, its code traded
 * for an ID token and a refresh token, each kept in a cookie, and the browser
 * sent back where it was going. The gate verifies the ID token on every
 * request, as it does a door's.
 */
export async function GET(req: NextRequest) {
  if (!ownSignIn()) return new NextResponse("afk doesn't sign people in itself here.", { status: 404 });
  const cfg = signInConfig();
  if ("missing" in cfg) return new NextResponse(`afk can't sign anyone in: ${cfg.missing} aren't set.`, { status: 500 });
  const q = req.nextUrl.searchParams;
  const pending = decodePending(req.cookies.get(PENDING_COOKIE)?.value);
  const refuse = (why: string) => new NextResponse(`afk didn't sign you in: ${why}. Open the board again to start over.`, { status: 403 });
  if (q.get("error")) return refuse(`the identity provider said ${q.get("error_description")?.split("\n")[0] ?? q.get("error")}`);
  if (!pending || !q.get("state") || q.get("state") !== pending.state) return refuse("this answer isn't to a sign-in this browser started");
  const code = q.get("code");
  if (!code) return refuse("the identity provider sent no code");
  try {
    const tokens = await redeem(await provider(cfg.issuer), cfg, { code, verifier: pending.verifier });
    const res = NextResponse.redirect(new URL(pending.next, cfg.origin));
    for (const c of tokenCookies(tokens)) res.cookies.set(c.name, c.value, { ...COOKIE_OPTIONS, maxAge: c.maxAge });
    res.cookies.set(PENDING_COOKIE, "", { ...COOKIE_OPTIONS, path: "/api/auth", maxAge: 0 });
    return res;
  } catch (e) {
    return refuse((e as Error).message);
  }
}
