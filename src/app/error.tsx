"use client";

import { useEffect } from "react";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { reportBrowserError } from "@/components/BrowserErrorRecorder";

/**
 * A page that throws as it draws (AFK-2873): afk's own error page in place of
 * Next's default, which replaced the whole app. The layout above it stands,
 * so the nav rail and status bar stay, and it is drawn as the not-found page
 * is (AFK-1236): a page header titled *Error* whose back is the one way back,
 * over one centred line and Reload. Its words are the UX standard's *A page
 * that throws shows afk's error page, with Reload*.
 *
 * It reports what it caught to the browser error record (AFK-2872) as kind
 * `page`, and shows neither the message nor the digest: a message can carry
 * what the page was showing. It sets no tab title, so the tab goes on naming
 * the page in the URL. Reload loads the page afresh, so its data is read again.
 */
export default function PageError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    reportBrowserError("page", error, error.digest);
  }, [error]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* `tab=""` names no tab, so the server's name for the URL's page stands. */}
      <PageHeader title="Error" tab="" parent={{ href: "/", label: "Overview" }} />
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-muted-foreground text-sm">afk hit an error while showing this page. Reload to try again.</p>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </div>
    </div>
  );
}
