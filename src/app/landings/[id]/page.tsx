import { notFound } from "next/navigation";
import LandingPage from "@/components/LandingPage";
import { listClients } from "@/lib/store/bound/clients";
import { getLanding } from "@/lib/store/bound/landings";
import { getTodo, listProductNames } from "@/lib/store/bound/products";
import type { Scope } from "@/lib/scope";

/**
 * A landing's own page (AFK-4952): `/landings/<id>`, which the path's
 * Landing and Landed steps and the todo page's Work section open, and which
 * stays after the landing's Do wakes. Its sidebar is scoped to the landing's
 * product. Arrived at cold, its back goes up to its todo's page, or to
 * Activity where its ref names no todo, as afk's docs export's and a
 * release's do. Gated `read` at the landing's product (`route-manifest.ts`).
 */
export default async function LandingRoute(props: PageProps<"/landings/[id]">) {
  const { id } = await props.params;
  const landing = await getLanding(id);
  if (!landing) notFound();
  const [products, clients, todo] = await Promise.all([listProductNames(), listClients(), getTodo(landing.ref)]);
  const product = products.find((p) => p.id === landing.productId);
  const scope: Scope | null = product
    ? {
        kind: "product",
        id: product.id,
        slug: product.slug,
        name: product.name,
        clientId: product.clientId,
        clientName: clients.find((c) => c.id === product.clientId)?.name ?? "",
      }
    : null;
  return <LandingPage key={id} id={id} scope={scope} todoRef={todo && todo.productId === landing.productId ? todo.ref : null} />;
}
