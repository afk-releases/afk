import { beforeAll } from "vitest";

/**
 * The Inbox's summary wired to the shared Inbox (AFK-6495), as the boot wires
 * a server's through `inbox-wire.ts`, in a file whose imports reached
 * `inbox-summary.ts`. A setup file of its own (AFK-8351), listed only by the
 * projects whose run-time reads reach `inbox-summary.ts`, since its import of
 * the Inbox reaches most of src/lib and a project listing it is read as
 * loading all of that. The read loads the Inbox only once a test asks for the
 * summary, as it did before the summary moved below the Inbox, so a file that
 * never reads it loads none of the Inbox's readers.
 */
beforeAll(async () => {
  if ((globalThis as { __afkInboxSummaryLoaded?: boolean }).__afkInboxSummaryLoaded !== true) return;
  const { wireInboxRead } = await import("./lib/inbox-summary");
  wireInboxRead(async () => (await import("./lib/inbox")).sharedInbox());
});
