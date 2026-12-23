import { CircleCheck, CircleDashed, CircleDot, CircleX } from "lucide-react";

/** Where a request stands, by tone: Not raised, Raised, Answered and Closed: they said no. */
export type RequestTone = "muted" | "info" | "success" | "destructive";

/** Where a request stands as a `Badge` draws it, by tone: its fill and words, on a request's page and on a Team's rows (AFK-14974). */
export const REQUEST_TONE: Record<RequestTone, string> = {
  muted: "bg-secondary text-muted-foreground",
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  destructive: "bg-destructive-soft text-destructive",
};

/** The glyph beside each tone's words: Not raised, Raised, Answered and Closed: they said no. */
export const REQUEST_TONE_ICON = { muted: CircleDashed, info: CircleDot, success: CircleCheck, destructive: CircleX } as const;

/** A request's kind as a `Badge` draws it, in sky, the colour of a request to a team outside afk. */
export const REQUEST_KIND_TONE = "bg-person-sky/15 text-person-sky";
