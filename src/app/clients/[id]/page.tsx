import { notFound, permanentRedirect } from "next/navigation";
import { listClients } from "@/lib/store/bound/clients";
import { oldPagePath } from "@/lib/scope";

/**
 * The client page that was (AFK-834): its Overview is `/c/<slug>` and its
 * tree of documents `/c/<slug>/docs`, and every old link redirects there
 * permanently (`oldPagePath`).
 */
export default async function ClientPage(props: PageProps<"/clients/[id]">) {
  const { id } = await props.params;
  const client = (await listClients()).find((c) => c.id === id);
  if (!client) notFound();
  permanentRedirect(oldPagePath("client", client.slug, await props.searchParams));
}
