import ClientsView from "@/components/ClientsView";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Overview" };

/**
 * The landing surface: Overview at All clients, the dashboard across every
 * client and the clients below it (AFK-981). `/clients` was promoted here
 * when the board and the products index left, and it is still the place a
 * client is created.
 */
export default function Home() {
  return <ClientsView />;
}
