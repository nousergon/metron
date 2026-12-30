import type { Query } from '../src/parts/table-address.ts';
import FeaturePage from './[feature]/page.tsx';

export default function Page({ searchParams }: { searchParams: Promise<Query> }) {
  return FeaturePage({ params: Promise.resolve({}), searchParams });
}
