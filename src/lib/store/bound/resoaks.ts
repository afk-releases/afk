import { makeResoaks } from "../resoaks";
import { connection } from "./connection";

/** `makeResoaks` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const resoaksArea = makeResoaks(connection.db);

export const { recordResoak, resoaksOf } = resoaksArea;
