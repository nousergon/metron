import type { Feature } from '../types.ts';

export default {
  name: 'about',
  title: 'About',
  uses: ['holdings'],
  page: () => import('./page.tsx'),
} satisfies Feature<'holdings'>;
