'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function Menu({
  primary,
  links,
  homeHref,
}: {
  primary: number;
  links: readonly { href: string; title: string }[];
  homeHref: string | undefined;
}) {
  const pathname = usePathname();
  const current = pathname === '/' ? homeHref : pathname;
  const more = links.slice(primary);
  function items(pages: typeof links, className?: string) {
    return pages.map(({ href, title }) => (
      <li key={href} className={className}>
        <Link href={href} aria-current={href === current ? 'page' : undefined}>
          {title}
        </Link>
      </li>
    ));
  }
  return (
    <nav>
      <ul>
        {items(links.slice(0, primary))}
        {items(more, 'desktop')}
        {more.length > 0 && (
          <li className="more">
            <details key={pathname}>
              <summary>More</summary>
              <ul>{items(more)}</ul>
            </details>
          </li>
        )}
      </ul>
    </nav>
  );
}
