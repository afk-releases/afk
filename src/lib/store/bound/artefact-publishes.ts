import { makeArtefactPublishes } from "../artefact-publishes";
import { connection } from "./connection";

/** `makeArtefactPublishes` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const artefactPublishesArea = makeArtefactPublishes(connection.db);

export const { claimPublish, endPublish, artefactPublishes, artefactPageOf, putArtefactPage, newestSentVersion, confluenceEditOf, decidedEditAt, decideEdit, tookEdit, untakeEdit } = artefactPublishesArea;
