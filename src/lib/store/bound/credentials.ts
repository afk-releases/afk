import { makeCredentials } from "../credentials";
import { connection } from "./connection";
import { sessionsArea } from "./sessions";

/** `makeCredentials` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const credentialsArea = makeCredentials(connection.db, sessionsArea);

export const {
  listAllCredentials,
  setCredentialPath,
  listCredentials,
  listClientCredentials,
  getCredential,
  createCredential,
  createChangingCredential,
  setCredentialJobs,
  moveCredentialReach,
  claimCredentialChange,
  endCredentialChange,
  staleCredentialChanges,
  takeCredentialChange,
  settleCredentialReach,
  markCredentialWritten,
  removeCredential,
  credentialsForProductJob,
  credentialForClickOp,
  credentialsForSession,
  lapseTodoCredentials,
  restoreCredentialTodo,
} = credentialsArea;
