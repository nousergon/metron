import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { sample } from '../../src/data/sample.ts';
import { features, findFeature, show } from '../../src/features/list.ts';
import FeatureError, { FailedFeature } from '../feature-error.tsx';

export default async function Page({ params }: { params: Promise<{ feature?: string }> }) {
  const feature = findFeature(features, (await params).feature);
  if (!feature) notFound();
  const failed = <FailedFeature title={feature.title} />;
  try {
    const page = await show(feature, sample);
    // An error while the server renders leaves the Suspense fallback; one in the browser reaches FeatureError.
    return (
      <FeatureError title={feature.title}>
        <Suspense fallback={failed}>{page}</Suspense>
      </FeatureError>
    );
  } catch {
    return failed;
  }
}
