import { notFound } from "next/navigation";
import SettingsScreen from "@/components/SettingsScreen";
import { productScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/p/[product]/settings/[[...level]]">) {
  return scopedPageMetadata("product", (await props.params).product, "settings");
}

/**
 * A product's Settings (AFK-980): `/p/<slug>/settings`, and the tabs above
 * it, its client's at `/p/<slug>/settings/client` and All clients' at
 * `/p/<slug>/settings/all`, which keep the switcher on the product.
 */
export default async function ProductSettingsPage(props: PageProps<"/p/[product]/settings/[[...level]]">) {
  const { product, level = [] } = await props.params;
  const { scope } = await productScope(product);
  if (level.length === 0) return <SettingsScreen scope={scope} level="product" />;
  if (level.length === 1 && (level[0] === "client" || level[0] === "all")) {
    return <SettingsScreen scope={scope} level={level[0]} />;
  }
  notFound();
}
