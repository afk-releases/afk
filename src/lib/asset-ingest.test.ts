import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { AssetRefused, MAX_LONG_EDGE, MAX_PIXELS, ingestAsset, rasterFormat, resizeToBudget } from "./asset-ingest";
import { MAX_ASSET_BYTES } from "./assets";
import { getAsset } from "./store/bound/assets";
import { createDoc, deleteDoc } from "./store/bound/docs";
import { createProduct } from "./store/bound/products";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";

/**
 * The budget, measured rather than assumed.
 *
 * The guarantee in ADR 0009 is that the picture in the body and the picture a
 * session is handed are the same pixels, and it is only true if what comes out
 * of here is inside *both* published numbers — the API resizes past a 1568 px
 * long edge or past ~1.15 megapixels, and a 3:2 screenshot can clear one while
 * failing the other. So every case below asserts the stored bytes, decoded,
 * rather than the arguments the resize was called with.
 */

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 90, g: 20, b: 140 } },
  })
    .png()
    .toBuffer();
}

async function dimensionsOf(bytes: Buffer) {
  const meta = await sharp(bytes, { animated: true }).metadata();
  return { width: meta.width!, height: meta.pageHeight ?? meta.height!, pages: meta.pages ?? 1 };
}

/* Every call into sharp, by the bytes it was handed, so a test can say an input
   was never decoded at all rather than only that the outcome looked right. */
const decoded = vi.hoisted(() => [] as unknown[]);
vi.mock("sharp", async (importOriginal) => {
  const real = ((await importOriginal()) as { default: (...args: unknown[]) => unknown }).default;
  const spy = (...args: unknown[]) => {
    decoded.push(args[0]);
    return real(...args);
  };
  return { default: Object.assign(spy, real) };
});

const SVG = Buffer.from(
  `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>`,
);

let n = 0;
async function aTodo() {
  const product = await createProduct(`Assets ${++n}`);
  return await createTodo(product.id, "Paste a screenshot into me", BY_HUMAN);
}

