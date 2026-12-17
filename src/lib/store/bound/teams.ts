import { makeTeams } from "../teams";
import { connection } from "./connection";

/** `makeTeams` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const teamsArea = makeTeams(connection.db);

export const {
  listTeams,
  teamNotes,
  unmanagedOfClient,
  getTeam,
  teamsByIds,
  teamAt,
  lockTeam,
  createTeam,
  updateTeam,
  setTeamHolder,
  tieTeamProducts,
  addTeamNote,
  removeTeam,
  fillUnmanagedTeams,
  claimTeamsToTell,
  getRequest,
  lockRequest,
  openRequests,
  openRequestsOfTeam,
  closedRequestsOfTeamSince,
  requestsRaisedBy,
  unneededRequests,
  setRequestLinked,
  setRequestClosed,
  requestEvents,
  recordEvents,
  teamsWithStalls,
  lastConversations,
  teamConversations,
  teamStalls,
  setStalls,
} = teamsArea;
