import { makeVulnerabilities } from "../vulnerabilities";
import { connection } from "./connection";

/** `makeVulnerabilities` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const vulnerabilitiesArea = makeVulnerabilities(connection.db);

export const {
  recordVulnerabilityScan,
  retireVulnerabilitySources,
  listVulnerabilityFindings,
  worstVulnerabilityFindings,
  vulnerabilityScanSummary,
  getVulnerabilityFinding,
  listVulnerabilityScans,
  unwokenVulnerabilities,
  markVulnerabilitiesWoken,
  triageVulnerability,
  untriagedCriticals,
} = vulnerabilitiesArea;
