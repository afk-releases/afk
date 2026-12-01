import { makeVercel } from "../vercel";
import { connection } from "./connection";

/** `makeVercel` over the platform's one connection, built once in a bundle (AFK-6275). Only the store's bindings import it. */
export const vercelArea = makeVercel(connection.db);

export const { newVercelState, getVercelState, useVercelState, getVercelInstallation, claimVercelInstallation, linkVercelConnection, forgetVercelSecret, vercelInstallationOf, releaseVercelInstallation, listVercelInstallations, noteVercelRead } = vercelArea;
