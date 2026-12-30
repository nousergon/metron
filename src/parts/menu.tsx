'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function Menu({
  first,
  links,
  homeHref,
}: {
  first: number;
  links: readonly { href: string; title: string }[];
  homeHref: string | undefined;
}) {
  const pathname = usePathname();
  const current = pathname === '/' ? homeHref : pathname;
  const items = links.map(({ href, title }, index) => (
    <li key={href} className={index >= first ? 'extra' : undefined}>
      <Link href={href} aria-current={href === current ? 'page' : undefined}>
        {title}
      </Link>
    </li>
  ));
  return (
    <nav>
      <ul>
        {items}
        {items.length > first && (
          <li className="more">
            <details key={pathname}>
              <summary>More</summary>
              <ul>{items.slice(first)}</ul>
            </details>
          </li>
        )}
      </ul>
    </nav>
  );
}
