import { makeExpiries } from "../expiries";
import { connection } from "./connection";

/** `makeExpiries` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const expiriesArea = makeExpiries(connection.db);

export const {
  listExpiries,
  getExpiry,
  upsertExpiry,
  deleteExpiry,
  writeExpiries,
  expiryReviewsOwed,
  clearExpiryReview,
  oweExpiryReview,
} = expiriesArea;
