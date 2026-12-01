import { makeTodoHistory } from "../todo-history";
import { connection } from "./connection";

/** `makeTodoHistory` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const todoHistoryArea = makeTodoHistory(connection.db);

export const {
  todoHistoryPage,
  todoTextAt,
  todoTextAsWrittenBy,
  filedEpicsOf,
  filedTextOf,
  acceptanceAtClose,
} = todoHistoryArea;
