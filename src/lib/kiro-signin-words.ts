/**
 * What a Kiro sign-in's dialog reads and says (AFK-8027), browser-safe: the
 * flow's states as `/api/accounts/sign-in/<id>` answers them, and the words
 * for each way one ends, as the plan's *Screens* table words them.
 */

/** One Kiro profile a sign-in reaches: its ARN, its name, and its Region. */
export interface SignInProfile {
  arn: string;
  name: string;
  region: string;
}

/** How a flow ended. */
export type SignInEnding = "denied" | "expired" | "noProfile" | "deviceOff" | "untrusted" | "notHolder" | "failed";

/** What the dialog reads of a flow: never the device code, the client or a token. */
export type SignInView =
  | { id: string; state: "starting" }
  | { id: string; state: "code"; userCode: string; link: string; expiresAt: string }
  | { id: string; state: "profiles"; profiles: SignInProfile[] }
  | { id: string; state: "ended"; ending: SignInEnding };

/** Each ending's line, in the dialog's error line beside **Start again**. */
export const SIGN_IN_ENDED: Record<SignInEnding, string> = {
  denied: "You turned the request down in Identity Center. Start again for a new code.",
  expired: "The code ran out before it was approved. Start again for a new one.",
  noProfile: "This sign-in reaches no Kiro profile. Ask whoever runs your Kiro for a seat, then start again.",
  deviceOff: "Your Kiro profile has sign-in by code turned off, so afk can't sign you in. Ask whoever runs your Kiro to turn it on for this profile.",
  untrusted: "Identity Center answered with a link afk doesn't trust, so none was shown. Check the start URL and start again.",
  notHolder: "You no longer hold this account, so the sign-in wasn't kept.",
  failed: "Identity Center didn't answer as afk expects, so the sign-in stopped. Start again.",
};

/** The muted line under Credential on Add: whoever signs in holds the account (the plan's decision 6). */
export const SIGN_IN_HOLDER_LINE = "You'll hold this account. Only your work runs on it, and you sign in as yourself.";
