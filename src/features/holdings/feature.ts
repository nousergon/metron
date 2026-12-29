import type { Feature } from '../types.ts';

export default {
  name: 'holdings',
  title: 'Holdings',
  uses: ['holdings', 'market', 'history'],
  page: () => import('./page.tsx'),
} satisfies Feature<'holdings' | 'market' | 'history'>;
