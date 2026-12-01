import ReleasesAcross from "@/components/ReleasesAcross";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Releases" };

/** Releases at All clients (AFK-1662): a row per product the person reaches. */
export default function ReleasesAtAll() {
  return <ReleasesAcross scope={{ kind: "all" }} />;
}
