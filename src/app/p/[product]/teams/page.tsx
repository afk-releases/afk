import { TeamsNotAtScope } from "@/components/NotAtScope";
import { productScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/p/[product]/teams">) {
  return scopedPageMetadata("product", (await props.params).product, "teams");
}

/** Teams at a product (AFK-14294): not a page, since teams belong to a client; it names the product's client and links its Teams. */
export default async function ProductTeams(props: PageProps<"/p/[product]/teams">) {
  const { scope } = await productScope((await props.params).product);
  return <TeamsNotAtScope scope={scope} />;
}
