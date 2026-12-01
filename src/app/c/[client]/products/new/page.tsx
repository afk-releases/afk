import NewUnmanagedProduct from "@/components/NewUnmanagedProduct";
import { clientScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/c/[client]/products/new">) {
  return scopedPageMetadata("client", (await props.params).client);
}

/**
 * New product, for a product another team runs (AFK-2647): New product's
 * dialog continues here when *Another team* is chosen, carrying the name.
 */
export default async function NewUnmanagedProductPage(props: PageProps<"/c/[client]/products/new">) {
  const { client } = await props.params;
  const name = (await props.searchParams).name;
  const { scope } = await clientScope(client);
  return scope.kind === "client" ? <NewUnmanagedProduct scope={scope} name={typeof name === "string" ? name : ""} /> : null;
}
