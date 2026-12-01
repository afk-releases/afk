/** An amendment's edit word for word: what it takes out, then what it puts in. */
export function TextDiff({ oldString, newString }: { oldString: string; newString: string }) {
  return (
    <div role="group" aria-label="The document before and after" className="overflow-hidden rounded-md border border-border bg-background py-1.5 font-mono text-xs leading-relaxed">
      {lines(oldString).map((l, i) => (
        <div key={`o${i}`} className="grid grid-cols-[16px_minmax(0,1fr)] gap-1.5 bg-destructive-soft px-2.5 py-0.5 whitespace-pre-wrap wrap-anywhere">
          <span aria-label="removed">−</span>
          <span>{l}</span>
        </div>
      ))}
      {lines(newString).map((l, i) => (
        <div key={`n${i}`} className="grid grid-cols-[16px_minmax(0,1fr)] gap-1.5 bg-success-soft px-2.5 py-0.5 whitespace-pre-wrap wrap-anywhere">
          <span aria-label="added">+</span>
          <span>{l}</span>
        </div>
      ))}
    </div>
  );
}

function lines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}
