import { makeDocs } from "../docs";
import { connection } from "./connection";
import { identityArea } from "./identity";
import { clientsArea } from "./clients";
import { productsArea } from "./products";

/** `makeDocs` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const docsArea = makeDocs(connection.db, identityArea, clientsArea, productsArea);

export const {
  listClientsWithProducts,
  getClientWithProducts,
  listProductsWithDocs,
  listDocsForProduct,
  listDocsForClient,
  getProductWithDocs,
  getDoc,
  resolveOwner,
  createDoc,
  docsTouchedBy,
  listDocsFor,
  docPageFor,
  treeAndArtefactsFor,
  roleDocsFor,
  docsOwnedByTodos,
  planDocsOfSessions,
  updateDoc,
  setDocAccepted,
  opsPolicyFor,
  opsPolicyReadings,
  forgetOpsPolicyParses,
  signedDocFor,
  acceptedByName,
  policyDocsFor,
  codeHealthPolicyReadings,
  moveDoc,
  listDocsLinkingTo,
  existingDocIds,
  treeDocsWithContent,
  docsMatchingAny,
  listDocsMentioning,
  deleteDoc,
  searchDocs,
} = docsArea;
