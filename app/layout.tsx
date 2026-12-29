import Link from 'next/link';
import type { ReactNode } from 'react';
import { features, menu } from '../src/features/list.ts';

export const dynamic = 'force-dynamic';

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <strong>Metron</strong> · Sample data
          <nav>
            <ul>
              {menu(features).map(({ href, title }) => (
                <li key={href}>
                  <Link href={href}>{title}</Link>
                </li>
              ))}
            </ul>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
