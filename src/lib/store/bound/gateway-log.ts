import { makeGatewayLog } from "../gateway-log";
import { connection } from "./connection";

/** `makeGatewayLog` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const gatewayLogArea = makeGatewayLog(connection.db);

export const {
  recordGatewayRequests,
  repricePreempted,
  listGatewayRequests,
  gatewayHostTotals,
  pruneGatewayRequests,
  meteredExcess,
  kiroRuntimeRequests,
  kiroLostTurnRequests,
  meteredShortfalls,
  cutCoveredMeterRows,
  evalSendersInCell,
} = gatewayLogArea;
