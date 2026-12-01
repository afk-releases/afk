import { NotFoundPage } from "@/components/MissingOrLoading";

/**
 * Nothing at this path. afk's own rather than Next's built-in one, whose
 * `<title>` lands ahead of the metadata's wherever the route has a
 * `generateMetadata` and so named the tab "404: …" (AFK-867). Its header
 * names the tab now, as every page's does.
 *
 * It is what a `/p/<slug>` or `/c/<slug>` naming nothing shows, so it is the
 * not-found page the views' own is (AFK-1236): a page header with the one
 * back, "‹ Overview" when arrived at cold.
 */
export default function NotFound() {
  return <NotFoundPage title="Not found">This page could not be found.</NotFoundPage>;
}
