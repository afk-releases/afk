import { log } from "../log";
import type { PgDb } from "./connection";

export function makeGrants(db: PgDb) {
  return {
    /**
     * Grant query_history's roles what they read of any table the migrations
     * just made (AFK-811). The server's `register` calls it once at boot
     * (AFK-1017): not on opening the store, which Next's dev server also does
     * in a fresh worker process for every dynamic page it serves. Where a
     * round of tries gives way to locks, it says so and tries again a minute
     * later (AFK-5777), so the promise settles only once they apply or fail.
     */
    async grantHistoryRoles(): Promise<"granted" | "skipped"> {
      await db.ready;
      const { grantHistory } = await import("../history/grants");
      return grantHistory(await db.driver, (error) =>
        log.warn("boot", "query_history's grants were not applied yet; trying again in a minute", error.message),
      );
    },
  };
}
