/**
 * The store's driver as its modules see it (AFK-5216), declared in the model
 * (`domain/store-driver.ts`, AFK-8887) so `history/grants.ts`, which the store
 * loads, names it without reaching up into the store.
 */
export type { Driver, Result } from "../domain/store-driver";
