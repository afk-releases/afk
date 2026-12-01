import { makeEnvironments } from "../environments";
import { connection } from "./connection";

/** `makeEnvironments` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const environmentsArea = makeEnvironments(connection.db);

export const {
  getEnvironment,
  listEnvironments,
  startEnvironmentDeploy,
  updateEnvironment,
  redeployEnvironment,
  addEnvironmentInstall,
  settleEnvironmentInstall,
  interruptEnvironmentDeploys,
  touchEnvironment,
  removeEnvironment,
} = environmentsArea;
