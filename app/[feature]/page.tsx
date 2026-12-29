import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { sample } from '../../src/data/sample.ts';
import { features, findFeature, show } from '../../src/features/list.ts';
import type { Query } from '../../src/parts/table-address.ts';
import FeatureError from '../feature-error.tsx';

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ feature?: string }>;
  searchParams: Promise<Query>;
}) {
  const feature = findFeature(features, (await params).feature);
  if (!feature) notFound();
  const failed = <p>Could not show {feature.title}.</p>;
  try {
    const page = await show(feature, sample, await searchParams);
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
