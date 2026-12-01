import Link from "next/link";
import PageHeader from "./PageHeader";

/**
 * A page the person's role doesn't reach (AFK-5740), in afk's chrome: the
 * page header titled with the page and its own back, a line saying which
 * role reaches it and which the person holds, and the pages they do reach
 * at that scope, in the sidebar's order and words. The refused page's route
 * works out each; this only draws them.
 */
export default function RefusedPage({
  title,
  parent,
  line,
  lead,
  links,
}: {
  title: string;
  parent?: { href: string; label: string };
  line: string;
  lead: string | null;
  links: { href: string; label: string }[];
}) {
  return (
    // Marked, so a walk of what each person reaches tells it from a page let through.
    <div data-refused className="flex h-full flex-col overflow-hidden">
      <PageHeader title={title} parent={parent} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 lg:px-8">
        <div className="mx-auto flex max-w-xl flex-col gap-6">
          <p className="text-sm">{line}</p>
          {lead && links.length > 0 && (
            <div className="flex flex-col gap-1">
              <p className="text-sm text-muted-foreground">{lead}</p>
              <ul className="flex flex-col">
                {links.map((l) => (
                  <li key={l.href}>
                    <Link href={l.href} className="-mx-2 flex min-h-11 items-center rounded-md px-2 text-sm hover:bg-muted lg:min-h-9">
                      {l.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
