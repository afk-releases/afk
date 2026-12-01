import { makeProposals } from "../proposals";
import { connection } from "./connection";

/** `makeProposals` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const proposalsArea = makeProposals(connection.db);

export const {
  showProposalOnSlide,
  proposalOnSlide,
  getProposal,
  listOpenProposalsIn,
  giveRejectWhy,
  listSettledProposalsIn,
  listProposals,
  openProposalForDesign,
  createProposal,
  addProposalVersion,
  answerProposal,
  unanswerAccept,
  withdrawProposal,
  addProposalMessage,
  setProposalEpic,
  setProposalPlace,
  setProposalArchitecture,
  openProposalsCarrying,
} = proposalsArea;
