import { makeRoles } from "../roles";
import { connection } from "./connection";

/** `makeRoles` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const rolesArea = makeRoles(connection.db);

export const {
  setPersonGroups,
  personGroups,
  listPersonGroups,
  listRoleGrants,
  getRoleGrant,
  grantRole,
  removeRoleGrant,
  listGroupMappings,
  addGroupMapping,
  removeGroupMapping,
  listPendingGuests,
  pendingGuestsOfTeams,
  getPendingGuest,
  namePendingGuest,
  removePendingGuest,
  removePendingHolder,
  setHolderFrom,
  bindPendingGuests,
  lapsePendingGuests,
  listGuestLinks,
  linkGuest,
  unlinkGuest,
} = rolesArea;
