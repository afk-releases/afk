/**
 * A person's colour (AFK-1036): one of eight, picked from their id, so it is
 * the same on every screen and every device and nobody has to choose it. The
 * tokens are `--person-*` in `globals.css`; each class below is spelled out
 * whole so Tailwind sees it.
 */
export const PERSON_COLOURS = [
  "lavender",
  "sky",
  "flamingo",
  "pink",
  "teal",
  "sapphire",
  "rosewater",
  "yellow",
] as const;

export type PersonColour = (typeof PERSON_COLOURS)[number];

/** The fill class for each colour. */
export const PERSON_FILL: Record<PersonColour, string> = {
  lavender: "bg-person-lavender",
  sky: "bg-person-sky",
  flamingo: "bg-person-flamingo",
  pink: "bg-person-pink",
  teal: "bg-person-teal",
  sapphire: "bg-person-sapphire",
  rosewater: "bg-person-rosewater",
  yellow: "bg-person-yellow",
};

/** The text class for each colour: a name above a message (AFK-1038). */
export const PERSON_TEXT: Record<PersonColour, string> = {
  lavender: "text-person-lavender",
  sky: "text-person-sky",
  flamingo: "text-person-flamingo",
  pink: "text-person-pink",
  teal: "text-person-teal",
  sapphire: "text-person-sapphire",
  rosewater: "text-person-rosewater",
  yellow: "text-person-yellow",
};

/** The colour a person's id picks: FNV-1a over the id, modulo eight. */
export function personColour(id: string): PersonColour {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return PERSON_COLOURS[(h >>> 0) % PERSON_COLOURS.length];
}
