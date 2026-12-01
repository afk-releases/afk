import { makePeople } from "../people";
import { connection } from "./connection";

/** `makePeople` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const peopleArea = makePeople(connection.db);

export const {
  signInPerson,
  personByIdentity,
  peopleLastSeen,
  getPerson,
  listPeople,
  personIdentities,
  linkIdentity,
  mintLinkCode,
  linkCodeByHash,
  linkCodeWaiting,
  redeemLinkCode,
  recordSettingWrite,
  listSettingWrites,
  recordProofSessionPress,
  listProofSessionPresses,
} = peopleArea;
