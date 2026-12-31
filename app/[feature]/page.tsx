import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { choose } from '../../src/core/choice.ts';
import { sample } from '../../src/data/sample.ts';
import { features, findFeature, menu, show } from '../../src/features/list.ts';
import { Accounts, accountQuery, readAccounts } from '../../src/parts/accounts.tsx';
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
  const { accounts, symbol, ...rest } = { ...(await searchParams) };
  // Account links preserve the symbol even when switching away from the account that held it.
  if (typeof symbol === 'string') {
    const held = sample.portfolio.holdings.find((one) => one.symbol === symbol);
    const sale = sample.portfolio.transactions.find((one) => one.kind === 'sell' && one.symbol === symbol);
    if (held) rest.symbol = held.symbol;
    else if (sale?.kind === 'sell') rest.symbol = sale.symbol;
  }
  const choice = choose(sample.portfolio, readAccounts(accounts), feature.accounts);
  const { requested, holdings, portfolio, history } = choice;
  const selection = accountQuery(requested);
  const search = requested.length ? `?${queryParams(selection)}` : '';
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
