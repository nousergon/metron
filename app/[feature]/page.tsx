import { notFound } from 'next/navigation';
import { sample } from '../../src/data/sample.ts';
import { features, findFeature, show } from '../../src/features/list.ts';
import FeatureError from '../feature-error.tsx';

export default async function Page({ params }: { params: Promise<{ feature?: string }> }) {
  const feature = findFeature(features, (await params).feature);
  if (!feature) notFound();
  try {
    return <FeatureError title={feature.title}>{await show(feature, sample)}</FeatureError>;
  } catch {
    return <p>Could not show {feature.title}.</p>;
  }
}
