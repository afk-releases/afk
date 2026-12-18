import Link from "next/link";
import { Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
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

/**
 * A Guest's form of the refused page (AFK-14304, the Guest design's
 * out-of-reach board): the address's own title, that it is outside their
 * Guest seat, what their seat holds, Go to your Inbox, and that an Admin of
 * the client reaches more, by no one's name. The same for every page past
 * their seat, whether or not it exists.
 */
export function GuestRefusedPage({ title, line, seat, more, inbox }: { title: string; line: string; seat: string; more: string; inbox: string }) {
  return (
    <div data-refused className="flex h-full flex-col overflow-hidden">
      <PageHeader title={title} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 lg:px-8">
        <div className="mx-auto flex max-w-xl flex-col gap-4">
          <p className="flex items-start gap-2.5 text-sm">
            <Lock aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>{line}</span>
          </p>
          <div className="flex flex-col gap-3 pl-6.5">
            <p className="text-sm text-muted-foreground">{seat}</p>
            <Button className="w-fit" nativeButton={false} render={<Link href={inbox} />}>
              Go to your Inbox
            </Button>
          </div>
          <p className="border-t border-border pt-3 pl-6.5 text-xs text-muted-foreground">{more}</p>
        </div>
      </div>
    </div>
  );
}
