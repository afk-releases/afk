import { makeMacs } from "../macs";
import { connection } from "./connection";

/** `makeMacs` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const macsArea = makeMacs(connection.db);

export const {
  getMac,
  listMacs,
  addMac,
  reportMac,
  touchMac,
  setMacDraining,
  forgetMac,
  listDeviceClients,
  setDeviceClient,
  getMacJob,
  createMacJob,
  updateMacJob,
  dispatchMacJob,
  liveMacJobs,
  macJobsOfSession,
  macJobsEndedSince,
  macJobsUnnamed,
  pruneMacJobs,
} = macsArea;
