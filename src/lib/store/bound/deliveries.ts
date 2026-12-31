import { makeDeliveries } from "../deliveries";
import { connection } from "./connection";

/** `makeDeliveries` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const deliveriesArea = makeDeliveries(connection.db);

export const {
  getDeliveryTarget,
  listDeliveryTargets,
  listAllDeliveryTargets,
  targetsStamp,
  putDeliveryTarget,
  removeDeliveryTarget,
  writeTargetsIf,
  recordEvaluation,
  recordRefusal,
  getDelivery,
  updateDelivery,
  markDeliveryHeld,
  evaluatedDeliveries,
  setEvaluatedEvidence,
  setEvaluatedLine,
  addEvaluatedLine,
  recentDeliveriesOf,
  deliveryMovesOf,
  versionDeliveriesOf,
  versionDeliveriesStamp,
  releasesDeliveriesStamp,
  releasesDeliveries,
  newestDeliveredOf,
  newestDeliveredOn,
  listDeliveries,
  latestDeliveries,
  lastDelivered,
  deliveredVersions,
  deliveriesDeliveredSince,
  deliveredOfProduct,
  runningDeliveries,
} = deliveriesArea;
