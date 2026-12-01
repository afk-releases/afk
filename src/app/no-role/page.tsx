import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LogOut } from "lucide-react";
import { PersonAvatar } from "@/components/PersonAvatar";
import { adminsToAsk } from "@/lib/roles";
import { NO_ROLE_HEADER, PERSON_HEADER } from "@/lib/sign-in";
import { whoYouAre } from "@/lib/you";

export const dynamic = "force-dynamic";

export const metadata = { title: "No role on this AFK · afk" };

/**
 * What a person signed in at a hub's door, with no role on this AFK, sees
 * (AFK-1036), whatever page they asked for: who they are signed in as, that
 * they hold no role here, which Admin to ask, and Sign out. Not drawn, on the
 * user's call (the multi-user plan, 15 Oct 2026): it follows the user menu's
 * head. Anyone with a role who comes here is sent to the board.
 */
export default async function NoRolePage() {
  const h = await headers();
  if (!h.get(NO_ROLE_HEADER)) redirect("/");
  const you = await whoYouAre(h.get(PERSON_HEADER));
  const admins = await adminsToAsk();
  return (
    <main className="flex h-full items-center justify-center p-6">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center gap-2.5">
          <PersonAvatar name={you.name} id={you.id} size="lg" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium">{you.name}</span>
            <span className="truncate text-2xs text-muted-foreground">{you.signIn}</span>
          </span>
        </div>
        <div className="flex flex-col gap-1.5">
          <h1 className="text-base font-medium">You have no role on this AFK</h1>
          <p className="text-sm text-muted-foreground">
            {admins.length === 0
              ? "You're signed in, but nobody has given you a role here yet. Ask whoever runs this AFK to add you."
              : `You're signed in, but nobody has given you a role here yet. Ask ${list(admins)}, ${admins.length === 1 ? "the Admin here" : "the Admins here"}, to add you.`}
          </p>
        </div>
        {you.signOut && (
          <a href={you.signOut} className="flex items-center gap-2 self-start rounded-md px-2 py-1.5 text-sm hover:bg-muted">
            <LogOut className="size-4 text-muted-foreground" />
            Sign out
          </a>
        )}
      </div>
    </main>
  );
}

/** "Ada", "Ada or Ben", "Ada, Ben or Cy". */
function list(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}
