"use client";

import { productDetailUrl, type ProductDetail } from "@/lib/domain/route-contracts";
import { useDetail } from "@/lib/client-data";
import MissingOrLoading from "./MissingOrLoading";
import ProductHeaderControls from "./ProductHeaderControls";
import ProductOverview from "./ProductOverview";
import UnmanagedOverview, { RunBy } from "./UnmanagedOverview";
import ProductIcon from "./ProductIcon";
import PageHeader from "./PageHeader";
import type { Scope } from "@/lib/scope";
import { Badge } from "@/components/ui/badge";

/**
 * A product's Overview (AFK-834): `/p/<slug>`, how the product is doing —
 * the dashboard (AFK-981) — and what it is: its goals,
 * repos, with the way to them in its header (the run control there went with AFK-10070). How it is run is its Settings (AFK-980), `/p/<slug>/settings`. It was the first of the product page's three tabs; Docs and Todos
 * are sidebar items of their own now (`/p/<slug>/docs`, `/p/<slug>/todos`),
 * as each manager is (AFK-832), and the page's old `?tab=` links redirect
 * to them on the server.
 *
 * No banner for a ready demo (the user's call): it is found by its Demo chip
 * on the product's switcher row and by its Inbox item.
 */
export default function ProductView({ scope }: { scope: Extract<Scope, { kind: "product" }> }) {
  const productId = scope.id;
  const { data: detail, missing, failure, refresh } = useDetail<ProductDetail>(productDetailUrl(productId));

  if (missing || !detail) {
    return <MissingOrLoading missing={missing} failure={failure} noun="product" title="Overview" />;
  }

  const { product, unpushed, notLanded } = detail;
  // A product another team runs (AFK-2658) has no environment, repos to manage or dashboard: its own Overview, board 3 of AFK-2418's design.
  if (product.managed === false) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <PageHeader
          lead={<ProductIcon product={product} size={24} />}
          title={product.name}
          meta={
            <>
              <Badge className="border border-border bg-transparent text-2xs text-muted-foreground">Unmanaged</Badge>
              <RunBy productId={product.id} />
            </>
          }
        />
        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
          <UnmanagedOverview scope={scope} product={product} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        lead={<ProductIcon product={product} size={24} />}
        title={product.name}
        meta={
          <>
            {/* Active is the ordinary state and says nothing below `lg`, where
                the row has no width to spare; archived is what a reader needs
                to know before anything else on the page. */}
            <Badge
              className={`text-2xs ${
                product.status === "active"
                  ? "bg-primary-soft text-primary max-lg:hidden"
                  : "border border-border bg-transparent text-muted-foreground"
              }`}
            >
              {product.status}
            </Badge>
          </>
        }
        actions={
          <ProductHeaderControls
            product={product}
            onManageRepos={() => document.getElementById("repos")?.scrollIntoView({ behavior: "smooth" })}
          />
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <ProductOverview
          scope={scope}
          product={product}
          unpushed={unpushed}
          notLanded={notLanded}
          onChanged={refresh}
        />
      </div>
    </div>
  );
}
