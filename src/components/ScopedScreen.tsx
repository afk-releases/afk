import ActivityView from "./ActivityView";
import ExplorationsView from "./ExplorationsView";
import InboxView from "./InboxView";
import MetricsView from "./MetricsView";
import AuditView from "./AuditView";
import SpendView from "./SpendView";
import { InboxProvider } from "./InboxProvider";
import type { PageScope, ScopedPage } from "@/lib/scope";

/**
 * One of the pages that follow the scope (AFK-829, AFK-830), at All or at a
 * client or product path: the same view each time, told which products to
 * show.
 */
export default function ScopedScreen({ page, scope }: { page: ScopedPage; scope: PageScope }) {
  switch (page) {
    case "inbox":
      // The Inbox's items are read only where they are shown (AFK-723).
      return (
        <InboxProvider scope={scope}>
          <InboxView scope={scope} />
        </InboxProvider>
      );
    case "activity":
      return (
        <InboxProvider scope={scope}>
          <ActivityView scope={scope} />
        </InboxProvider>
      );
    case "explorations":
      return <ExplorationsView scope={scope} />;
    case "spend":
      return <SpendView scope={scope} />;
    case "metrics":
      return <MetricsView scope={scope} />;
    case "audit":
      return <AuditView scope={scope} />;
  }
}
