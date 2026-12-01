<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0009 An image is downscaled on ingest, and the original is not kept" (01e4f642-3bc2-43ba-875b-41af6402b74c); change it there. -->

# 0009 An image is downscaled on ingest, and the original is not kept

Status: accepted

A stored image has two audiences at once — the person reading the body it sits in, and the session that fetches it. The model API refuses an image over 5 MB or 8000 px, and silently resizes anything past a 1568 px long edge or ~1.15 megapixels on the way to the model. Store the original and those two audiences see different pixels, with nothing on screen to say so: you read a sharp screenshot of the hairlines between two table cells while the session tells you it cannot see the bug.

**Every image entering the asset store is resized once, server-side, at the single chokepoint both ways in share** — the browser's paste/drop/picker and the `add_asset` tool — to fit inside **1568 px on the long edge and 1,150,000 pixels**, whichever binds first. It only ever shrinks: an image already inside the budget is stored byte-identical. EXIF orientation is baked in before the resize, the format is preserved (an animated GIF keeps its animation), and a result still over 5 MB is re-encoded to WebP. **The original bytes are discarded.** `sharp` does the decode; nothing in the repo could, and a browser-side resize would be a second implementation of the budget that could drift from the server's — the drift `attachments.ts` was made isomorphic to prevent.

`sharp` reads a file's format from its bytes, not its name, and renders an SVG with librsvg inside afk's server. So nothing reaches it until `rasterFormat` in `asset-ingest.ts` has read the magic numbers as PNG, JPEG, GIF or WebP. An image whose bytes are anything else is refused with a 400 at ingest, and a question's image is refused the same way. Every decode is capped at 100 MP of input (`limitInputPixels`, AFK-1153). A `.svg` is a text attachment and is stored as it arrived, never decoded.

Consequences, bought knowingly: your own screenshots are permanently softer inside afk, and the full-screen preview is no longer the original. Keeping both and serving the original to the human was rejected — it restores exactly the divergence this exists to kill. Taking the intersection of the two published numbers rather than either alone is what makes the guarantee true rather than nearly true; a 3:2 screenshot at 1568×1045 is 1.6 MP and would be resized again by the API.

`sharp` is a native dependency whose platform binary resolves dynamically, which is the trap `next.config.ts` already works around for the SDK's CLI: a `standalone` release must trace it in, or it ships an app that cannot resize.
