import FeaturePage from './[feature]/page.tsx';

export default function Page({ searchParams }: Pick<Parameters<typeof FeaturePage>[0], 'searchParams'>) {
  return FeaturePage({ params: Promise.resolve({}), searchParams });
}
