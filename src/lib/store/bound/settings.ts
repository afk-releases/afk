import { makeSettings } from "../settings";
import { connection } from "./connection";

/** `makeSettings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const settingsArea = makeSettings(connection.db);

export const {
  getSetting,
  getSettings,
  setSetting,
  setSettingQuietly,
  deleteSetting,
  deleteSettingIf,
  keptReadings,
  keepReading,
} = settingsArea;
