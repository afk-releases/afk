import type { Actor } from "@/lib/domain/jobs";
import { PERSON_FILL, personColour } from "@/lib/person-colour";
import { PROOF_SESSION_NAME } from "@/lib/domain/proof-session";

/* ---------------------------------------------------------------------------
 * A person's avatar (AFK-1036): their initials on their colour, the one
 * picked from their id (`person-colour.ts`), so a person looks the same on
 * every board. Initials are drawn in place: nothing is fetched. A green dot
 * says they are here now (AFK-1038 shows it). Where no person is named, the
 * avatar is the plain muted disc it always was.
 * ------------------------------------------------------------------------- */

/** Up to two initials from a name or a login: "Avery" → "A", "ada.lovelace@x.io" → "AL". */
export function initialsOf(name: string): string {
  const words = name.split("@")[0].split(/[\s._-]+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "?";
}

const SIZE = {
  xs: "size-5 text-[9px]",
  sm: "size-6 text-3xs",
  md: "size-7 text-xs",
  lg: "size-9 text-sm",
  xl: "size-12 text-lg",
} as const;

export function PersonAvatar({
  name,
  id,
  size = "md",
  here = false,
}: {
  name: string;
  /** The person's id, which picks their colour; absent, the avatar is uncoloured. */
  id?: string | null;
  size?: keyof typeof SIZE;
  /** A green dot: they are here now. */
  here?: boolean;
}) {
  // Proof session, a fixture identity (AFK-9601), is no person: uncoloured, as a pending invite is, wherever it shows.
  const coloured = id && name !== PROOF_SESSION_NAME ? id : null;
  const fill = coloured ? `${PERSON_FILL[personColour(coloured)]} border-transparent font-semibold text-person-foreground` : "border-border bg-muted font-medium";
  return (
    <span
      aria-hidden="true"
      data-person-colour={coloured ? personColour(coloured) : undefined}
      className={`relative flex shrink-0 items-center justify-center rounded-full border ${fill} ${SIZE[size]}`}
    >
      {initialsOf(name)}
      {here && (
        <span className="absolute -right-px -bottom-px size-2.5 rounded-full bg-success ring-2 ring-background" />
      )}
    </span>
  );
}

/** How many of a stack's avatars are drawn before the rest are counted. */
const STACK_MAX = 4;

/**
 * Who is here now, as overlapping avatars each with its green dot (AFK-1038):
 * the phone session header's stack, and the smaller one before an
 * Explorations row's owner (AFK-1593). Its label names them all.
 */
export function HereStack({
  here,
  size = "sm",
  className = "",
}: {
  here: readonly Actor[];
  size?: "xs" | "sm";
  className?: string;
}) {
  if (here.length === 0) return null;
  const shown = here.slice(0, STACK_MAX);
  const more = here.length - shown.length;
  return (
    <span
      role="img"
      aria-label={`Here now: ${here.map((p) => p.name).join(", ")}`}
      title={`Here now: ${here.map((p) => p.name).join(", ")}`}
      className={`flex shrink-0 items-center -space-x-1.5 ${className}`}
    >
      {shown.map((p) => (
        <span key={p.id} className="rounded-full ring-2 ring-background">
          <PersonAvatar name={p.name} id={p.id} size={size} here />
        </span>
      ))}
      {more > 0 && <span className="pl-2.5 text-2xs text-muted-foreground">+{more}</span>}
    </span>
  );
}
