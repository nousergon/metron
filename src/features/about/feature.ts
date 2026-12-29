import type { Feature } from '../types.ts';

export default {
  name: 'about',
  title: 'About',
  uses: ['holdings', 'history'],
  page: () => import('./page.tsx'),
} satisfies Feature<'holdings' | 'history'>;
