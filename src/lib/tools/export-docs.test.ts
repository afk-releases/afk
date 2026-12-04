import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { EXPORT_URI, exportDocs, takeExport, writeExport } from "../docs-export";
import { prepareCall } from "../runner-uploads";
import { todoDocsTools } from "./docs";
import { toolContent, type HarnessTool } from "../harness-tool";

/**
 * `export_docs` (AFK-1194): the export `scripts/export-docs.mjs` wrote over
 * HTTP, from the session's own reach — written by the server on a Mac, and
 * handed back for the pod's runner to write on a hub, where no session can
 * reach the board without signing in.
 */

let n = 0;

function tool(tools: HarnessTool[], name: string): HarnessTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found;
}

/** A checkout's root: a directory with a `.git` in it, and a stale file under docs/store. */
function aCheckout(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-export-"));
  execFileSync("git", ["init", "-q", dir], { cwd: tmpdir() });
  mkdirSync(path.join(dir, "docs", "store"), { recursive: true });
  writeFileSync(path.join(dir, "docs", "store", "gone.md"), "a document since deleted\n");
  return dir;
}

async function aProduct(clientId?: string) {
  const product = await createProduct(`Exported ${++n}`, clientId ? { clientId } : {});
  const adr = await createDoc({ productId: product.id }, "0001 Use the store", "The store is canonical.", "adr");
  await createDoc(
    { productId: product.id },
    "Overview",
    `# Overview\n\nSee [the ADR](doc:${adr.id}) and [the policy](doc:00000000-0000-4000-8000-000000000000).\n`,
  );
  await createDoc({ productId: product.id }, "Demotion record", "about one installation");
  const todo = await createTodo(product.id, "Re-export", BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do");
  return { product, adr, tools: await todoDocsTools(product.id, todo.id, session.id) };
}

function files(root: string, rel = ""): string[] {
  return readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(root, path.posix.join(rel, e.name)) : [path.posix.join(rel, e.name)],
  );
}

afterEach(() => vi.unstubAllEnvs());

describe("the export", () => {
  it("keeps the code's documents, links them relatively and leaves an installation's out", async () => {
    const listed = [
      { id: "a0000000-0000-4000-8000-000000000001", title: "0001 Use the store", folder: "adr", record: false },
      { id: "a0000000-0000-4000-8000-000000000002", title: "Overview", folder: "", record: false },
      { id: "a0000000-0000-4000-8000-000000000003", title: "Ops policy", folder: "", record: false },
      { id: "a0000000-0000-4000-8000-000000000004", title: "A review", folder: "", record: true },
    ];
    const body: Record<string, string> = {
      [listed[0].id]: "# 0001 Use the store\n\nThe store is canonical.",
      [listed[1].id]: `See [the ADR](doc:${listed[0].id}) and [the review](doc:${listed[3].id}).`,
    };
    const out = await exportDocs("fixture", listed, async (id) => body[id]);
    expect(out.map((f) => f.rel)).toEqual(["adr/0001-use-the-store.md", "overview.md", "README.md"]);
    const [adr, overview, index] = out;
    expect(adr.content).toBe(
      `<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0001 Use the store" (${listed[0].id}); change it there. -->\n\n# 0001 Use the store\n\nThe store is canonical.\n`,
    );
    expect(overview.content).toContain("See [the ADR](adr/0001-use-the-store.md) and the review.");
    expect(index.content).toContain("## adr\n\n- [0001 Use the store](adr/0001-use-the-store.md)");
  });

  it("names the exported product in its index, and no script in any file (AFK-9814)", async () => {
    const listed = [{ id: "a0000000-0000-4000-8000-000000000001", title: "Overview", folder: "", record: false }];
    const out = await exportDocs("fixture", listed, async () => "What fixture is.");
    const index = out.find((f) => f.rel === "README.md")!.content;
    expect(index.split("\n")[2]).toBe("# fixture's documents");
    expect(index).not.toContain("design record");
    for (const f of out) expect(f.content).not.toContain("scripts/export-docs.mjs");
  });

  it("writes an installation's index as it did", async () => {
    const listed = [{ id: "a0000000-0000-4000-8000-000000000001", title: "Overview", folder: "", record: false }];
    const out = await exportDocs("fixture", listed, async () => "What fixture is.", { roles: [], client: [] });
    expect(out.find((f) => f.rel === "README.md")!.content).toBe(
      [
        "<!-- Generated by afk's lander from its document store. Do not edit. -->",
        "",
        "# This installation's documents",
        "",
        "A private copy of this product's documents, its roles' own documents (under `roles/`) and the client's",
        "own tree (under `client/`), as afk's store holds them, exported by afk's lander so they can be read with",
        "afk down. The store's copy is canonical: change a document there, never here. Records are left out.",
        "",
        "## General",
        "",
        "- [Overview](overview.md)",
        "",
      ].join("\n"),
    );
  });

  it("replaces docs/store whole, and refuses a path that climbs out of it", async () => {
    const dir = aCheckout();
    await writeExport(dir, [{ rel: "a/b.md", content: "b\n" }]);
    expect(files(path.join(dir, "docs", "store"))).toEqual(["a/b.md"]);
    await expect(writeExport(dir, [{ rel: "../../escaped.md", content: "x" }])).rejects.toThrow(/not a path inside/);
    expect(existsSync(path.join(dir, "escaped.md"))).toBe(false);
    expect(files(path.join(dir, "docs", "store"))).toEqual(["a/b.md"]);
  });
});

