import Link from "next/link";
import { headers } from "next/headers";
import { PersonAvatar } from "@/components/PersonAvatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { onHub } from "@/lib/hub";
import { hashToken, PERSON_HEADER } from "@/lib/sign-in";
import { whoYouAre } from "@/lib/you";

export const dynamic = "force-dynamic";

export const metadata = { title: "Link a sign-in · afk" };

/**
 * Where a hub's door redeems a link code (AFK-1937). The gate has already
 * done it, at this sign-in's first request (`linkCodeOf` in `proxy.ts`), or
 * refused the request with why. This page says what became of the code for
 * whoever signed in: linked to them, or unused because the sign-in was
 * already someone's. Not drawn: it follows the no-role page's card.
 *
 * Reached as nobody, with no code, it is a chart Admin's first sign-in the
 * gate held here while a link code waits (AFK-3294): it asks for the code,
 * and its form loads this page again with it, which redeems it.
 */
export default async function LinkPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const { code } = await searchParams;
  const h = await headers();
  const you = await whoYouAre(h.get(PERSON_HEADER));
  const db = { ...(await import("@/lib/store/bound/people")) };
  const found = code?.trim() ? await db.linkCodeByHash(hashToken(code.trim())) : null;
  // Nobody yet, with no code: the gate held a first sign-in here because a
  // link code waits (AFK-3294), so the page asks for it.
  const waiting = onHub() && !you.id && !code?.trim();
  const message = waiting
    ? "There is a link code for this sign-in, so afk hasn't made you a new person. Enter the code you were given to sign in as yourself."
    : !found
      ? "This AFK has no such link code."
      : found.redeemedAt && found.personId === you.id
        ? `Linked. You're ${you.name} here, with everything recorded as you before.`
        : found.redeemedAt
          ? "That link code has already been used."
          : `This sign-in was already ${you.name}'s on this AFK, so the link code wasn't used. A code links a sign-in only on the first visit.`;
  return (
    <main className="flex h-full items-center justify-center p-6">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-lg border border-border bg-card p-5">
        {/* Held here, the sign-in is nobody yet, so there is no one to show. */}
        {!waiting && (
          <div className="flex items-center gap-2.5">
            <PersonAvatar name={you.name} id={you.id} size="lg" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-medium">{you.name}</span>
              <span className="truncate text-2xs text-muted-foreground">{you.signIn}</span>
            </span>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <h1 className="text-base font-medium">Link a sign-in</h1>
          <p className="text-sm text-muted-foreground">{message}</p>
        </div>
        {waiting ? (
          <form method="get" action="/link" className="flex flex-col gap-2">
            <label htmlFor="link-code" className="text-sm font-medium">
              Link code
            </label>
            <Input id="link-code" name="code" required autoComplete="off" spellCheck={false} className="font-mono" />
            <Button type="submit" className="self-start">
              Link
            </Button>
          </form>
        ) : (
          <Link href="/" className="self-start text-sm text-primary hover:underline">
            Go to the board
          </Link>
        )}
      </div>
    </main>
  );
}
