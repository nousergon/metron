import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { choose } from '../../src/core/choice.ts';
import { sample } from '../../src/data/sample.ts';
import { features, findFeature, menu, show } from '../../src/features/list.ts';
import { Accounts, accountQuery } from '../../src/parts/accounts.tsx';
import { Menu } from '../../src/parts/menu.tsx';
import { type Query, queryParams } from '../../src/parts/table-address.ts';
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
  const { accounts, ...rest } = await searchParams;
  const choice = choose(sample.portfolio, typeof accounts === 'string' ? accounts.split(',') : [], feature.accounts);
  const { selected, holdings, portfolio, history } = choice;
  const selection = accountQuery(selected);
  const search = selected.length ? `?${queryParams(selection)}` : '';
  const sharesAsOf = Object.fromEntries(
    Object.entries(sample.freshness.sharesAsOf).filter(([name]) => Object.hasOwn(portfolio.accounts, name)),
  );
  const data = { ...sample, holdings, portfolio, history, freshness: { ...sample.freshness, sharesAsOf } };
  const page = show(feature, data, { ...rest, ...selection }).catch(() => <p>Could not show {feature.title}.</p>);
  return (
    <>
      <header>
        <strong>Metron</strong> · Sample data
        <Menu links={menu(features)} current={`/${feature.name}`} search={search} />
        <Accounts choice={choice} query={rest} />
      </header>
      <main>
        <FeatureError title={feature.title}>
          <Suspense fallback={<p>Loading …</p>}>{page}</Suspense>
        </FeatureError>
      </main>
    </>
  );
}