/**
 * AFK-4254: a session reads this on a Mac and in a cell alike, and a cell has
 * no shared checkout, so the words say only what holds in both.
 */
describe("export_docs's words", () => {
  it("send the reader to its own clone and name no shared checkout", async () => {
    const { tools } = await aProduct();
    const t = tool(tools, "export_docs");
    const dir = (t.schema as Record<string, { description?: string }>).dir.description;
    expect(t.description).toContain("(your own clone, the one you work in)");
    expect(dir).toBe("Absolute path to the root of the checkout to write docs/store/ into — your own clone");
    expect(`${t.description} ${dir}`).not.toMatch(/shared checkout/i);
  });
});

describe("export_docs on a Mac", () => {
  it("writes the session's own product's export into the checkout it names, and says what without a body", async () => {
    const { tools } = await aProduct();
    const dir = aCheckout();
    const said = JSON.parse((await tool(tools, "export_docs").run({ dir } as never)) as string);
    expect(said).toMatchObject({ documents: 2, files: 3, wrote: path.join(dir, "docs", "store") });
    expect(JSON.stringify(said)).not.toContain("canonical");
    expect(files(path.join(dir, "docs", "store")).sort()).toEqual(["README.md", "adr/0001-use-the-store.md", "overview.md"]);
    expect(readFileSync(path.join(dir, "docs", "store", "overview.md"), "utf8")).toContain("[the ADR](adr/0001-use-the-store.md) and the policy.");
  });

  it("refuses a folder that is not a checkout's root, and a relative path", async () => {
    const { tools } = await aProduct();
    const bare = mkdtempSync(path.join(tmpdir(), "afk-export-bare-"));
    await expect(async () => tool(tools, "export_docs").run({ dir: bare } as never)).rejects.toThrow(/not the root of a git checkout/);
    await expect(async () => tool(tools, "export_docs").run({ dir: "docs" } as never)).rejects.toThrow(/not an absolute path/);
  });

  it("exports only what the session may read", async () => {
    const mine = await createClient(`Exporter ${++n}`);
    const theirs = await createClient(`Exported to ${n}`);
    const { tools } = await aProduct(mine.id);
    const { product } = await aProduct(theirs.id);
    await expect(async () => tool(tools, "export_docs").run({ dir: aCheckout(), product_id: product.id } as never)).rejects.toThrow(
      /outside what this session may read/,
    );
  });
});

describe("export_docs on a hub", () => {
  it("writes nothing on the hub, and hands the files back for the pod's runner to write", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { tools } = await aProduct();
    const podPath = "/workspace/scratch/afk";
    const content = toolContent(await tool(tools, "export_docs").run({ dir: podPath } as never));
    expect(existsSync(podPath)).toBe(false);
    expect(content[0]).toMatchObject({ type: "text" });
    expect(content[1]).toMatchObject({ type: "resource", resource: { uri: EXPORT_URI } });
    const { handed, rest } = takeExport(content);
    expect(handed!.dir).toBe(podPath);
    expect(handed!.files.map((f) => f.rel).sort()).toEqual(["README.md", "adr/0001-use-the-store.md", "overview.md"]);
    expect(rest).toEqual([content[0]]);
  });

  it("is written in the pod by its runner, which hands the CLI the summary alone", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { tools } = await aProduct();
    const dir = aCheckout();
    const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "export_docs", arguments: { dir } } };
    const prepared = await prepareCall(call, { root: "/opt/afk" });
    expect(prepared.message).toEqual(call);
    const content = toolContent(await tool(tools, "export_docs").run({ dir } as never));
    const instead = await prepared.after(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content } }));
    const answer = JSON.parse(instead as string);
    expect(answer.result.content).toEqual([content[0]]);
    expect(instead).not.toContain(EXPORT_URI);
    expect(files(path.join(dir, "docs", "store")).sort()).toEqual(["README.md", "adr/0001-use-the-store.md", "overview.md"]);
  });

  it("leaves an answer carrying no export as it came", async () => {
    const prepared = await prepareCall(
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "export_docs", arguments: { dir: "/x" } } },
      { root: "/opt/afk" },
    );
    expect(await prepared.after(JSON.stringify({ jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "refused" }], isError: true } }))).toBeUndefined();
  });
});
