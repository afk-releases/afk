import type { Product } from "@/lib/domain/products";

/**
 * A product's icon/thumbnail: an image when the icon is a URL, the emoji when
 * it's text, and a monogram of the name as the default when unset. The icon
 * value itself is agent-maintained via update_product.
 */
export default function ProductIcon({
  product,
  size,
  className,
}: {
  product: Pick<Product, "name" | "icon">;
  /** Edge length in px; the default is the 36px list size. */
  size?: number;
  className?: string;
}) {
  const px = size ?? 36;
  const base = `shrink-0 flex items-center justify-center overflow-hidden rounded-lg ${className ?? ""}`;
  const style = { width: px, height: px, fontSize: Math.round(px * 0.5) };
  if (/^(https?:\/\/|data:image\/)/.test(product.icon)) {
    return <img src={product.icon} alt="" style={style} className={`${base} object-cover`} />;
  }
  return (
    <span
      style={style}
      className={`${base} bg-primary-soft ${product.icon ? "" : "text-primary font-semibold"}`}
    >
      {product.icon || (product.name.trim()[0]?.toUpperCase() ?? "?")}
    </span>
  );
}
