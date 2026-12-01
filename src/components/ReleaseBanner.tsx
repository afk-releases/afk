"use client";

import { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { sawServerBuild, useBehindBuild } from "@/lib/build-client";
import { useAppStatus } from "./StatusProvider";

/**
 * "The build under you has moved on." An installed PWA is a tab that never
 * closes: it holds the bundle it loaded on the morning you opened it, and a
 * release rolled out underneath no longer serves the very chunks that bundle
 * would lazily ask for. Nothing tells it. Quitting the app and
 * reopening it was the only cure.
 *
 * So: compare the version baked into this document at build time against the
 * one the server reports now, and put a strip on the screen when they differ.
 * A page coming back with nothing typed has already reloaded by itself
 * (AFK-2875, `build-client.ts`); the strip is for a page holding a draft, a
 * reload already spent on that build, or a page in use when the build moved.
 * A reload costs whatever is half-typed in a session composer, and that is
 * the person's call to spend, not ours. Once the strip shows, the page reads
 * nothing more until it is reloaded.
 *
 * A dev server bakes "dev" and serves "dev", so this is inert in development
 * without needing to know it is in development.
 */

export default function ReleaseBanner() {
  // The server's build rides the chrome's read (AFK-723), which every page
  // already makes and refetches on every nudge. A page coming back reads
  // `/api/version` itself before refetching (`live-client.ts`), and either
  // way the one latch in `build-client.ts` decides.
  const version = useAppStatus()?.version;
  const serverVersion = useBehindBuild();

  useEffect(() => {
    sawServerBuild(version);
  }, [version]);

  if (!serverVersion) return null;

  return (
    <Button
      type="button"
      variant="ghost"
      onClick={() => window.location.reload()}
      // The whole strip is the target: no 20px "Reload" link to stab at on a
      // phone. `min-h-11` is Apple's 44pt, the same floor the session view took.
      className="h-auto min-h-11 w-full shrink-0 gap-2 rounded-none border-b
        border-primary/40 bg-primary-soft px-4 py-2 text-primary
        hover:bg-primary/20 lg:h-auto"
    >
      <RefreshCw className="size-4 shrink-0" />
      <span>
        New build <span className="font-mono">{serverVersion}</span> — tap to
        reload
      </span>
    </Button>
  );
}
