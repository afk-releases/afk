import { sharedInbox } from "./inbox";
import { wireInboxRead } from "./inbox-summary";

/**
 * Wires the Inbox's summary to the read it is kept from (AFK-6495): the
 * shared Inbox, above the summary, which declares the seam. Loading this
 * module wires it, so `instrumentation.ts` loads it at boot on every
 * replica, before any request asks for the chrome's Inbox or any schedule
 * reads it, and a test that reads either loads it first.
 */
wireInboxRead(() => sharedInbox());
