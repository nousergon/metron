'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function Menu({
  links,
  homeHref,
}: {
  links: readonly { href: string; title: string }[];
  homeHref: string | undefined;
}) {
  const pathname = usePathname();
  const current = pathname === '/' ? homeHref : pathname;
  return (
    <nav>
      <ul>
        {links.map(({ href, title }) => (
          <li key={href}>
            <Link href={href} aria-current={href === current ? 'page' : undefined}>
              {title}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