describe("resizeToBudget", () => {
  it("brings a retina phone screenshot inside both numbers at once", async () => {
    const stored = await resizeToBudget(await png(1179, 2556), "image/png", "shot.png");
    const { width, height } = await dimensionsOf(stored.bytes);

    expect(Math.max(width, height)).toBeLessThanOrEqual(MAX_LONG_EDGE);
    expect(width * height).toBeLessThanOrEqual(MAX_PIXELS);
    // Shrunk uniformly: the aspect ratio survives, or the screenshot is a lie.
    expect(width / height).toBeCloseTo(1179 / 2556, 2);
  });

  /* The case that decides why both numbers are taken rather than either: at
     1568 on the long edge this is 1.6 MP, which the API would resize again. */
  it("takes the pixel budget when the long edge alone would not bind", async () => {
    const stored = await resizeToBudget(await png(3000, 2000), "image/png", "wide.png");
    const { width, height } = await dimensionsOf(stored.bytes);

    expect(width * height).toBeLessThanOrEqual(MAX_PIXELS);
    expect(Math.max(width, height)).toBeLessThan(MAX_LONG_EDGE);
  });

  it("leaves an image already inside the budget byte-identical", async () => {
    const original = await png(640, 400);
    const stored = await resizeToBudget(original, "image/png", "diagram.png");

    expect(stored.bytes.equals(original)).toBe(true);
    expect(stored.mediaType).toBe("image/png");
  });

  it("bakes in EXIF orientation, so the stored bytes are upright", async () => {
    const sideways = await sharp({
      create: { width: 400, height: 200, channels: 3, background: "red" },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const stored = await resizeToBudget(sideways, "image/jpeg", "IMG_4021.JPG");
    const { width, height } = await dimensionsOf(stored.bytes);

    // A quarter turn: what was 400×200 on disk is 200×400 to look at.
    expect({ width, height }).toEqual({ width: 200, height: 400 });
    expect((await sharp(stored.bytes).metadata()).orientation).toBeUndefined();
  });

  it("keeps an animated GIF animated through the resize", async () => {
    const frames = await Promise.all(
      [
        { r: 200, g: 0, b: 0 },
        { r: 0, g: 200, b: 0 },
        { r: 0, g: 0, b: 200 },
      ].map((background) =>
        sharp({ create: { width: 2000, height: 1000, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const gif = await sharp(frames, { join: { animated: true } }).gif().toBuffer();

    const stored = await resizeToBudget(gif, "image/gif", "loading.gif");
    const { width, height, pages } = await dimensionsOf(stored.bytes);

    expect(pages).toBe(3);
    expect(stored.mediaType).toBe("image/gif");
    // Budgeted against the frame, not the strip: three 1000px frames must not
    // be read as one 3000px image and shrunk to a third of the right size.
    expect(Math.max(width, height)).toBeLessThanOrEqual(MAX_LONG_EDGE);
    expect(width * height).toBeLessThanOrEqual(MAX_PIXELS);
  });

  it("hands back what it cannot decode rather than losing it", async () => {
    const notAnImage = Buffer.from("this claims to be a png and is not");
    const stored = await resizeToBudget(notAnImage, "image/png", "liar.png");
    expect(stored.bytes.equals(notAnImage)).toBe(true);
  });
});

describe("rasterFormat", () => {
  it("names the four formats a session can be handed, and nothing else", async () => {
    const solid = sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } });
    expect(rasterFormat(await solid.clone().png().toBuffer())).toBe("png");
    expect(rasterFormat(await solid.clone().jpeg().toBuffer())).toBe("jpeg");
    expect(rasterFormat(await solid.clone().gif().toBuffer())).toBe("gif");
    expect(rasterFormat(await solid.clone().webp().toBuffer())).toBe("webp");
    expect(rasterFormat(await solid.clone().avif().toBuffer())).toBeNull();
    expect(rasterFormat(SVG)).toBeNull();
    expect(rasterFormat(Buffer.from("%PDF-1.7"))).toBeNull();
    expect(rasterFormat(Buffer.alloc(0))).toBeNull();
  });
});

describe("ingestAsset", () => {
  it("stores an image downscaled, and answers with the reference to write", async () => {
    const todo = await aTodo();
    const { asset, reference } = await ingestAsset(
      { todoId: todo.id },
      { name: "shot.png", mediaType: "image/png", bytes: await png(1179, 2556) },
    );

    expect(reference).toBe(`![shot.png](asset:${asset.id})`);
    const { width, height } = await dimensionsOf((await getAsset(asset.id))!.bytes);
    expect(Math.max(width, height)).toBeLessThanOrEqual(MAX_LONG_EDGE);
    expect(width * height).toBeLessThanOrEqual(MAX_PIXELS);
  });

  it("takes a todo by ref, as every other todo argument does", async () => {
    const todo = await aTodo();
    const { asset } = await ingestAsset(
      { todoId: todo.ref },
      { name: "notes.md", mediaType: "text/markdown", bytes: Buffer.from("# hi") },
    );
    expect(await getAsset(asset.id)).toMatchObject({ name: "notes.md", size: 4 });
  });

  /* The composer's own sentence minus its final clause — that clause tells you
     to put an absolute path in your prompt, and a todo body has no prompt. */
  it("refuses an unsupported type with the composer's sentence", async () => {
    const todo = await aTodo();
    await expect(
      ingestAsset(
        { todoId: todo.id },
        { name: "walkthrough.mp4", mediaType: "video/mp4", bytes: Buffer.from("x") },
      ),
    ).rejects.toThrow(
      "Unsupported file type: walkthrough.mp4. Supported types: images (PNG, JPG, GIF, WebP), text files, and PDFs.",
    );
  });

  it("refuses a non-image over 32 MB, naming its size", async () => {
    const todo = await aTodo();
    const huge = Buffer.alloc(41 * 1024 * 1024);
    await expect(
      ingestAsset(
        { todoId: todo.id },
        { name: "book.pdf", mediaType: "application/pdf", bytes: huge },
      ),
    ).rejects.toThrow("book.pdf is 41.0 MB — files must be under 32 MB.");
  });

  it("caps no image, however many megabytes it arrives as", async () => {
    const todo = await aTodo();
    /* A genuine 45.9 MB PNG, reached by turning compression off rather than by
       building 45.9 MB of noise. `assetRefusal` reads `bytes.length` and
       nothing else, so uncompressed and incompressible are the same number to
       it, and a flat image at `compressionLevel: 0` gets there in 26ms where
       noise costs seconds. The size is asserted rather than assumed because
       this test once was not over the cap at all: its "noise" was periodic,
       PNG deflated it to 1 MB, and nothing said so. */
    const bytes = await sharp({
      create: { width: 4000, height: 4000, channels: 3, background: { r: 90, g: 20, b: 140 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(bytes.length).toBeGreaterThan(MAX_ASSET_BYTES);

    const { asset } = await ingestAsset(
      { todoId: todo.id },
      { name: "retina.png", mediaType: "image/png", bytes },
    );
    const { width, height } = await dimensionsOf((await getAsset(asset.id))!.bytes);
    expect(width * height).toBeLessThanOrEqual(MAX_PIXELS);
  });

  /* A document can be deleted where a todo cannot, so this is the cascade that
     actually fires: bytes nothing can reference any more do not linger. What
     is *not* cleaned up is a reference edited out of a body — AFK-52 owns
     retention for every attachment store, this one included. */
  it("loses a document's assets with the document", async () => {
    const product = await createProduct(`Assets doc ${++n}`);
    const doc = await createDoc({ productId: product.id }, "Overview", "prose");
    const { asset } = await ingestAsset(
      { docId: doc.id },
      { name: "diagram.png", mediaType: "image/png", bytes: await png(40, 30) },
    );
    expect(await getAsset(asset.id)).toBeTruthy();

    await deleteDoc(doc.id);
    expect(await getAsset(asset.id)).toBeNull();
  });

  /* AFK-1153: sharp reads the format off the bytes, not the name, and renders
     an SVG with librsvg inside the server. So an SVG dressed as a PNG is
     refused on its magic numbers, before sharp is handed it at all. */
  it("refuses an SVG named as a PNG before sharp sees a byte of it", async () => {
    const todo = await aTodo();
    decoded.length = 0;
    await expect(
      ingestAsset({ todoId: todo.id }, { name: "shot.png", mediaType: "image/png", bytes: SVG }),
    ).rejects.toThrow("shot.png is not a PNG, JPEG, GIF or WebP");
    expect(decoded.some((input) => Buffer.isBuffer(input) && input.equals(SVG))).toBe(false);
  });

  it("stores a .svg as the text file it is, never decoding it", async () => {
    const todo = await aTodo();
    decoded.length = 0;
    const { asset } = await ingestAsset(
      { todoId: todo.id },
      { name: "diagram.svg", mediaType: "image/svg+xml", bytes: SVG },
    );
    expect((await getAsset(asset.id))!.bytes.equals(SVG)).toBe(true);
    expect(decoded).toEqual([]);
  });

  it("throws AssetRefused, which the route turns into a 400 rather than a 500", async () => {
    const todo = await aTodo();
    await expect(
      ingestAsset(
        { todoId: todo.id },
        { name: "clip.mov", mediaType: "video/quicktime", bytes: Buffer.from("x") },
      ),
    ).rejects.toBeInstanceOf(AssetRefused);
  });
});
