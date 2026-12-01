import { makeKillSwitch } from "../kill-switch";
import { connection } from "./connection";

/** `makeKillSwitch` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const killSwitchArea = makeKillSwitch(connection.db);

export const {
  latestKillSwitchAct,
  recordKillSwitchAct,
  setKillSwitchSteps,
  getKillSwitchAct,
  listKillSwitchActs,
} = killSwitchArea;
