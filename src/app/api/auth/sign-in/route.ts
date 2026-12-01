import { NextResponse, type NextRequest } from "next/server";
import { COOKIE_OPTIONS, encodePending, ownSignIn, PENDING_COOKIE, provider, signInConfig, startSignIn } from "@/lib/own-sign-in";

export const dynamic = "force-dynamic";

/**
 * The start of a sign-in, where afk signs people in itself (AFK-1210,
 * `own-sign-in.ts`): a state and a PKCE verifier kept in a ten-minute cookie,
 * and the browser sent to the identity provider.
 */
export async function GET(req: NextRequest) {
  if (!ownSignIn()) return new NextResponse("afk doesn't sign people in itself here.", { status: 404 });
  const cfg = signInConfig();
  if ("missing" in cfg) return new NextResponse(`afk can't sign anyone in: ${cfg.missing} aren't set.`, { status: 500 });
  try {
    const { url, pending } = startSignIn(await provider(cfg.issuer), cfg, req.nextUrl.searchParams.get("next") ?? "/");
    const res = NextResponse.redirect(url);
    res.cookies.set(PENDING_COOKIE, encodePending(pending), { ...COOKIE_OPTIONS, path: "/api/auth", maxAge: 600 });
    return res;
  } catch (e) {
    return new NextResponse(`afk couldn't start a sign-in: ${(e as Error).message}`, { status: 502 });
  }
}
