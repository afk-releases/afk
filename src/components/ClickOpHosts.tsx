import type { DeclaredHost, HostKind } from "@/lib/domain/click-op-platforms";

// A declared platform's hosts by kind, as the click op pane (AFK-11816, row
// P1) and the Click-op platforms card on Settings (AFK-11817, row C5) draw
// them.

/** The labels of the hosts beside the platform's own, in their order (row P1). */
export const KIND_LABELS: [Exclude<HostKind, "own">, string][] = [
  ["sign_in", "Signs in through"],
  ["challenge", "Bot checks"],
  ["asset", "Fonts and assets"],
];

/** Declared hosts by name, in mono, an inspected one with the paths it admits: "www.google.com (only /recaptcha/)". */
export function KindHosts({ hosts }: { hosts: readonly DeclaredHost[] }) {
  return (
    <>
      {hosts.map((h, i) => (
        <span key={h.host}>
          <span className="font-mono text-xs">{h.host}</span>
          {h.inspect && (
            <>
              {" "}
              (only <span className="font-mono text-xs">{h.inspect.paths.join(", ")}</span>)
            </>
          )}
          {i < hosts.length - 1 ? ", " : ""}
        </span>
      ))}
    </>
  );
}
