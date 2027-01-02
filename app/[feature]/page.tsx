import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { choose } from '../../src/core/choice.ts';
import { features, findFeature, menu, show } from '../../src/features/list.ts';
import { Accounts, accountQuery, readAccounts } from '../../src/parts/accounts.tsx';
import { Menu } from '../../src/parts/menu.tsx';
import { Notices } from '../../src/parts/notices.tsx';
import { type Query, queryParams } from '../../src/parts/table-address.ts';
import { current } from '../../src/web/portfolio.ts';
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
  const shown = await current(process.env);
  if (!shown) {
    return (
      <>
        <header>
          <strong>Metron</strong>
        </header>
        <main>
          <p>The portfolio could not be read.</p>
        </main>
      </>
    );
  }
  const { data: all, isSample } = shown;
  const { accounts, symbol, ...rest } = { ...(await searchParams) };
  // Account links preserve the symbol even when switching away from the account that held it.
  if (typeof symbol === 'string') {
    const held = all.portfolio.holdings.find((one) => one.symbol === symbol);
    const sale = all.portfolio.transactions.find((one) => one.kind === 'sell' && one.symbol === symbol);
    if (held) rest.symbol = held.symbol;
    else if (sale?.kind === 'sell') rest.symbol = sale.symbol;
  }
  const choice = choose(all.portfolio, readAccounts(accounts), feature.accounts);
  const { requested, holdings, portfolio, history } = choice;
  const selection = accountQuery(requested);
  const search = requested.length ? `?${queryParams(selection)}` : '';
  const sharesAsOf = Object.fromEntries(
    Object.entries(all.freshness.sharesAsOf).filter(([name]) => Object.hasOwn(portfolio.accounts, name)),
  );
  const data = { ...all, holdings, portfolio, history, freshness: { ...all.freshness, sharesAsOf } };
  const page = show(feature, data, { ...rest, ...selection }).catch(() => <p>Could not show {feature.title}.</p>);
  return (
    <>
      <header>
        <strong>Metron</strong>
        {isSample && ' · Sample data'}
        <Menu links={menu(features)} current={`/${feature.name}`} search={search} />
        <Notices now={all.market.now} freshness={all.freshness} accounts={all.portfolio.accounts} />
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
