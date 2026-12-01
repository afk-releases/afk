import { makeSweepReads } from "../sweep-reads";
import { connection } from "./connection";

/** `makeSweepReads` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const sweepReadsArea = makeSweepReads(connection.db);

export const { sweepLandings, sweepClosed, sweepDocs, sweepLifts, sweepMark, moveSweepMark, sweepDelivered, sweepTodoTexts, landingsSweepSaidAt, stampLandingsSweep } = sweepReadsArea;
