/** Paragraphs the agent actually hears, empties dropped. */
export function paragraphs(append: string): string[] {
  return append.split("\n").filter(Boolean);
}

export const CONTEXT = "<<context>>";

export const productBase = {
  workspaceReady: true,
  workspacePath: "/w",
  peerPrefix: "widget/",
  builds: true,
  everHadArchPass: true,
  archPassScheduled: false,
  context: CONTEXT,
};
