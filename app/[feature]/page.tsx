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
  const page = searchParams
    .then((query) => show(feature, sample, query))
    .catch(() => <p>Could not show {feature.title}.</p>);
  return (
    <FeatureError title={feature.title}>
      <Suspense fallback={<p data-feature-loading>Loading …</p>}>{page}</Suspense>
    </FeatureError>
  );
}
