import Link from 'next/link';

export function Menu({
  links,
  current,
  search,
}: {
  links: readonly { href: string; title: string }[];
  current: string;
  search: string;
}) {
  return (
    <nav>
      <ul>
        {links.map(({ href, title }) => (
          <li key={href}>
            <Link href={href + search} aria-current={href === current ? 'page' : undefined}>
              {title}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
