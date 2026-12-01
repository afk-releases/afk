import { makeGitHubBindings } from "../github-bindings";
import { connection } from "./connection";

/** `makeGitHubBindings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const githubBindingsArea = makeGitHubBindings(connection.db);

export const {
  newGitHubBinding,
  getGitHubBinding,
  fillGitHubBinding,
  takeGitHubBinding,
  githubInstallationClient,
  claimGitHubInstallation,
  releaseGitHubInstallation,
} = githubBindingsArea;
