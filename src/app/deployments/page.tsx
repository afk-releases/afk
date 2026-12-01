import DeploymentsAcross from "@/components/DeploymentsAcross";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Deployments" };

/** Deployments at All clients (AFK-5512): a row per product the person reaches. */
export default function DeploymentsAtAll() {
  return <DeploymentsAcross scope={{ kind: "all" }} />;
}
