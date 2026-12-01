import { keptUntilWritten } from "./gate-kept";
import { onHub } from "./hub";
import { MAC_ISSUER, macPerson, TAILNET_ISSUER } from "./people";
import type { YourRoles } from "./people-view";
import { personIdOf } from "./sign-in";

/**
 * Who the user menu says you are (AFK-978): the foot of the desk sidebar and
 * the top of the phone's More. A person's own things hang off it — today,
 * this device's notifications, and Sign out on a hub — so it is where more
 * than one person will start (AFK-977's plan, *The user*).
 *
 * You are a person of afk's own (AFK-1036): the one the proxy named for this
 * request (`person:<id>`), with the name and email their sign-in last
 * carried, and their id, which picks the colour of your avatar.
 *
 * - **On a hub**, whoever the door's verified ID token named: their display
 *   name over their email, and Sign out opens the door's own logout path.
 * - **On a Mac**, its one person, made from afk's one user
 *   ({@link import("./sign-in").configuredUser}): the name the tailnet gives
 *   them over their tailnet login, or where there's no tailnet owner and no
 *   `AFK_USER`, the macOS account afk runs as, "on this Mac". There is no
 *   Sign out on a Mac: nothing signed you in.
 *
 * The menu lists the roles you hold (AFK-1037), each once where it's held,
 * and when your provider last said so. On a Mac it also offers *Link a hub
 * sign-in* (AFK-1937), so the same person signs in at a hub after a cutover.
 *
 * Nothing is fetched from anywhere to draw you: the initials are drawn in place.
 */
export interface You {
  /** Your person's id, which picks your colour; null where no person is named. */
  id: string | null;
  name: string;
  /** The sign-in line: an email or login, or that this is the Mac's own account. */
  signIn: string;
  /** Where Sign out goes, on a hub; null on a Mac. */
  signOut: string | null;
  /** The roles you hold (AFK-1037), as the user menu lists them; absent where no person is named. */
  roles?: YourRoles | null;
}

/** The door's logout path (`deploy/hub/chart/templates/door.yaml`): Envoy Gateway clears its session cookie there. */
export const DOOR_LOGOUT = "/oauth2/logout";

/**
 * `person` is the proxy's verdict for this request (`PERSON_HEADER`): `person:<id>` for a person.
 * Kept until a table it read is written (AFK-3913): the root layout reads it on every full page load.
 */
export async function whoYouAre(person: string | null, hub = onHub()): Promise<You> {
  let id = personIdOf(person);
  // On a Mac, whoever reaches afk is its one person, named or not.
  if (!id && !hub) id = (await macPerson()).id;
  return keptUntilWritten(`you ${hub ? "hub" : "mac"} ${id ?? ""}`, () => youOf(id, hub));
}

async function youOf(id: string | null, hub: boolean): Promise<You> {
  const signOut = hub ? DOOR_LOGOUT : null;
  const db = { ...(await import("./store/bound/people")) };
  const found = id ? await db.getPerson(id) : null;
  if (!found) return { id: null, name: "Signed in", signIn: hub ? "Signed in" : "on this Mac", signOut };
  const identities = await db.personIdentities(found.id);
  const tailnet = identities.find((i) => i.issuer === TAILNET_ISSUER);
  const signIn = hub
    ? (found.email ?? found.name)
    : tailnet
      ? tailnet.subject
      : identities.some((i) => i.issuer === MAC_ISSUER)
        ? "on this Mac"
        : (found.email ?? found.name);
  const roles = await (await import("./people-view")).yourRoles(found.id);
  return { id: found.id, name: found.name, signIn, signOut, roles };
}
