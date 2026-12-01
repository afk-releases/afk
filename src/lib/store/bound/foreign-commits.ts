import { makeForeignCommits } from "../foreign-commits";
import { connection } from "./connection";

/** `makeForeignCommits` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const foreignCommitsArea = makeForeignCommits(connection.db);

export const {
  recordForeignCommits,
  forgetForeignCommits,
  foreignCommitsAmong,
  foreignCommitsSince,
} = foreignCommitsArea;
