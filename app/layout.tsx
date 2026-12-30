import type { Viewport } from 'next';
import type { ReactNode } from 'react';
import { features, findFeature, menu, phoneMenuSize } from '../src/features/list.ts';
import { Menu } from '../src/parts/menu.tsx';
import './look.css';

export const viewport: Viewport = { width: 'device-width', initialScale: 1 };
export const dynamic = 'force-dynamic';

export default function Layout({ children }: { children: ReactNode }) {
  const home = findFeature(features);
  return (
    <html lang="en">
      <body>
        <header>
          <strong>Metron</strong> · Sample data
          <Menu primary={phoneMenuSize} links={menu(features)} homeHref={home && menu([home])[0]?.href} />
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
